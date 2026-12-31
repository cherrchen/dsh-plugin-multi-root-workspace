/** One step's veto only. The original grant never escapes its operation. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Budget } from '@dsh-plugin-multi-root-workspace/application/ports'
import { assemblySession } from '../compat/assembly-session.ts'
import { directoryVeto } from './managed-directory-veto.ts'
import { wrapMethod } from '../method-wrapper.ts'

type Check = () => Promise<boolean>
type Proof = { check: Check; current(): boolean; release(): void }
type Capture = { proof?: Proof; veto?: ReturnType<typeof directoryVeto> }
const captures = new WeakMap<AbortSignal, Capture>()

export function captureDelivery(signal: AbortSignal) {
  const slot: Capture = {}
  captures.set(signal, slot)
  return () => {
    captures.delete(signal)
    if (!slot.proof) slot.veto?.release()
    return slot.proof
  }
}

export async function holdDelivery(budget: Budget, paths: readonly string[]) {
  const slot = captures.get(budget.signal)
  if (!slot) return true
  if (slot.veto) return false
  slot.veto = directoryVeto(budget)
  return await slot.veto.hold(paths)
}

export function bindDelivery(signal: AbortSignal, create: () => Proof) {
  const slot = captures.get(signal)
  if (!slot?.veto) return
  const veto = slot.veto
  const proof = create()
  slot.proof = {
    check: proof.check,
    current: () => veto.current() && proof.current(),
    release() { veto.release(); proof.release() },
  }
}

type Step = {
  agent: Agent
  session: Agent['session']
  turn: number
  step: number
  signal: AbortSignal
  selection: Readonly<ModelSelection>
  inputs: readonly UserMessage[]
  check: Check
  current(): boolean
  release?(): void
  rollback(): void
}

function replaceable(service: object, method: string) {
  let target: object | null = service
  while (target && !Object.hasOwn(target, method)) target = Object.getPrototypeOf(target) as object | null
  const descriptor = target && Object.getOwnPropertyDescriptor(target, method)
  return typeof descriptor?.value === 'function' &&
    (target === service ? descriptor.configurable : Object.isExtensible(service))
}

export function installDeliveryCheck(scope: Context) {
  const proposals = new WeakMap<object, Step>()
  const claimed = new WeakMap<UserMessage, { agent: Agent; turn: number }>()
  scope.on('agent/inbox/claimed', ({ agent, turn, message }) => {
    if (message.source.kind === 'user') claimed.set(message, { agent, turn })
  }, { global: true })
  const opening = new Set<Step>()
  const running = new Map<Step, { attempts: number; checked: boolean }>()
  let installed = false
  const active = (step: Step) => !step.signal.aborted && proposals.get(step.session) === step &&
    running.has(step) && step.agent.session === step.session
  function stop(step: Step) {
    if (proposals.get(step.session) !== step) return
    step.rollback()
    if (!active(step)) {
      // DSH restores the claim itself until step/start.
      if (opening.has(step) && !step.signal.aborted && step.agent.session === step.session) {
        step.agent.cancel({ kind: 'hook', reason: 'Workspace disconnected before instruction delivery' }, { keepInbox: true })
      }
      return
    }
    // step/start settles DSH's inbox claim. Restore only original claimed
    // user objects still accepted by pre-step, never plugin messages.
    const { agent } = step
    agent.cancel({ kind: 'hook', reason: 'Workspace changed before instruction delivery' }, { keepInbox: true })
    const queued = new Set([...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(row => row.id))
    const retry = step.inputs.filter(message => {
      const original = claimed.get(message)
      return original?.agent === agent && original.turn === step.turn && !queued.has(message.id)
    })
    if (retry.length) agent.inbox.splice('next-turn', 0, 0, retry)
  }
  function clear(session: object) {
    const step = proposals.get(session)
    step?.release?.()
    if (step) { opening.delete(step); running.delete(step) }
    proposals.delete(session)
  }
  scope.inject(['llm', 'systemPrompt'], child => {
    const { llm, systemPrompt } = child
    if (!replaceable(llm, 'prepareCall') || !replaceable(systemPrompt, 'refreshContext')) return
    child.effect(() => {
      // prepareCall has no session parameter. A matching call can only supply
      // a provisional observation. It must never cancel or acknowledge a step.
      const restore = wrapMethod(llm, 'prepareCall', original => function(this: typeof llm, ...args) {
        const [config, signal] = args
        if (!signal || !config || args.length !== 2) return original.apply(this, args)
        const candidates = [...running].filter(([step]) => step.signal === signal && active(step) &&
          step.selection && step.selection.provider === config.provider && step.selection.model === config.model &&
          step.selection.reasoningEffort === config.reasoningEffort)
        for (const [, state] of candidates) state.attempts++
        const candidate = candidates[0]
        if (!candidate || candidates.length !== 1 || candidate[1].attempts !== 1) return original.apply(this, args)
        const [step, state] = candidate
        // NO_ADAPTER is recoverable upstream. Preserve the original outcome.
        return original.apply(this, args).finally(async () => {
          try {
            state.checked = installed && active(step) && step.current() && await step.check() &&
              installed && active(step) && step.current()
          } catch { state.checked = false }
        })
      })
      let restoreRefresh: () => void
      try {
        // This method still runs when all optional contexts are suppressed.
        restoreRefresh = wrapMethod(systemPrompt, 'refreshContext', original => function(this: typeof systemPrompt, ...args) {
          const result = original.apply(this, args)
          const request = args[1]
          const agent = request?.agent
          if (!agent || request.scope !== agent) return result
          const step = proposals.get(agent.session)
          if (!step || step.agent !== agent || step.signal !== request.signal ||
            step.selection !== request.modelSelection || !active(step)) return result
          const state = running.get(step)
          let valid = false
          try {
            valid = installed && assemblySession(request) === step.session &&
              state?.attempts === 1 && state.checked && step.current()
          } catch { /* Lack of proof vetoes only the matching live batch. */ }
          if (!valid) stop(step)
          return result
        })
      } catch (error) { restore(); throw error }
      installed = true
      return () => {
        installed = false
        try {
          for (const step of [...opening, ...running.keys()]) {
            stop(step)
            clear(step.session)
          }
        } finally {
          try { restoreRefresh() } finally { restore() }
        }
      }
    })
  })
  scope.on('session/event', (session, event) => {
    if (event.type === 'user/message' || event.type === 'step/end' || event.type === 'turn/end') clear(session)
    if (event.type !== 'step/start') return
    const step = proposals.get(session)
    if (!step || step.turn !== event.data.turn || step.step !== event.data.step) return
    opening.delete(step)
    running.set(step, { attempts: 0, checked: false })
    if (!installed || !active(step) || !step.current()) queueMicrotask(() => stop(step))
  }, { global: true })
  scope.on('session/disposed', session => {
    const step = proposals.get(session)
    if (step) stop(step)
    clear(session)
  }, { global: true })
  return (step: Step) => {
    clear(step.session)
    proposals.set(step.session, step)
    if (step.agent.status === 'running') opening.add(step)
  }
}
