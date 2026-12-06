/** Registered parent fixtures for external backend activation tests. */

import { randomUUID } from 'node:crypto'
import { onTestFinished } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createInboxStub } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionStore, createTestSession } from '../support/session.ts'
const parents = new WeakMap<Context, Promise<WeakMap<Agent, Agent>>>()

/** Mount only the registries needed by an external child's parent; no model is driven. */
function parentStore(ctx: Context): Promise<WeakMap<Agent, Agent>> {
  const existing = parents.get(ctx)
  if (existing !== undefined) return existing
  onTestFinished(() => ctx.fiber.dispose())
  const ready = (async () => {
    if (ctx.get('sessions') === undefined) await ctx.plugin(SessionStore)
    if (ctx.get('agents') === undefined) {
      if (ctx.get('sessionProjections') === undefined) await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
    }
    return new WeakMap<Agent, Agent>()
  })()
  parents.set(ctx, ready)
  return ready
}

/** Register a parent with a real Session and an observable, non-driving Inbox. */
export async function externalTestParent(ctx: Context, cwd?: string): Promise<Agent> {
  await parentStore(ctx)
  const session = createTestSession(ctx, SessionId(randomUUID()), {
    meta: cwd === undefined ? {} : { cwd },
  })
  const inbox = createInboxStub()
  const parent: Agent = {
    id: session.id,
    session,
    ctx,
    options: {},
    // `0.2.3-alpha.3` reads the parent's current model choice when resolving a
    // delegated child's options; older releases have no such member and ignore
    // the extra field. No model step runs in this fixture, so it reports none.
    model: { current: () => undefined, select: () => undefined },
    status: 'idle',
    inbox,
    send: (message, target) => { inbox.append(target, message) },
    followup: (message) => { inbox.append('next-turn', message) },
    steer: (message) => { inbox.append('next-step', message) },
    inject: (message) => { inbox.append('next-step', message) },
    cancel: (_cause, options) => { if (!options?.keepInbox) inbox.clear() },
    whenIdle: () => Promise.resolve(),
    runMaintenance: task => task(new AbortController().signal),
  }
  ctx.agents.register(parent)
  return parent
}
