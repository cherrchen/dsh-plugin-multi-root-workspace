/** Private OPS projection of an already admitted, installed tool. Only the
 * original guard can enter the feature gate. The body and its descendants
 * never inherit either projection slot. Neither slot opens an execution frame. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { fail, ok, type Budget, type Id, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { CapabilityNeed } from '@dsh-plugin-multi-root-workspace/domain'
import { activeOperationFrame, type OperationView } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { OpsFeature } from '@dsh-plugin-multi-root-workspace/features/ops'
import type { ManagedHost, ManagedOpsGuard } from '../bootstrap.ts'
import type { FeatureAdmissionRequest, FeatureGate, FeatureGateContext, FeatureScope } from './feature-gate.ts'

type Check = () => Result<true>
type Observation = Readonly<{
  effectiveCwd: string
  current: Check
  review(): Promise<Result<true>>
}>
export type ManagedOpsSource = Readonly<{
  guard: ManagedOpsGuard
  gate: FeatureGate
  feature: OpsFeature
  current(): boolean
  observe(frame: OperationView, budget: Budget): Result<Observation>
}>
type Capture = Readonly<{ source: ManagedOpsSource; enabled: boolean; current: Check }>
const stale = () => fail<never>('stale-authorization', 'the installed OPS dispatch changed')
const changed = () => fail<never>('ops-generation-stale', 'the OPS protection changed before delivery')

/** Pin even the disabled generation before asynchronous preparation. */
export function captureOps(
  host: ManagedHost, read: () => ManagedOpsSource | undefined, requirements: readonly CapabilityNeed[], call: Id,
): Result<Capture> {
  const source = read()
  if (!source || !source.current()) return stale()
  const { feature, guard } = source
  const { generation, enabled } = feature.status()
  const token = feature.captureToken()
  const resolver = host.capabilityResolver
  const need = requirements.find(row => row.operation === 'ops')
  const current: Check = () => {
    if (source !== read() || host.opsDispatchGuard() !== guard || host.capabilityResolver !== resolver ||
      !source.current()) return stale()
    const status = feature.status()
    if (status.closed || generation !== status.generation || enabled !== status.enabled ||
      feature.captureToken() !== token || enabled !== !!token) return changed()
    if (!enabled) return ok(true)
    if (!need || !need.all.some(id => id === 'ops.guard') || need.contract !== 'TGT-OPS' ||
      need.denialScope !== 'operation') return fail('capability-condition-unavailable', 'the installed OPS requirement is unavailable')
    const checked = host.precheck({ need, correlation: call })
    return checked.ok ? ok(true) : checked
  }
  const ready = current()
  return ready.ok ? ok({ source, enabled, current }) : ready
}

type Pending = {
  gate: FeatureGate
  budget: Budget
  phase: 'initial' | 'projected' | 'review' | 'reviewing' | 'reviewed' | 'closed'
  frame: OperationView
  current: Check
  observation: Observation
}
const pending = new AsyncLocalStorage<Pending>()

/** Within either projection, including an inherited, already closed slot,
 * a nested tool cannot be another independent DSH dispatch. */
export function inOpsProjection() {
  return pending.getStore() !== undefined
}

function project(p: Pending): FeatureGateContext {
  const { admission, invocation, scope } = p.frame
  const { origin } = invocation
  const stamp = admission.stamps.find(row => row.hostRun === origin.hostRun)!
  // Only the original immutable execution scope contributes permissions.
  // The subsequent management read can veto, never extend, this projection.
  const projection: FeatureScope = {
    origin, session: origin.session, sessionEpoch: origin.epoch, hostRun: origin.hostRun,
    key: { ...scope.key }, primaryRoot: scope.primaryRoot, effectiveCwd: p.observation.effectiveCwd,
    platform: scope.platform, mode: scope.mode, sessionMode: scope.sessionMode, authority: scope.authority,
    revision: stamp.rev, incarnation: admission.snapshot as unknown as Id, roots: scope.roots,
    registered: scope.roots.map(root => ({ ...root, state: 'available' as const })),
    writableRoots: scope.writableRoots, deniedRoots: scope.deniedRoots, activeTool: invocation.tool,
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
    ...(scope.toolAccess === undefined ? {} : { toolAccess: scope.toolAccess }),
    ...(scope.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: scope.toolAccessInvalid }),
  }
  return { origin, admission: structuredClone(admission), scope: projection }
}

export function opsProjection<T>(
  gate: FeatureGate, request: FeatureAdmissionRequest, budget: Budget,
  body: (context: FeatureGateContext) => Promise<Result<T>>,
): Promise<Result<T>> | undefined {
  const p = pending.getStore()
  if (!p || p.gate !== gate) return
  const { invocation } = p.frame
  const result = p.phase === 'review'
  const expected = {
    origin: invocation.origin, tool: invocation.tool, kind: invocation.kind, argsHash: invocation.args,
    targets: invocation.targets, operation: result ? invocation.tool + '.result' : invocation.tool,
    ...(result ? {} : { callId: invocation.call }),
  }
  if ((!result && p.phase !== 'initial') || budget !== p.budget || request.origin !== invocation.origin ||
    request.targets !== invocation.targets || !isDeepStrictEqual(request, expected)) return Promise.resolve(stale())
  p.phase = result ? 'reviewing' : 'projected'
  return consume(p, result, body)
}

async function consume<T>(
  p: Pending, result: boolean, body: (context: FeatureGateContext) => Promise<Result<T>>,
): Promise<Result<T>> {
  const current = p.current()
  if (!current.ok) return current
  if (result) {
    const reviewed = await p.observation.review()
    if (!reviewed.ok) return reviewed
    const ready = p.current()
    if (!ready.ok) return ready
  }
  const value = await body(project(p))
  if (!value.ok) return value
  const checked = p.current()
  if (!checked.ok) return checked
  if (result) p.phase = 'reviewed'
  return value
}

/** Retain a read-only last check through the return to the DSH waterfall.
 * It can refuse an outstanding handoff, never undo or repeat the tool body. */
export async function runManagedOps(
  capture: Capture, frame: OperationView, budget: Budget, currentFrame: Check,
  enter: () => Promise<Result<unknown>>, retain: (check: Check) => void,
): Promise<Result<unknown>> {
  const { source } = capture
  const observed = source.observe(frame, budget)
  if (!observed.ok) return observed
  const observation = observed.value
  const current = (): Result<true> => {
    if (activeOperationFrame()?.handle !== frame.handle) return stale()
    const checked = currentFrame()
    return checked.ok ? observation.current() : checked
  }
  const p: Pending = { gate: source.gate, frame, budget, phase: 'initial', current, observation }
  const { invocation } = frame
  try {
    const result = await pending.run(p, () => source.guard({
      trustedDispatch: true, origin: invocation.origin, operation: invocation.tool,
      tool: invocation.tool, kind: invocation.kind, argsHash: invocation.args, targets: invocation.targets,
      callId: invocation.call, protectionReady: true, capabilityProven: true,
    }, budget, async () => {
      if (p.phase !== 'projected') return stale()
      const ready = current()
      if (!ready.ok) return ready
      const response = await pending.exit(enter)
      p.phase = 'review'
      return response
    }))
    if (!result.ok) return result
    if (p.phase !== 'reviewed') return stale()
    const checked = current()
    if (!checked.ok) return checked
    retain(observation.current)
    return result
  } finally {
    p.phase = 'closed'
  }
}
