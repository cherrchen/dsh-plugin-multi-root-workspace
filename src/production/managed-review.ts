/** Read-only reviewer input on the installed Host. Never supply this scope
 * to a tool, nested dispatch or an externally provided callback. */
import { isDeepStrictEqual } from 'node:util'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { ReviewContextBuildInput } from '@dsh-plugin-multi-root-workspace/features/review'
import type { ReviewExecution } from '../review-context.ts'
import { touchedPathOfToolCall } from '../instructions.ts'
import { nativeInstructionFingerprint } from '../compat/review-session.ts'
import { installedAuthority } from './installed-authority.ts'
import { readDisplay } from './managed-display.ts'
import { readInstalledRoots, recheckLiveSession, type RootLiveSession } from './root-gate.ts'
import { getProductionRuntime } from './runtime.ts'

// A managed service operation has a unique signal, even if callers share
// their cancellation source. A compatibility caller has no such observation.
const observations = new WeakMap<AbortSignal, () => boolean>()

export async function withReviewObservation<T>(signal: AbortSignal, current: () => boolean, body: () => Promise<T>) {
  const check = () => {
    if (signal.aborted || !current()) throw new Error('review-context: incomplete or stale managed activity')
  }
  check()
  observations.set(signal, current)
  try {
    const result = await body()
    check()
    return result
  } finally { observations.delete(signal) }
}

export async function managedReviewInput(ctx: Context, live: RootLiveSession, exec: ReviewExecution,
  base: ReviewContextBuildInput): Promise<ReviewContextBuildInput> {
  const initialEpoch = base.readOpsEpoch?.()
  const initialToken = ctx.get('multiRootOpsCompatibility')?.token
  const owner = installedAuthority(ctx)
  const runtime = await getProductionRuntime(ctx)
  const agent = exec.agent
  if (!runtime.ok || !owner?.launch.supervisedEntry || !agent) throw new Error('review-context: missing managed Host')
  const { composition, managedHost: host } = runtime.value
  const { review, context, ops } = composition
  const budget = { signal: AbortSignal.any([base.budget.signal, AbortSignal.timeout(20_000)]),
    deadlineMonoMs: performance.now() + 20_000 }
  const generation = ops.status().generation
  const settings = composition.settings()
  const guard = host.opsDispatchGuard()
  const opsCurrent = () => {
    if (ctx.get('multiRootOpsCompatibility')?.token !== initialToken ||
      ops.captureReviewToken() !== initialToken || ops.status().generation !== generation ||
      base.readOpsEpoch?.() !== initialEpoch) return false
    if (!initialToken) return !ops.isEnabled()
    return !!guard && host.opsDispatchGuard() === guard && !!ctx.get('settings') &&
      host.canOffer('ops', {}) && host.canOffer('instructions', {}) && ops.checkReviewToken(initialToken).ok &&
      observations.get(base.budget.signal)?.() === true && exec.parent === undefined &&
      base.readOpsToken?.() === base.opsToken
  }
  const liveNow = () => !budget.signal.aborted && performance.now() < budget.deadlineMonoMs &&
    installedAuthority(ctx) === owner && !owner.retired && !composition.disposed && composition.settings() === settings &&
    settings.values.autoReview === true && review.resolveIntegration().loaded && review.activeBaseline() !== undefined &&
    host.canOffer('review', {}) && !!host.enhanced && opsCurrent() &&
    ctx.get('agents')?.get(agent.id) === agent && agent.session === live.session && recheckLiveSession(ctx, live).ok &&
    nativeInstructionFingerprint(agent.session) === base.nativeInstructionFingerprint
  const stale = () => fail<never>('session-stale', 'the managed review input changed')
  if (!liveNow()) throw new Error('review-context: managed review unavailable')
  const target = touchedPathOfToolCall(exec.name, JSON.stringify(exec.arguments))
  if (initialToken && !target) throw new Error('review-context: unproved managed OPS target')
  // The installed fs.resolve/processPath pair belongs to a tool frame.
  // Resolve only spelling here. The strict reader probes inside its admission.
  const targetPaths = target === undefined ? [] : [resolve(live.effectiveCwd, target)]
  const read = async () => {
    if (!liveNow()) return stale()
    const result = await readDisplay(host, context, base.origin, budget, { tool: exec.name, targetPaths, activeChain: [] })
    if (!result.ok) return result
    if (!liveNow() || !result.value.current() || !('instructions' in result.value.value)) return stale()
    return ok({ scope: result.value.scope, source: result.value.value })
  }
  let viewed: Extract<Awaited<ReturnType<typeof read>>, { ok: true }>['value'] | undefined
  return {
    ...base, mode: 'enhanced', budget,
    nativeInstructionProvenance: context.knownRoots({ origin: base.origin, session: agent.session }).map(row => row.root),
    readOpsEpoch: () => ops.status().generation.toString(),
    gate: {
      run: async () => fail('admission-required', 'review observations do not grant execution'),
      probe: async ref => {
        if (ref !== base.origin) return stale()
        const fresh = await read()
        if (!fresh.ok) return fresh
        if (viewed && !isDeepStrictEqual(viewed, fresh.value)) return stale()
        return ok(fresh.value.scope)
      },
    },
    registry: {
      refresh: async key => key === live.sessionCwd && liveNow()
        ? await readInstalledRoots(ctx, base.origin, budget, 'refresh') : stale(),
      view: async key => {
        if (key !== live.sessionCwd) return stale()
        const result = await read()
        if (!result.ok) return result
        viewed = result.value
        return ok(viewed.scope)
      },
    },
    instructionSource: {
      snapshot: async query => query.origin === base.origin && viewed && liveNow()
        ? ok(viewed.source.instructions) : stale(),
    },
  }
}
