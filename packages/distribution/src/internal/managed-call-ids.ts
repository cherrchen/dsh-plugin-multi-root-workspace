/** Private installed call IDs. A second prepare is a different operation even
 * if DSH reuses its name. The table retains UUID occupancy, never raw args. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { fail, ok, type Budget, type Id, type Invocation, type Opaque, type Result, type Task } from '@dsh-plugin-multi-root-workspace/application/ports'
import { isLosslessText, isValidUuid } from '@dsh-plugin-multi-root-workspace/domain'
import { activeOperationFrame, type ExecutionEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { ManagedHost } from '../bootstrap.ts'

const reserved = new WeakMap<ManagedHost, Map<string, 'literal' | 'generated'>>()
const stale = () => fail<never>('stale-authorization', 'the call does not belong to this dispatch')

/** Each installed Host is pinned to its original connection for its lifetime. */
export function dispatchCallId(host: ManagedHost, raw: Id): Result<Id> {
  if (!raw || !isLosslessText(raw)) return fail('invalid-composition', 'the DSH call ID is not lossless')
  let used = reserved.get(host)
  if (!used) {
    used = new Map()
    reserved.set(host, used)
  }
  if (isValidUuid(raw)) {
    const key = raw.toLowerCase()
    const existing = used.get(key)
    if (existing === 'generated') return stale()
    if (!existing) {
      used.set(key, 'literal')
      return ok(raw)
    }
  }
  const call = randomUUID() as Id
  if (used.has(call)) return stale()
  used.set(call, 'generated')
  return ok(call)
}

type Frame = NonNullable<ReturnType<typeof activeOperationFrame>>
type Parent = {
  host: ManagedHost
  frame: Frame
  raw: Invocation
  origin: Invocation['origin']
  budget: Budget
  current: () => boolean
  widths: readonly number[] | undefined
  index: number
  offset: number
  busy: boolean
}
type Child = { parent: Parent; source: Invocation }
const dispatch = new AsyncLocalStorage<Parent>()
const pending = new WeakMap<Invocation, Child>()
const seen = new WeakSet<Invocation>()

export function inFileDispatch() {
  return dispatch.getStore() !== undefined
}

/** Keep the prepared DSH object and its immutable copy separate from the
 * Authority invocation. Descendants cannot extend the lifetime of the tool. */
export async function withFileDispatch(
  host: ManagedHost, wire: Invocation, raw: Invocation, source: Invocation,
  budget: Budget, live: () => boolean, body: () => Promise<unknown>, widths?: readonly number[],
) {
  const frame = activeOperationFrame()
  if (!frame || frame.invocation !== wire || inFileDispatch()) throw new Error('stale-authorization')
  const { binding } = host
  const { origin } = source
  const { handle, scope, admission } = frame
  const snapshot = structuredClone(admission)
  let open = true
  const current = () => {
    const owned = host.enforcement.operation(handle)
    return open && frame.active && frame.handle === handle && host.binding === binding &&
      owned?.invocation === wire && owned.scope === scope && owned.admission === admission &&
      isDeepStrictEqual(admission, snapshot) && source.origin === origin && isDeepStrictEqual(source, raw) && live()
  }
  try {
    return await dispatch.run({ host, frame, raw, origin, budget, current, widths, index: 0, offset: 0, busy: false }, body)
  } finally { open = false }
}

function matches(parent: Parent, source: Invocation, call: Id) {
  const { raw, offset, index, widths } = parent
  if (source.origin !== parent.origin) return false
  const width = widths ? widths[index] : 1
  if (!width || (raw.targets.length && offset + width > raw.targets.length && raw.tool === 'apply_patch')) return false
  const targets = raw.tool === 'apply_patch' ? raw.targets.slice(offset, offset + width) : raw.targets
  return isDeepStrictEqual(source, { ...raw, targets, call, parent: raw.call })
}

/** Only the installed file resolver supplies this exact mutation, after its
 * own target and caller checks. A parent name alone is never a lookup key. */
function bindFileMutation(host: ManagedHost, source: Invocation): Result<Invocation> {
  const parent = dispatch.getStore()
  if (!parent || parent.host !== host || parent.busy || activeOperationFrame() !== parent.frame ||
    !parent.current() || seen.has(source) || !isValidUuid(source.call) || !matches(parent, source, source.call)) return stale()
  const used = reserved.get(host)
  const key = source.call.toLowerCase()
  if (!used || used.has(key)) return stale()
  used.set(key, 'generated')
  seen.add(source)
  parent.busy = true
  // All nested members come from the frozen original wire invocation. A
  // move consumes both pre-bound endpoints in one admission. Never infer
  // the width from the child, including after it has waited on a lock.
  const { invocation } = parent.frame
  const targets = invocation.tool === 'apply_patch' && invocation.targets.length
    ? Object.freeze(invocation.targets.slice(parent.offset, parent.offset + (parent.widths?.[parent.index] ?? 1))) : invocation.targets
  const mapped = Object.freeze({ ...invocation, parent: invocation.call, call: source.call, targets })
  pending.set(mapped, { parent, source })
  return ok(mapped)
}

/** A provider can wait for a target lock after resolving its invocation.
 * Consume the original object once, and check the parent again after the
 * child's independent admission, before starting any effect. */
async function withInstalledMutation<T>(
  host: ManagedHost, invocation: Invocation, budget: Budget, body: (handle: Opaque) => Task<T>,
  admit: ExecutionEnforcement['withOperation'], child: Child | undefined,
): Task<T> {
  if (!child) {
    if (inFileDispatch() || ['write', 'edit', 'apply_patch'].includes(invocation.tool)) return stale()
    return await admit(invocation, budget, body)
  }
  const { parent, source } = child
  const current = () => parent === dispatch.getStore() && parent.host === host && parent.current() &&
    budget.signal === parent.budget.signal && budget.deadlineMonoMs === parent.budget.deadlineMonoMs &&
    matches(parent, source, invocation.call)
  if (activeOperationFrame() !== parent.frame || !current()) return stale()
  const result = await admit<T>(invocation, parent.budget, async handle => {
    const frame = activeOperationFrame()
    if (!frame || frame.handle !== handle || frame.invocation !== invocation || frame.admission.call !== invocation.call ||
      !current()) return stale()
    return await body(handle)
  })
  if (result.ok && parent.raw.tool === 'apply_patch') {
    parent.offset += parent.widths?.[parent.index] ?? 1
    parent.index++
    parent.busy = false
  }
  return result
}

/** Wire the same private boundary into both file providers. Only the Host
 * closure can supply an installed identity. Ordinary adapters keep their
 * existing resolver and lifecycle route. */
export function fileBoundary(
  operations: ExecutionEnforcement, installed: () => ManagedHost | undefined, precheck: () => Result<unknown>,
) {
  function resolve<I>(resolver: (input: I) => Result<Invocation>) {
    return function(this: unknown, input: I) {
      const result = resolver.call(this, input)
      const host = installed()
      return host && result.ok ? bindFileMutation(host, result.value) : result
    }
  }
  const enforcement: ExecutionEnforcement = {
    ...operations,
    async withOperation<T>(invocation: Invocation, budget: Budget, body: (handle: Opaque) => Task<T>): Task<T> {
      const host = installed()
      const child = host && pending.get(invocation)
      if (host) pending.delete(invocation)
      const before = precheck()
      if (!before.ok) return before
      if (!host) return await operations.withOperation(invocation, budget, body)
      return await withInstalledMutation(host, invocation, budget, body, operations.withOperation, child)
    },
  }
  return { resolve, enforcement }
}
