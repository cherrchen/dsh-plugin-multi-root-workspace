/** Installed metadata and instruction reads. Never expose this gate through
 * composition.gate or accept a caller-supplied callback on the Host surface. */
import { isDeepStrictEqual } from 'node:util'
import { fail, ok, type Budget, type Id, type Invocation, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { pathRelation, type CapabilityId } from '@dsh-plugin-multi-root-workspace/domain'
import { activeOperationFrame, type OperationView } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { ManagedHost } from '../bootstrap.ts'
import type { FeatureComposition } from './feature-composition.ts'
import type { FeatureGate, FeatureScope } from './feature-gate.ts'
import { dispatchCallId, inFileDispatch } from './managed-call-ids.ts'
import type { InstalledDispatch } from './managed-dispatch.ts'
import type { ManagedFileObservation, ManagedFileSource } from './managed-files.ts'
import { inOpsProjection } from './managed-ops.ts'

// A Session event offers a correlation only. A matching file execution
// may fill this one slot from its live, already admitted target.
type ActivityCall = { session: object; origin: OriginRef; callId: string; tool: string; args?: unknown; arguments?: string }
type Member = { id: Id; incarnation: Id; root: string; components: readonly string[]; platform: FeatureScope['platform'] }
type Ticket = { tool: string; origin: OriginRef; digest: string; claimed: boolean; member?: Member }
const activities = new WeakMap<ManagedHost, WeakMap<object, Map<string, Ticket>>>()
const owners = new WeakMap<FeatureGate, ManagedHost>()

function observeActivity(gate: FeatureGate, call: ActivityCall) {
  const host = owners.get(gate)
  const sessions = host && activities.get(host)
  if (!sessions || !host) return undefined
  const id = call.callId
  const calls = sessions.get(call.session) ?? new Map<string, Ticket>()
  sessions.set(call.session, calls)
  if (calls.delete(id)) return undefined
  const raw = call.args ?? call.arguments
  const digest = sha256Hex(canonicalJson(typeof raw === 'string' ? JSON.parse(raw) : raw))
  const ticket: Ticket = { tool: call.tool, origin: { ...call.origin }, digest, claimed: false }
  if (calls.size >= 128) calls.delete(calls.keys().next().value!)
  calls.set(id, ticket)
  return () => {
    if (activities.get(host) !== sessions || calls.get(id) !== ticket) return undefined
    calls.delete(id)
    return ticket.member
  }
}

export function captureActivity(host: ManagedHost, session: object | undefined, raw: Invocation, frame: OperationView) {
  const ticket = session && activities.get(host)?.get(session)?.get(raw.call)
  if (!ticket) return
  if (ticket.claimed) { delete ticket.member; return }
  ticket.claimed = true
  const target = raw.targets[0]
  const { scope, admission, invocation } = frame
  if (!target || raw.targets.length !== 1 || !isDeepStrictEqual(raw.origin, ticket.origin) ||
    raw.tool !== ticket.tool || raw.args !== ticket.digest || invocation.kind !== 'write' ||
    (raw.tool !== 'write' && raw.tool !== 'edit') || activeOperationFrame()?.handle !== frame.handle ||
    !isDeepStrictEqual(admission.rights, [{ target, access: 'write' }]) ||
    scope.authority !== 'available' || scope.activeTool !== raw.tool || scope.roots.length !== 1) return
  const member = scope.roots[0]
  if (!member?.incarnation || member.id !== target.member) return
  ticket.member = { root: member.path, id: member.id, incarnation: member.incarnation,
    components: [...target.components], platform: scope.platform }
}

const bindings = new WeakMap<FeatureGate, FeatureGate>()
const stale = () => fail<never>('stale-authorization', 'the managed context changed')
const unavailable = () => fail<never>('capability-condition-unavailable', 'the installed context requirement is unavailable')

/** Only the internal feature instances close over this wrapper. */
export function privateContextGate(gate: FeatureGate): FeatureGate {
  const privateGate: FeatureGate & { observeActivity(call: ActivityCall): ReturnType<typeof observeActivity> } = {
    observeActivity: call => observeActivity(gate, call),
    probe: origin => gate.probe(origin),
    run(request, budget, body) {
      return (bindings.get(gate) ?? gate).run(request, budget, body)
    },
  }
  return privateGate
}

function requirement(operation: string) {
  switch (operation) {
    case 'context.systemPrompt.context':
    case 'context.instructions.prepare':
    case 'context.instructions.deliver': return ['instructions', 'context.instructions'] as const
    case 'context.reviewSnapshot':
    case 'context.reviewSnapshot.deliver': return ['review', 'review.snapshot'] as const
    // A routing observation is not permission to start a language server.
    case 'lsp.route': return ['lsp', 'lsp.route'] as const
    default: return undefined
  }
}

export function attachContextReads(
  host: ManagedHost, composition: FeatureComposition, dispatch: InstalledDispatch,
  serving: () => boolean, resolve: (ref: OriginRef) => Result<ManagedFileSource>,
  observe: (frame: OperationView, budget: Budget) => Result<ManagedFileObservation & { readonly presentation?: FeatureScope
    holdDelivery?(): Promise<boolean>
    bindDelivery?(check: () => Promise<boolean>): void }>,
): void {
  const { gate, review, context, lsp } = composition
  const { binding, capabilityResolver } = host
  if (bindings.has(gate)) throw new Error('invalid-composition')
  const attached: FeatureGate = {
    probe: origin => gate.probe(origin),
    async run(request, parent, body) {
      const pair = requirement(request.operation)
      if (!pair || request.kind !== 'read' || !request.origin || request.ssh) return unavailable()
      const [tool, capability] = pair
      const need = dispatch.requirements.find(row => row.operation === tool)
      if (!need || !need.all.includes(capability as CapabilityId)) return unavailable()
      if (activeOperationFrame() || inFileDispatch() || inOpsProjection() || !serving()) return stale()
      const { signal, deadlineMonoMs } = parent
      if (signal.aborted) return fail('cancelled', 'context read cancelled')
      if (!Number.isFinite(deadlineMonoMs) || performance.now() >= deadlineMonoMs) return fail('timeout', 'context read expired')
      const origin = request.origin
      const resolved = resolve(origin)
      if (!resolved.ok) return resolved
      const source = resolved.value
      const settings = composition.settings()
      const generation = tool === 'review' ? composition.ops.status().generation : undefined
      const sameGeneration = () => generation === undefined || composition.ops.status().generation === generation
      const changed = () => sameGeneration() ? stale()
        : fail<never>('review-context/ops-generation-changed', 'OPS compatibility changed during review')
      const current = () => sameGeneration() && bindings.get(gate) === attached && serving() && !composition.disposed &&
        composition.gate === gate && composition.context === context && composition.lsp === lsp &&
        composition.review === review && composition.settings() === settings &&
        (tool !== 'review' || (settings.values.autoReview === true && review.resolveIntegration().status === 'enabled')) &&
        host.binding === binding && host.capabilityResolver === capabilityResolver && dispatch.checkNeed(need) &&
        parent.signal === signal && parent.deadlineMonoMs === deadlineMonoMs && !signal.aborted &&
        performance.now() < deadlineMonoMs && source.current()
      if (!current()) return stale()
      const budget = Object.freeze({ signal, deadlineMonoMs })
      const listed = await source.management(budget)
      if (!listed.ok) return listed
      if (!current()) return changed()
      // Management supplies candidate IDs only. The ordered read below must
      // independently grant every target and reproduce this exact version.
      const view = listed.value
      const targets = view.rows.filter(row => row.member.state === 'available')
        .map(row => ({ member: row.member.id, components: [] as string[] }))
      const call = dispatchCallId(host, request.operation as Id)
      if (!call.ok) return call
      const invocation: Invocation = {
        call: call.value, origin, tool, kind: 'read', targets,
        env: { kind: 'local', namespace: source.namespace }, policy: source.policy, limits: source.limits,
        args: sha256Hex(canonicalJson({ operation: request.operation, targets, version: view.version })),
      }
      return await dispatch.run(invocation, budget, async handle => {
        const frame = host.enforcement.operation(handle)
        if (!frame || activeOperationFrame()?.handle !== handle || frame.invocation !== invocation ||
          frame.admission.call !== call.value || !isDeepStrictEqual(frame.admission.rights,
            targets.map(target => ({ target, access: 'read' })))) return changed()
        const observed = observe(frame, budget)
        if (!observed.ok) return observed
        const observation = observed.value
        const execution = frame.scope
        const own = frame.admission.stamps.filter(stamp => stamp.hostRun === origin.hostRun)
        if (!current() || !observation.current().ok || own.length !== 1 ||
          !isDeepStrictEqual(own[0], view.version) || !isDeepStrictEqual(execution.key, view.key) ||
          execution.activeTool !== tool || execution.writableRoots.length || execution.roots.length !== targets.length ||
          execution.roots.some(root => !targets.some(target => target.member === root.id) ||
            !observation.rows.some(row => row.member === root.id && row.state === 'available' &&
              row.incarnation === root.incarnation && row.canonical === root.path) ||
            (execution.protectedHome !== undefined && pathRelation(root.path, execution.protectedHome, execution.platform) !== 'disjoint') ||
            observation.rows.some(row => row.boundary !== undefined &&
              pathRelation(root.path, row.boundary, execution.platform) !== 'disjoint'))) return changed()
        const live = () => current() && observation.current().ok && activeOperationFrame()?.handle === handle &&
          host.enforcement.operation(handle)?.admission === frame.admission
        // Delivery mutates a ledger synchronously. Review first there. For
        // async discovery, recheck after I/O and before returning the result.
        const committing = request.operation.endsWith('.deliver')
        // Pin the admitted read targets before Authority independently
        // compares the live objects with its recorded membership.
        if (request.operation === 'context.instructions.deliver' && observation.holdDelivery &&
          (!await observation.holdDelivery() || !live())) return changed()
        if (committing && (!(await observation.review(view)).ok || !live())) return changed()
        const scope: FeatureScope = {
          origin, session: origin.session, sessionEpoch: origin.epoch, hostRun: origin.hostRun,
          key: { ...execution.key }, primaryRoot: execution.primaryRoot, effectiveCwd: observation.effectiveCwd,
          platform: execution.platform, mode: execution.mode, sessionMode: execution.sessionMode,
          authority: execution.authority, revision: view.version.rev, activeTool: tool,
          incarnation: sha256Hex(canonicalJson({ view, rows: observation.rows, policy: source.policy,
            limits: source.limits, settings: settings.version, tool, ...(generation === undefined ? {} : { generation }) })) as unknown as Id,
          roots: execution.roots.map(row => ({ ...row })), writableRoots: [], deniedRoots: [...execution.deniedRoots],
          registered: observation.rows.map(row => ({ id: row.member, path: row.canonical, state: row.state,
            incarnation: row.incarnation, access: row.access })),
        }
        if (request.operation === 'context.instructions.deliver') {
          // A separate ordered read after the adapter's last await must see
          // the identical Authority rows, incarnations, policy and settings.
          // Never run the original (ledger-mutating) body a second time.
          observation.bindDelivery?.(async () => {
            if (!current()) return false
            const checked = await attached.run(request, parent, async fresh =>
              ok(isDeepStrictEqual(fresh.scope, scope)))
            return checked.ok && checked.value === true && current()
          })
        }
        const presentation = request.operation === 'context.systemPrompt.context'
        if (presentation && !observation.presentation) return unavailable()
        const result = await body({ origin, scope: presentation ? structuredClone(observation.presentation!) : scope,
          admission: structuredClone(frame.admission) })
        if (!result.ok) return result
        if (!committing && (!live() || !(await observation.review(view)).ok)) return changed()
        return live() ? result : changed()
      }, { need })
    },
  }
  bindings.set(gate, attached)
  owners.set(gate, host)
  activities.set(host, new WeakMap())
  host.ownDispatch(() => { bindings.delete(gate); owners.delete(gate); activities.delete(host) })
}
