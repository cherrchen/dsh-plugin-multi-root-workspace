/** Supervised pre-step consumer. Only the registered Agent may claim its
 * original live Session. No display or management request enters this path. */
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { assemblySession } from '../compat/assembly-session.ts'
import { loadInstructionMessageFactory } from '../compat/llm-message.ts'
import { captureDelivery, installDeliveryCheck } from './managed-delivery.ts'
import { admitPrompt, proposePrompt, selectManagedPrompt } from './managed-prompt.ts'
import { readDisplay } from './managed-display.ts'
import { installedAuthority } from './installed-authority.ts'
import { recheckLiveSession, resolveRootLiveSession, rootOriginOf } from './root-gate.ts'

export async function mountManagedInstructions(ctx: Context, closing: AbortSignal) {
  const owner = installedAuthority(ctx)
  if (!owner?.currentFeatures || !owner.launch.supervisedEntry) return
  selectManagedPrompt(ctx, () => !closing.aborted && installedAuthority(ctx) === owner && !owner.retired && owner.host?.businessReady === true)
  const { getProductionRuntime } = await import('./runtime.ts')
  const runtime = await getProductionRuntime(ctx)
  if (!runtime.ok || !runtime.value.managedHost.canOffer('instructions', {})) return
  const { composition, managedHost } = runtime.value
  return ctx.inject(['agents'], scope => {
    const lifetime = new AbortController()
    scope.effect(() => () => lifetime.abort())
    scope.inject(['systemPrompt'], child => {
      child.on('system-prompt/assemble', async (_initial, request, next) => {
        const assembly = await next()
        const { agent, signal } = request
        const session = assemblySession(request)
        const slot = assembly.contexts.find(row => row.name === 'multi-root:scope')
        if (!slot || !agent || !session || !signal || session !== agent.session ||
          scope.agents.get(agent.id) !== agent || signal.aborted) return assembly
        const origin = rootOriginOf(ctx, session.id)
        if (!origin.ok) return assembly
        const live = resolveRootLiveSession(ctx, origin.value)
        if (!live.ok || live.value.session !== session) return assembly
        const budget = { signal: AbortSignal.any([signal, closing, lifetime.signal, AbortSignal.timeout(20_000)]),
          deadlineMonoMs: performance.now() + 20_000 }
        const result = await readDisplay(managedHost, composition.context, origin.value, budget)
        if (!result.ok || !('text' in result.value.value)) return assembly
        const contribution = result.value.value
        const text = contribution.text && result.value.scope.roots.length
          ? contribution.text.replace('] are writable additional roots', '] are candidate additional roots for the file write tool')
            + ' File write candidates require a fresh check for each operation. This does not establish write access for Bash, PTY, PTC or other tools.'
          : contribution.text
        const read = () => !budget.signal.aborted && !composition.disposed && scope.agents.get(agent.id) === agent &&
          agent.session === session && recheckLiveSession(ctx, live.value).ok && result.value.current() ? text : undefined
        const rendered = read() ?? ''
        proposePrompt(agent, signal, result.value.scope.revision, read, () => result.value.release?.())
        assembly.contexts = assembly.contexts.map(row => row === slot ? { ...row, text: rendered, interpolate: false } : row)
        return assembly
      }, { global: true, prepend: true })
    })
    const propose = installDeliveryCheck(scope)
    const pending = new WeakMap<object, AbortController>()
    // A waterfall decision is only a proposal. Session publication is the
    // receipt, including when a different listener cancels during append.
    const outstanding = new WeakMap<object, { handoff: AbortController; cancel(): void; appended(value: unknown): boolean }>()
    function rollback(session: object) {
      outstanding.get(session)?.cancel()
      outstanding.delete(session)
    }
    scope.on('session/disposed', session => {
      rollback(session)
      pending.get(session)?.abort()
      pending.delete(session)
      composition.context.resumeSession({ sessionId: session.id, session })
    }, { global: true })
    scope.on('session/event', (session, event) => {
      if (event.type === 'user/message' && outstanding.get(session)?.appended(event.data)) outstanding.delete(session)
      if (event.type === 'turn/end' || event.type === 'step/end') rollback(session)
      if (event.type !== 'tool/call' && event.type !== 'tool/result') return
      const origin = rootOriginOf(ctx, session.id)
      if (!origin.ok) return
      const live = resolveRootLiveSession(ctx, origin.value)
      if (!live.ok || live.value.session !== session || !managedHost.canOffer('instructions', {})) return
      const activity = { type: event.type, data: event.data, origin: origin.value,
        ...(event.type === 'tool/call' ? { cwd: live.value.effectiveCwd, seq: event.seq } : { sourceEventSeqs: event.sourceEventSeqs }), session }
      composition.context.recordToolEvent(activity)
    }, { global: true })
    scope.on('agent/pre-step', async ({ agent, signal, turn, step, modelSelection, messages: inputs }, next) => {
      const session = agent.session
      const origin = rootOriginOf(ctx, session.id)
      const decision = await next()
      if (decision.kind !== 'enter' || pending.has(session) || agent.session !== session ||
        scope.agents.get(agent.id) !== agent || installedAuthority(ctx) !== owner) return decision
      if (!origin.ok) return decision
      const live = resolveRootLiveSession(ctx, origin.value)
      if (!live.ok || live.value.session !== session) return decision
      const budget = Object.freeze({ signal: AbortSignal.any([signal, closing, lifetime.signal, AbortSignal.timeout(20_000)]),
        deadlineMonoMs: performance.now() + 20_000 })
      const current = () => !budget.signal.aborted && performance.now() < budget.deadlineMonoMs &&
        installedAuthority(ctx) === owner && !owner.retired && !composition.disposed &&
        managedHost.canOffer('instructions', {}) && agent.session === session && scope.agents.get(agent.id) === agent &&
        recheckLiveSession(ctx, live.value).ok
      if (!current()) return decision
      rollback(session)
      const handoff = new AbortController()
      pending.set(session, handoff)
      let published = false
      try {
        const create = await loadInstructionMessageFactory()
        if (!current()) return decision
        const take = captureDelivery(budget.signal)
        const result = await composition.context.prepareStep({ origin: origin.value, session, budget, signal: handoff.signal })
          .catch(error => { take()?.release(); throw error })
        const proof = take()
        if (!result.ok || !proof || !current()) {
          proof?.release()
          return decision
        }
        const verified = () => current() && proof.current()
        propose({
          agent, session, turn, step, signal, selection: modelSelection,
          inputs: inputs.filter(item => decision.messages.includes(item)), check: proof.check,
          current: verified, release: proof.release,
          rollback: () => { if (outstanding.get(session)?.handoff === handoff) rollback(session) },
        })
        admitPrompt(agent, signal, result.value.revision, verified)
        if (!result.value.messages.length) return decision
        const messages = result.value.messages.map(row => create({ plugin: row.plugin, text: row.content }))
        if (!current()) return decision
        const ready = { ...decision, messages: [...decision.messages, ...messages] }
        let index = 0
        outstanding.set(session, {
          handoff, cancel: () => handoff.abort(),
          appended(value) {
            if (isDeepStrictEqual(messages[index], value)) index++
            return index === messages.length
          },
        })
        published = true
        return ready
      } finally {
        if (!published) handoff.abort()
        if (pending.get(session) === handoff) pending.delete(session)
      }
    }, { prepend: true })
  })
}
