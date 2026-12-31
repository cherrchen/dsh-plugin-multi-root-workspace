/** Private DSH guard and waterfall shared by the installed Host and development ports. */
import { isDeepStrictEqual } from 'node:util'
import { fail, ok, type Budget, type Id, type Invocation, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { isValidUuid, type CapabilityNeed } from '@dsh-plugin-multi-root-workspace/domain'
import { activeOperationFrame } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { captureOps, inOpsProjection, runManagedOps, type ManagedOpsSource } from './managed-ops.ts'
import { dispatchCallId, inFileDispatch, withFileDispatch } from './managed-call-ids.ts'
import type { DispatchBinding, DispatchExecution, ManagedHost, ManagedHostCallOptions } from '../bootstrap.ts'
import { captureActivity } from './managed-context.ts'

type Facts = NonNullable<ManagedHostCallOptions['facts']>
type Check = ManagedHostCallOptions & { need: CapabilityNeed; facts: Facts }
type Prepared = {
  widths: readonly number[] | undefined
  invocation: Invocation; budget: Budget; check: Check; requirements: readonly CapabilityNeed[]
  call: Id; binding: ManagedHost['binding']; source: Invocation; origin: Invocation['origin']
}
export type InstalledDispatch = Readonly<{
  requirements: readonly CapabilityNeed[]
  release: string
  run: ManagedHost['runManaged']
  checkNeed: (need: CapabilityNeed) => boolean
  ops?: () => ManagedOpsSource | undefined
}>

const stale = 'stale-authorization'
const missing = 'capability-condition-unavailable'

function changed() {
  return fail<never>(stale, 'the live dispatch differs from the original call')
}

function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value
  throw Object.assign(new Error(result.error.code), { code: result.error.code })
}

// Neither a copied call ID nor equal argument bytes identify the DSH execution.
// The entry references and their mutable contents both have to survive awaits.
function identify(exec: DispatchExecution & {
  signal?: AbortSignal; parentCallId?: string; rootCallId?: string; token?: symbol
  parent?: unknown; schema?: unknown; toolStep?: unknown; toolSet?: unknown; definition?: unknown
}) {
  const session = (exec.agent as { session?: { id?: string } } | undefined)?.session
  return {
    name: exec.name, call: exec.callId, signal: exec.signal, token: exec.token, root: exec.rootCallId,
    parent: exec.parent, parentCallId: exec.parentCallId, schema: exec.schema,
    fileBody: ['write', 'edit', 'apply_patch'].includes(exec.name) ? (exec.definition as { execute?: unknown } | undefined)?.execute : undefined,
    toolSet: exec.toolSet, toolStep: exec.toolStep, definition: exec.definition,
    agent: exec.agent, session, sessionId: session?.id, args: exec.arguments, environment: exec.environment,
    digest: exec.arguments === undefined ? undefined : sha256Hex(canonicalJson(exec.arguments)),
  }
}

type Source = ReturnType<typeof identify>
function sameSource(first: Source, current: Source) {
  return (Object.keys(first) as Array<keyof Source>).every(key => first[key] === current[key])
}

function immutable<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child)
    Object.freeze(value)
  }
  return value
}

function timely(budget: Budget) {
  if (budget.signal.aborted) return fail<never>('cancelled', 'the tool dispatch was cancelled')
  if (!(performance.now() < budget.deadlineMonoMs)) return fail<never>('timeout', 'the tool deadline elapsed')
  return ok(true)
}

function matches(first: Prepared, current: Prepared, preparing: boolean) {
  // The file adapter binds zero or more ordered targets during preparation.
  // Its synchronous guard budget is provisional; the prepared one is final.
  const invocation = preparing && first.invocation.targets.length === 0
    ? { ...first.invocation, targets: current.invocation.targets } : first.invocation
  return isDeepStrictEqual(first.widths, current.widths) && first.budget.signal === current.budget.signal &&
    (preparing || first.budget.deadlineMonoMs === current.budget.deadlineMonoMs) &&
    isDeepStrictEqual(invocation, current.invocation) && isDeepStrictEqual(first.requirements, current.requirements) &&
    isDeepStrictEqual(first.check.facts, current.check.facts)
}

/** The source is selected by the Host adapter, never from the DSH payload.
 *  Foreground Bash has no retained worker. PTY input must stay out of the
 *  admission path. Persistent runtime.run retains the run_code tool identity. */
export function toolRequirements(
  requirements: readonly CapabilityNeed[], invocation: Invocation, facts: Facts,
  source: 'file' | 'bash' | 'ptc-resubmit' | 'pty-input',
): Result<readonly CapabilityNeed[]> {
  return selectRequirements(requirements, invocation, facts, source, false)
}

function selectRequirements(
  requirements: readonly CapabilityNeed[], invocation: Invocation, facts: Facts,
  source: Parameters<typeof toolRequirements>[3], rootBatch: boolean,
): Result<readonly CapabilityNeed[]> {
  const row = requirements.find(candidate => candidate.operation === invocation.tool)
  if (!row) return fail(missing, 'no installed requirement for this operation')
  if (source === 'ptc-resubmit' && invocation.tool === 'run_code') {
    const additional = requirements.find(candidate => candidate.operation === 'ptc.resubmit')
    if (!additional || typeof facts['run.covered'] !== 'boolean') return fail(missing, 'missing live PTC coverage')
    if (!facts['run.covered']) return fail('capability-missing', 'the retained worker does not cover this run', {
      contract: additional.contract, scope: additional.denialScope, missing: ['ptc.snapshot'],
    })
    return ok([row, additional])
  }
  if (source === 'pty-input' || invocation.tool === 'terminal_send') {
    return fail(missing, 'terminal input requires the live PTY owner and original snapshot, not a new root admission')
  }
  if (source === 'bash' && invocation.tool === 'bash' && invocation.kind === 'process' &&
    (!invocation.targets.length || rootBatch) && facts['run.covered'] === false) return ok([row])
  if (source !== 'file' || invocation.kind !== 'write' || !['write', 'edit', 'apply_patch'].includes(invocation.tool)) {
    return fail(missing, 'no live adapter for this operation')
  }
  return ok([row])
}

type Guarded = { source: Source; call?: Prepared; ops?: ReturnType<typeof captureOps> } | { denied: string }

export function dispatchHandlers(host: ManagedHost, port: DispatchBinding, installed?: InstalledDispatch) {
  // Set before invoking any adapter. A failed or abandoned attempt is never
  // replayable; a later prepare with the same call ID has a new object.
  const seen = new WeakSet<DispatchExecution>()
  const guards = new WeakMap<DispatchExecution, Guarded>()
  const { preserveRead: read, prepare, around, boundBash, resolve: readCall } = port
  const run = installed?.run ?? host.runManaged.bind(host)
  const preserveRead = (exec: DispatchExecution) => installed && !host.enhanced && exec.environment === undefined &&
    ['read', 'read_image', 'list', 'glob', 'grep'].includes(exec.name) && read === port.preserveRead && read?.call(port, exec) === true

  const live = (exec: DispatchExecution) => {
    const before = host.precheck()
    if (!before.ok) return before
    if (exec.environment !== undefined) return fail<never>('native-contract-unsupported', 'non-local tool dispatch')
    return ok(true)
  }

  const resolve = (exec: DispatchExecution, original?: Source, guarded?: Prepared): Result<Prepared> => {
    const before = live(exec)
    if (!before.ok) return before
    const call = readCall.call(port, exec)
    if (!call.ok) return call
    const { invocation, facts, budget } = call.value
    // Local adapter metadata only, never taken from DSH arguments or sent
    // over the Authority wire. Bind the parsed grouping before preparation.
    let widths: readonly number[] | undefined
    if (installed && Object.hasOwn(call.value, 'fileSteps')) {
      const steps = Reflect.get(call.value, 'fileSteps')
      if (!host.enhanced || installed.release !== '0.2.3-alpha.4' || invocation.tool !== 'apply_patch' ||
        !Array.isArray(steps) || !steps.length || !Object.isFrozen(steps)) return changed()
      widths = Object.freeze([...steps]) as readonly number[]
      if (widths.some(n => n !== 1 && n !== 2) ||
        (invocation.targets.length && widths.reduce((sum, n) => sum + n, 0) !== invocation.targets.length)) return changed()
    }
    const source = identify(exec)
    if (original && !sameSource(original, source)) return changed()
    let requirements: readonly CapabilityNeed[] | undefined = call.value.need ? [call.value.need] : undefined
    if (installed) {
      if (!installed.requirements.some(row => row.operation === exec.name)) {
        return fail(missing, 'no installed requirement for this operation')
      }
      if (invocation.tool !== exec.name || invocation.origin.hostRun !== host.binding.hostRun) {
        return fail('invalid-composition', 'the installed operation does not belong to this dispatch')
      }
      const definition = source.definition as { name?: unknown; execute?: unknown } | undefined
      const bash = exec.name === 'bash' && installed.release === '0.2.3-alpha.4' &&
        definition?.name === 'bash' && typeof definition.execute === 'function' &&
        boundBash === port.boundBash && boundBash?.call(port, exec) === true
      // Only the prepared, bound Enhanced adapter can select whole members.
      // Keep the generic requirement selector closed to nonempty Bash targets.
      const rootBatch = bash && invocation.targets.length > 0
      if (rootBatch && (!host.enhanced || !guarded || guarded.source !== invocation ||
        new Set(invocation.targets.map(target => target.member)).size !== invocation.targets.length ||
        !invocation.targets.every(target => isValidUuid(target.member) && Reflect.ownKeys(target).length === 2 &&
          isDeepStrictEqual(target, { member: target.member, components: [] })))) return changed()
      const selected = selectRequirements(installed.requirements, invocation, facts, bash ? 'bash' : 'file', rootBatch)
      if (!selected.ok) return selected
      requirements = selected.value
      // Both released pipelines provide token and root. The parent is a token
      // on rc.5 and a { token, environment } record on alpha.4.
      if (call.value.need !== undefined || !prepare || !around || invocation.env.kind !== 'local' ||
        !isDeepStrictEqual(facts, { 'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false,
          ...(bash && { 'run.covered': false }) }) ||
        source.sessionId !== invocation.origin.session || source.digest !== invocation.args ||
        source.parent !== undefined || source.parentCallId !== undefined || invocation.parent !== undefined ||
        typeof source.token !== 'symbol' || source.root !== invocation.call || !source.signal || source.signal !== budget.signal) {
        return fail('invalid-composition', 'the installed operation is not bound to this live call')
      }
    }
    if (!requirements?.length) return fail(missing, 'no installed requirement for this operation')
    if (!exec.callId || invocation.call !== exec.callId || invocation.tool !== exec.name ||
      invocation.origin.hostRun !== host.binding.hostRun || requirements.some(row => !row.all.length) ||
      requirements[0]!.operation !== exec.name) {
      return fail('invalid-composition', 'the live operation has no matching capability requirement')
    }
    const binding = host.binding
    if (installed && guarded && binding !== guarded.binding) return changed()
    const id = installed && !guarded ? dispatchCallId(host, invocation.call) : ok(guarded?.call ?? invocation.call)
    if (!id.ok) return id
    const copy = immutable(structuredClone({ invocation, facts, requirements }))
    const check = { facts: copy.facts, need: copy.requirements[0]!, correlation: id.value,
      ...(installed ? {} : { catalog: port.catalog!, context: port.context! }) }
    // Supplemental obligations narrow the same call without changing its tool.
    for (const need of copy.requirements) {
      const verified = host.precheck({ ...check, need })
      if (!verified.ok) return verified
    }
    return ok({ call: id.value, binding, widths, source: invocation, origin: invocation.origin,
      invocation: copy.invocation, budget: Object.freeze({ ...budget }), check, requirements: copy.requirements })
  }

  const guard = (exec: DispatchExecution) => {
    try {
      if (seen.has(exec)) {
        guards.delete(exec)
        return stale
      }
      seen.add(exec)
      if (installed && (inFileDispatch() || inOpsProjection() || activeOperationFrame()?.invocation.kind === 'process')) return stale
      if (preserveRead(exec)) {
        guards.set(exec, { source: identify(exec) })
        return
      }
      const call = resolve(exec)
      if (!call.ok) {
        guards.set(exec, { denied: call.error.code })
        return call.error.code
      }
      const ops = installed?.ops && captureOps(host, installed.ops, installed.requirements, call.value.call)
      if (ops && !ops.ok) {
        guards.set(exec, { denied: ops.error.code })
        return ops.error.code
      }
      guards.set(exec, { source: identify(exec), call: call.value, ...(ops ? { ops } : {}) })
    } catch { return 'invalid-composition' }
  }

  const execute = async (exec: DispatchExecution, next: () => Promise<unknown>) => {
    const initial = guards.get(exec)
    guards.delete(exec)
    if (initial && 'denied' in initial) {
      unwrap(live(exec))
      throw new Error(initial.denied)
    }
    if (installed && (inFileDispatch() || inOpsProjection() || activeOperationFrame()?.invocation.kind === 'process')) throw new Error(stale)
    if (initial && !initial.call && preserveRead(exec) && sameSource(initial.source, identify(exec))) return await next()
    unwrap(live(exec))
    if (!initial?.call || !sameSource(initial.source, identify(exec))) throw new Error(stale)
    unwrap(timely(initial.call.budget))
    if (installed && initial.call.binding !== host.binding) throw new Error(stale)
    const capture = initial.ops && unwrap(initial.ops)
    if (capture) unwrap(capture.current())
    if (installed) await prepare!.call(port, exec)
    const prepared = unwrap(resolve(exec, initial.source, initial.call))
    if (!matches(initial.call, prepared, !!installed)) throw new Error(stale)
    const { budget, check } = prepared
    // Retain the complete raw request for every later DSH check. Only the
    // separate wire invocation enters enforcement, admission and its frame.
    const invocation = installed ? Object.freeze({ ...prepared.invocation, call: prepared.call }) : prepared.invocation
    unwrap(timely(budget))
    if (capture) unwrap(capture.current())
    const ops = host.opsDispatchGuard()
    let handoff: (() => Result<true>) | undefined
    const result = await run(invocation, budget, async handle => {
      const accepted = host.enforcement.operation(handle)
      if (!accepted || host.opsDispatchGuard() !== ops || accepted.invocation !== invocation ||
        accepted.admission.call !== invocation.call || activeOperationFrame()?.handle !== handle) return changed()
      const admission = canonicalJson(accepted.admission)
      // The file adapter retires its preparation when around returns.
      // Check its exact execution identity without preparing a new operation.
      const stillActive = () => {
        const frame = host.enforcement.operation(handle)
        if (!frame || host.opsDispatchGuard() !== ops || activeOperationFrame()?.handle !== handle ||
          frame.invocation !== invocation || frame.scope !== accepted.scope || frame.admission !== accepted.admission ||
          canonicalJson(frame.admission) !== admission) return changed()
        const now = timely(budget)
        if (!now.ok) return now
        if (capture) {
          if (host.binding !== prepared.binding || !sameSource(initial.source, identify(exec))) return changed()
          const checked = capture.current()
          if (!checked.ok) return checked
          const tool = host.precheck(check)
          if (!tool.ok) return tool
        }
        return ok(true as const)
      }
      const current = () => {
        const active = stillActive()
        if (!active.ok) return active
        const final = resolve(exec, initial.source, prepared)
        if (!final.ok) return final
        if (!matches(prepared, final.value, false) || (installed &&
          (prepared.source !== final.value.source || prepared.origin !== final.value.origin))) return changed()
        return timely(budget)
      }
      let entered = false
      const enter = async (): Promise<Result<unknown>> => {
        if (entered) return changed()
        entered = true
        const ready = current()
        if (!ready.ok) return ready
        if (!installed) return ok(await next())
        let consumed = false
        return ok(await around!.call(port, exec, async () => {
          if (consumed) throw Object.assign(new Error(stale), { code: stale })
          consumed = true
          unwrap(current())
          if (invocation.kind === 'process') return await next()
          return await withFileDispatch(host, invocation, prepared.invocation, prepared.source, budget,
            () => {
              if (!sameSource(initial.source, identify(exec)) || host.opsDispatchGuard() !== ops) return false
              // This check also runs inside the child frame, where current()
              // would incorrectly require the parent to be topmost.
              const live = resolve(exec, initial.source, prepared)
              return live.ok && live.value.source === prepared.source && live.value.origin === prepared.origin &&
                matches(prepared, live.value, false)
            }, () => {
              captureActivity(host, initial.source.session, prepared.invocation, accepted)
              return next()
            }, prepared.widths)
        }, () => current().ok))
      }
      if (capture?.enabled) {
        return await runManagedOps(capture, accepted, budget, stillActive, enter, check => { handoff = check })
      }
      if (!ops || capture) return await enter()
      return await ops({
        trustedDispatch: true, origin: invocation.origin, operation: invocation.tool,
        tool: invocation.tool, kind: invocation.kind, argsHash: invocation.args, targets: invocation.targets,
        callId: invocation.call, protectionReady: host.precheck(check).ok, capabilityProven: true,
      }, budget, enter)
    }, check)
    if (result.ok && handoff && capture) {
      // The active frame has expired. Only veto the pending successful
      // waterfall delivery. There is no authority to run the body again.
      unwrap(timely(budget))
      if (host.binding !== prepared.binding || !sameSource(initial.source, identify(exec))) throw new Error(stale)
      unwrap(capture.current())
      unwrap(host.precheck(check))
      unwrap(handoff())
    }
    return unwrap(result)
  }
  return { guard, execute }
}
