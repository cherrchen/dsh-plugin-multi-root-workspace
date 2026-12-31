import { challengePinnedRoot } from './inherited-replacement.ts'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import type { OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import { getProductionRuntime } from '../../src/production/runtime.ts'

export async function exerciseContext(ctx: Context, session: Agent['session'], origin: OriginRef, extra: string, enabled: boolean, configured?: string, catalog = false,
  requestCompleted?: () => void) {
  const runtime = await getProductionRuntime(ctx)
  if (!runtime.ok) throw new Error('context-host')
  const { context, lsp, gate } = runtime.value.composition
  const budget = () => ({ signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 })
  const prepare = () => context.prepareStep({ origin, budget: budget() })
  const filePath = join(extra, 'AGENTS.md')
  const route = () => lsp.route({ origin, filePath, budget: budget() })
  const probe = await gate.probe(origin)
  if (probe.ok || probe.error.code !== 'admission-required') throw new Error('context-probe')
  if (!enabled) {
    for (const result of [await prepare(), await route(), await context.reviewSnapshot({ origin, budget: budget() })]) {
      if (result.ok || result.error.code !== 'capability-condition-unavailable') throw new Error('context-missing')
    }
    return
  }
  const { readDisplay } = await import('../../src/production/managed-display.ts')
  const display = await readDisplay(runtime.value.managedHost, context, origin, budget())
  if (!display.ok || !display.value.scope.writableRoots.includes(extra)) throw new Error('context-content')
  const { directoryVeto } = await import('../../src/production/managed-directory-veto.ts')
  const cancelPin = new AbortController()
  const pin = directoryVeto({ ...budget(), signal: cancelPin.signal })
  if (!await pin.hold([extra]) || !pin.current()) throw new Error('context-content')
  cancelPin.abort()
  if (pin.current()) throw new Error('context-cancel')
  pin.release()
  try {
    if (!display.value.current()) throw new Error('context-content')
    const restore = challengePinnedRoot(extra, '-pinned')
    if (!restore) {
      if (!display.value.current()) throw new Error('context-pin-stale')
      display.value.release?.()
      process.stderr.write('context-display invalidation=release\n')
    }
    try {
      if (display.value.current()) throw new Error('context-stale-object')
    } finally { restore?.() }
  } finally { display.value.release?.() }
  if ((await readDisplay(runtime.value.managedHost, context, { ...origin }, budget())).ok ||
    (await readDisplay(runtime.value.managedHost, context, origin, { ...budget(), signal: AbortSignal.abort() })).ok) {
    throw new Error('context-copy')
  }
  const copied = await context.prepareStep({ origin: { ...origin }, budget: budget() })
  if (copied.ok || copied.error.code !== 'session-stale') throw new Error('context-copy')
  const aborted = await context.prepareStep({ origin, budget: { ...budget(), signal: AbortSignal.abort() } })
  if (aborted.ok || aborted.error.code !== 'cancelled') throw new Error('context-cancel')
  const disabled = await context.reviewSnapshot({ origin, budget: budget() })
  if (disabled.ok) throw new Error('context-review')
  writeFileSync(filePath, 'fresh instructions', { flag: 'wx' })
  let after: (() => Promise<void>) | undefined
  if (configured || catalog) {
    try {
      after = await (await import('./inherited-request.ts')).firstRequest(ctx, session.header.cwd!, extra, catalog)
      requestCompleted?.()
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('context-')) throw error
      throw new Error('context-loop')
    }
  }
  if (configured && typeof ctx.sessions.enter === 'function') {
    const { prepareTestSession } = await import('./session.ts')
    const same = prepareTestSession(ctx.sessions, 'reentered-context' as never, { meta: { cwd: session.header.cwd } })
    const nested = join(extra, 'previous-epoch')
    mkdirSync(nested)
    writeFileSync(join(nested, 'AGENTS.md'), 'stale nested sentinel')
    const handle = { id: same.id, session: same, ctx } as Agent
    for (const first of [true, false]) {
      const detach = ctx.sessions.enter(same)
      ctx.sessions.announce(same)
      const leave = ctx.agents.enter(handle)
      const emit = ctx.emit.bind(ctx) as unknown as (event: string, target: object, payload: unknown) => void
      try {
        if (!first) emit('session/event', same, { seq: 0, time: 0, type: 'tool/result',
          data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'same' }, isError: false, content: [] } } })
        const result = await agentEvents(ctx, handle).waterfall('agent/pre-step',
          { turn: 1, step: 1, messages: [], signal: budget().signal }, async () => ({ kind: 'enter' as const, messages: [] }))
        const text = JSON.stringify(result)
        if (!text.includes('fresh instructions') || text.includes('stale nested sentinel')) throw new Error('context-epoch')
        if (first) emit('session/event', same, { seq: 0, time: 0, type: 'tool/call',
          data: { turn: 1, step: 1, callId: 'same', name: 'read', arguments: JSON.stringify({ file_path: join(nested, 'file.ts') }) } })
      } finally { leave(); detach() }
    }
  }
  const agent = { id: session.id, session, ctx } as Agent
  const leave = ctx.agents.enter(agent)
  const step = async (signal = budget().signal) => {
    const decision = await agentEvents(ctx, agent).waterfall('agent/pre-step',
      { turn: 1, step: 1, messages: [], signal }, async () => ({ kind: 'enter' as const, messages: [] }))
    if (decision.kind !== 'enter') throw new Error('context-content')
    for (const message of decision.messages) {
      session.append('user/message', message, { surfaceOp: 'append' })
    }
    return decision.messages.map(message => {
      if (message.role !== 'user' || !('form' in message.source) || message.source.form !== 'instructions') {
        throw new Error('context-content')
      }
      return message.content.map(block => block.type === 'text' ? block.text : '').join('')
    }).join('\n')
  }
  const first = await step()
  if (!first.includes('fresh instructions') || !first.includes(filePath)) throw new Error('context-content')
  const displaced = await context.prepareStep({ origin: { ...origin }, session: {}, budget: budget() })
  if (displaced.ok || displaced.error.code !== 'session-stale') throw new Error('context-copy')
  const repeat = await prepare()
  if (!repeat.ok || repeat.value.messages.length) throw new Error('context-duplicate')
  const nested = join(extra, 'context-subdir')
  mkdirSync(nested)
  writeFileSync(join(nested, 'AGENTS.md'), 'nested instructions')
  const emit = ctx.emit.bind(ctx) as unknown as (event: string, target: object, payload: unknown) => void
  for (const failed of [true, false]) {
    const callId = failed ? 'failed-read' : 'successful-read'
    emit('session/event', session, { seq: 0, time: 0, type: 'tool/call',
      data: { turn: 1, step: 1, callId, name: 'read', arguments: JSON.stringify({ file_path: join(nested, 'example.ts') }) } })
    emit('session/event', session, { seq: 0, time: 0, type: 'tool/result',
      data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId }, isError: failed, content: [] } } })
    if ((await step()).includes('nested instructions') === failed) throw new Error('context-touch')
  }
  const home = configured ?? join(extra, 'context-home')
  if (!configured) mkdirSync(home)
  writeFileSync(join(home, 'AGENTS.md'), 'global instruction sentinel')
  emit('session/event', session, { seq: 0, time: 0, type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'home', name: 'read', arguments: JSON.stringify({ file_path: join(home, 'example.ts') }) } })
  emit('session/event', session, { seq: 0, time: 0, type: 'tool/result',
    data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'home' }, isError: false, content: [] } } })
  if ((await step()).includes('global instruction sentinel') === !!configured) throw new Error('context-home')
  const routed = await route()
  if (!routed.ok || routed.value.kind !== 'additional' || routed.value.workspaceRoot !== extra) throw new Error('context-route')
  if (!catalog) await (await import('./inherited-lsp.ts')).checkInstalledLsp(ctx, lsp, origin, session.header.cwd!, filePath)
  rmSync(filePath)
  // Cancel after the feature returned, before the listener can publish.
  const cancel = new AbortController()
  const original = context.prepareStep
  let planned = false
  const writable = context as { prepareStep: typeof original }
  writable.prepareStep = async input => {
    const result = await original(input)
    planned = result.ok && result.value.withdrawals.length === 1
    cancel.abort()
    return result
  }
  try {
    if (await step(cancel.signal) || !planned) throw new Error('context-abort')
  } finally { writable.prepareStep = original }
  const withdrawn = await step()
  if (!withdrawn.includes('no longer present') || !withdrawn.includes(filePath) || await step()) throw new Error('context-withdraw')
  writeFileSync(filePath, 'new instructions', { flag: 'wx' })
  const again = await prepare()
  if (!again.ok || !again.value.messages.some(row => row.content.includes('new instructions'))) throw new Error('context-reapply')
  return async () => {
    await after?.()
    const revoked = await step()
    leave()
    if (!revoked.includes('no longer an additional root') || revoked.includes('new instructions')) {
      throw new Error('context-revoke')
    }
    const gone = await route()
    if (gone.ok || gone.error.code !== 'lsp-workspace-unproven' || lsp.bindings({ origin }).some(row => row.workspaceRoot === extra)) throw new Error('context-old-route')
    const last = await prepare()
    if (!last.ok || last.value.messages.length) throw new Error('context-last')
  }
}
