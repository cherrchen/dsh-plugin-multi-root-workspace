/** Single-use bridge between DSH's async assembly and synchronous refresh.
 * No historical snapshot, grant or alternate root source is consulted. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { productionRootContext } from './root-context.ts'

const supervised = new WeakMap<Context, () => boolean>()
const slots = new WeakMap<Agent, {
  signal: AbortSignal
  session: Agent['session']
  revision: string
  current?: () => boolean
  read(): string | undefined
  release(): void
}>()

export function selectManagedPrompt(ctx: Context, available: () => boolean) {
  supervised.set(productionRootContext(ctx), available)
}

export function proposePrompt(agent: Agent, signal: AbortSignal, revision: string, read: () => string | undefined, release: () => void) {
  slots.get(agent)?.release()
  slots.set(agent, { session: agent.session, signal, revision, read, release })
}

export function admitPrompt(agent: Agent, signal: AbortSignal, revision: string, current: () => boolean) {
  const slot = slots.get(agent)
  if (slot?.signal === signal && slot.session === agent.session && slot.revision === revision) slot.current = current
}

export function managedPrompt(ctx: Context, agent: Agent, session: Agent['session'] | undefined, signal?: AbortSignal) {
  const available = supervised.get(productionRootContext(ctx))
  if (!available) return undefined
  const slot = slots.get(agent)
  const live = available()
  if (!slot?.current || slot.session !== session || session !== agent.session ||
    !signal || signal.aborted || slot.signal !== signal) return live ? '' : null
  slots.delete(agent)
  try {
    if (!live) return null
    return slot.current() ? slot.read() ?? '' : ''
  } finally { slot.release() }
}
