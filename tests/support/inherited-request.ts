import { challengePinnedRoot } from './inherited-replacement.ts'
import type { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import { wrapMethod } from '../../src/method-wrapper.ts'
import { join } from 'node:path'
import { writeSync, writeFileSync, rmSync } from 'node:fs'

// The first request has one runtime snapshot. Its source.sections can still
// carry the right path when the model-visible body has been changed.
export function matchesRuntimeTopology(messages: GenerateOptions['messages'], content: UserMessage['content'], root: string) {
  const runtime = messages.filter(message => message.role === 'user' && message.source?.kind === 'runtime-context')
  return runtime.length === 1 && JSON.stringify(runtime[0]!.content) === JSON.stringify(content) &&
    content.some(block => block.type === 'text' && block.text.includes('Current DSH workspace roots:') &&
      block.text.includes(JSON.stringify(root)))
}

/** Use DSH to append the messages and request records. Only the model is local. */
export async function firstRequest(ctx: Context, primary: string, extra: string, catalog: boolean) {
  if (AgentLoop.inject.includes('sessionData')) {
    const kit = await import('@deepseek-ai/dsh-agent-loop-testkit')
    await ctx.plugin(kit.MemorySessionDataService)
  }
  if (!ctx.get('llm')) await ctx.plugin(Llm)
  const requests: GenerateOptions[] = []
  class Recorder extends LlmAdapter {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(request)
      yield { type: 'text-delta', index: 0, text: 'Done' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['context-test'], new Recorder())
  await ctx.plugin(AgentLoop, { agents: [] })
  const tool = catalog ? await ctx.plugin(await import('@deepseek-ai/dsh-tool-skill')) : undefined
  const live = await ctx.agentLoop.create(SessionId('context-request'), { provider: 'context-test', model: 'local' }, { cwd: primary })
  // Topology embeds a JSON array in plain text. Serializing an event or
  // request escapes that text a second time, including Windows separators.
  const rootToken = JSON.stringify(extra)
  const recordedToken = JSON.stringify(rootToken).slice(1, -1)
  const second = join(extra, 'CLAUDE.md')
  writeFileSync(second, 'second instruction marker', { flag: 'wx' })
  try {
    if (!catalog) {
      const probe = await ctx.agentLoop.create(SessionId('context-replaced'), { provider: 'context-test', model: 'local' }, { cwd: primary })
      let invalidated = false
      let restore: (() => void) | undefined
      const detach = ctx.on('session/event', (session, event) => {
        if (session !== probe.session) return
        if (event.type === 'step/start' && !invalidated) {
          restore = challengePinnedRoot(extra, '-original')
          if (restore) invalidated = true
          // Session.append cannot re-enter the step/start event dispatch.
          else queueMicrotask(() => {
            setSandboxMode(probe.session, 'read-only')
            invalidated = true
            writeSync(2, 'context-delivery invalidation=read-only\n')
          })
        } else if (event.type === 'request/header' || event.type === 'step/end') {
          restore?.()
          restore = undefined
        }
      }, { global: true })
      try {
        probe.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'check replacement' }] }))
        await probe.whenIdle()
      } finally { detach(); restore?.() }
      const log = typeof probe.session.readEvents === 'function' ? await probe.session.readEvents() : probe.session.snapshotEvents()
      const staleLog = log.some(row => row.type === 'user/message' && /writable additional roots|candidate additional roots|fresh instructions/u.test(JSON.stringify(row.data)))
      const staleRequest = requests.some(row => /writable additional roots|candidate additional roots|fresh instructions/u.test(JSON.stringify(row.messages)))
      writeSync(2, 'late-check ' + JSON.stringify({ invalidated, staleLog, staleRequest }) + '\n')
      if (!invalidated || staleLog || staleRequest) throw new Error('context-log')
      requests.splice(0)
    }
    if (!catalog) for (const suppressed of [false, true]) {
      const probe = await ctx.agentLoop.create(SessionId('context-unshown-' + suppressed), { provider: 'context-test', model: 'local' }, { cwd: primary })
      setSandboxMode(probe.session, 'read-only')
      let restore: (() => void) | undefined
      const resume = suppressed ? ctx.systemPrompt.suppressRuntimeContext() : undefined
      let invalidated = false
      let prepared = false
      let topology = false
      const detach = ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (payload.agent === probe) {
          const text = JSON.stringify(decision)
          prepared = text.includes('fresh instructions')
          topology = text.includes('Current DSH workspace roots:')
        }
        return decision
      }, { prepend: true })
      const unwrap = wrapMethod(ctx.llm, 'prepareCall', original => async function(this: typeof ctx.llm, ...args) {
        const result = await original.apply(this, args)
        if (!invalidated && prepared) {
          restore = challengePinnedRoot(extra, '-hidden')
          if (!restore) {
            setSandboxMode(probe.session, 'workspace-write')
            writeSync(2, 'context-delivery invalidation=workspace-write\n')
          }
          invalidated = true
        }
        return result
      })
      try {
        probe.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'check hidden replacement' }] }))
        await probe.whenIdle()
      } finally {
        unwrap()
        detach()
        resume?.()
        restore?.()
        if (process.platform === 'win32') setSandboxMode(probe.session, 'read-only')
      }
      const events = () => typeof probe.session.readEvents === 'function' ? probe.session.readEvents() : probe.session.snapshotEvents()
      const staleLog = (await events()).some(row => row.type === 'user/message' && JSON.stringify(row.data).includes('fresh instructions'))
      const staleRequest = requests.some(row => JSON.stringify(row.messages).includes('fresh instructions'))
      writeSync(2, 'hidden-check ' + JSON.stringify({ suppressed, invalidated, prepared, topology, staleLog, staleRequest }) + '\n')
      if (!invalidated || !prepared || topology || staleLog || staleRequest || requests.length) throw new Error('context-log')
      probe.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'retry restored' }] }))
      await probe.whenIdle()
      const messages = (await events()).filter(row => row.type === 'user/message').map(row => JSON.stringify(row.data))
      const count = (text: string) => messages.filter(value => value.includes(text)).length
      if (count('check hidden replacement') !== 1 || count('fresh instructions') !== 1 || count('Current DSH workspace roots:') ||
        !requests.some(row => JSON.stringify(row.messages).includes('fresh instructions'))) throw new Error('context-reapply')
      writeSync(2, 'hidden-recovery original=1 instructions=1 topology=0\n')
      requests.splice(0)
    }
    live.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] }))
    await live.whenIdle()
    if (requests.length !== 1 || requests[0]?.sessionId !== live.id) throw new Error('context-request')
    const events = typeof live.session.readEvents === 'function'
      ? await live.session.readEvents() : live.session.snapshotEvents()
    const header = events.findIndex(row => row.type === 'request/header')
    const assistant = events.findIndex(row => row.type === 'assistant/message')
    const rows = events.slice(0, header).flatMap(row => row.type === 'user/message' &&
      row.data.role === 'user' && 'form' in row.data.source && row.data.source.form === 'instructions' ? [row.data] : [])
    const sent = JSON.stringify(requests[0].messages)
    if (header < 0 || assistant <= header || rows.length !== 2 || !JSON.stringify(rows[0]).includes('fresh instructions') ||
      !JSON.stringify(rows[1]).includes('second instruction marker') || !rows.every(row => sent.includes(JSON.stringify(row.content))) ||
      sent.indexOf('fresh instructions') >= sent.indexOf('second instruction marker')) throw new Error('context-log')
    if (catalog && (!sent.includes('/alpha:sample') || !sent.includes('test skill') || !sent.includes('primary-skill') ||
      sent.includes('skill-body-marker') || sent.includes('only for review'))) throw new Error('context-log')
    const topology = events.slice(0, header).find(row => row.type === 'user/message' &&
      row.data.source.kind === 'runtime-context' && JSON.stringify(row.data.content).includes('Current DSH workspace roots:'))
    if (topology?.type !== 'user/message' || !matchesRuntimeTopology(requests[0].messages, topology.data.content, extra)) {
      throw new Error('context-log')
    }
    const body = JSON.stringify(topology.data.content)
    if (!body.includes('are candidate additional roots for the file write tool') ||
      !body.includes('does not establish write access for Bash, PTY, PTC or other tools') ||
      (!catalog && (!body.includes('bash') || !body.includes('cannot write additional roots')))) throw new Error('context-log')
    writeSync(2, 'context-loop ' + JSON.stringify({ ordered: true, catalog, replayed: rows.length,
      topology: body.includes('Current DSH workspace roots:') }) + '\n')
    const run = async () => {
      live.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }))
      await live.whenIdle()
    }
    for (const after of [false, true]) {
      if (after) writeFileSync(second, 'restored marker')
      else rmSync(second)
      let cancelled = false
      const marker = after ? 'restored marker' : 'no longer present'
      const dispose = ctx.on('session/event', (session, event) => {
        if (session !== live.session || cancelled || (after ? event.type !== 'user/message' ||
          !JSON.stringify(event.data).includes(marker) : event.type !== 'step/start')) return
        cancelled = true
        live.cancel({ kind: 'user' })
      }, { global: true })
      try { await run() } finally { dispose() }
      const count = async () => (typeof live.session.readEvents === 'function'
        ? await live.session.readEvents() : live.session.snapshotEvents()).filter(row => row.type === 'user/message' &&
          JSON.stringify(row.data).includes(marker)).length
      if (!cancelled || await count() !== Number(after)) throw new Error('context-cancel')
      await run()
      if (await count() !== 1) throw new Error('context-withdraw')
      await run()
      if (await count() !== 1) throw new Error('context-duplicate')
    }
    writeSync(2, 'context-loop before-append=retry after-append=once\n')
    // Assemble both sessions before either synchronous send. Only the
    // matching, admitted and uncancelled attempt may refresh its own slot.
    const other = await ctx.agentLoop.create(SessionId('context-peer'), { provider: 'context-test', model: 'local' }, { cwd: primary })
    const handoff = async (agent: typeof live) => {
      const controller = new AbortController()
      const request = { agent, session: agent.session, scope: agent, signal: controller.signal }
      const proposed = await ctx.systemPrompt.assemble(request)
      if (!proposed.contexts.some(row => row.name === 'multi-root:scope' && row.text.includes(rootToken))) throw new Error('context-content')
      const decision = await agentEvents(ctx, agent).waterfall('agent/pre-step',
        { turn: 8, step: 1, messages: [], signal: controller.signal }, async () => ({ kind: 'enter' as const, messages: [] }))
      if (decision.kind !== 'enter') throw new Error('context-content')
      return { controller, refresh: () => ctx.systemPrompt.refreshContext(proposed, request).contexts
        .some(row => row.name === 'multi-root:scope' && row.text.includes(rootToken)) }
    }
    const [current, cancelled] = await Promise.all([handoff(live), handoff(other)])
    cancelled.controller.abort()
    if (cancelled.refresh() || !current.refresh() || current.refresh()) throw new Error('context-cancel')
    const replacement = await handoff(other)
    if (cancelled.refresh() || !replacement.refresh()) throw new Error('context-reapply')
    const previous = await handoff(other)
    const latest = await handoff(other)
    if (previous.refresh() || !latest.refresh()) throw new Error('context-reapply')
    const stale = await handoff(live)
    writeSync(2, 'context-loop parallel=true cancelled=true reopened=true\n')
    return async () => {
      if (stale.refresh()) throw new Error('context-revoke')
      const next = await ctx.systemPrompt.assemble({ agent: live, session: live.session, scope: live, signal: AbortSignal.timeout(20_000) })
      if (next.contexts.find(row => row.name === 'multi-root:scope')?.text !== '') throw new Error('context-revoke')
      await run()
      const log = typeof live.session.readEvents === 'function' ? await live.session.readEvents() : live.session.snapshotEvents()
      const latest = log.filter(row => row.type === 'user/message' && row.data.source.kind === 'runtime-context').at(-1)
      if (!latest) throw new Error('context-revoke')
      // Reject both a rendered topology entry and any raw path left in metadata.
      const recorded = JSON.stringify(latest)
      if (recorded.includes(recordedToken) || recorded.includes(rootToken.slice(1, -1)) || !log.some(row => row.type === 'user/message' &&
        JSON.stringify(row.data).includes('no longer an additional root'))) throw new Error('context-revoke')
      writeSync(2, 'context-loop revoked=true\n')
    }
  } finally { rmSync(second, { force: true }); await tool?.dispose() }
}

export async function revokeAtDelivery(ctx: Context, primary: string, extra: string, command: (input: string) => Promise<boolean>,
  phases = ['outer', 'adapter', 'returned']) {
  const results: boolean[] = []
  for (const [index, phase] of phases.entries()) {
    if (index && !await command('add "' + extra + '" --read-only')) throw new Error('joint-readd')
    const provider = 'late-' + phase
    const requests: GenerateOptions[] = []
    let prepared = false
    let removed = false
    const remove = async () => {
      removed = await command('remove 1')
      if (!removed) throw new Error('joint-cleanup')
    }
    class LateRecorder extends LlmAdapter {
      override async prepareCall(...args: Parameters<LlmAdapter['prepareCall']>) {
        if (prepared && !removed && phase === 'adapter') await remove()
        return await super.prepareCall(...args)
      }
      async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
        requests.push(request)
        yield { type: 'text-delta', index: 0, text: 'Done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter([provider], new LateRecorder())
    const agent = await ctx.agentLoop.create(SessionId(provider), { provider, model: 'local' }, { cwd: primary })
    const run = async (text: string) => {
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      await agent.whenIdle()
    }
    const marker = 'do not publish ' + phase
    const file = join(extra, 'AGENTS.md')
    writeFileSync(file, 'baseline ' + phase)
    await run('initial')
    const baseline = requests.length === 1 && JSON.stringify(requests[0]?.messages).includes('baseline ' + phase)
    writeFileSync(file, marker)
    const stop = ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (payload.agent === agent && JSON.stringify(decision).includes(marker)) {
        prepared = true
        if (phase === 'outer') await remove()
      }
      return decision
    }, { prepend: true })
    const restore = phase === 'returned' ? wrapMethod(ctx.llm, 'prepareCall', original =>
      async function(this: typeof ctx.llm, ...args) {
        const result = await original.apply(this, args)
        if (prepared && !removed) await remove()
        return result
      }) : undefined
    try { await run('keep original ' + phase) } finally { restore?.(); stop() }
    const blocked = requests.length === 1
    await run('resume')
    const events = typeof agent.session.readEvents === 'function' ? await agent.session.readEvents() : agent.session.snapshotEvents()
    const messages = events.filter(row => row.type === 'user/message').map(row => JSON.stringify(row.data))
    const leaked = messages.some(text => text.includes(marker)) || requests.some(row => JSON.stringify(row.messages).includes(marker))
    const withdrawn = messages.filter(text => text.includes('no longer an additional root')).length
    const originals = messages.filter(text => text.includes('keep original ' + phase)).length
    writeSync(2, 'late-check ' + JSON.stringify({ phase, baseline, prepared, removed, blocked, leaked, withdrawn, originals }) + '\n')
    results.push(baseline && prepared && removed && blocked && !leaked && withdrawn === 1 && originals === 1)
  }
  if (!results.every(Boolean)) throw new Error('joint-delivery')
}
