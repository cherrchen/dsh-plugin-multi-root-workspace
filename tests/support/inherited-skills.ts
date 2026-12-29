import type { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import NativeSkills from '@deepseek-ai/dsh-skill'
import type { supervisedFiles } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PANEL_CHANNEL } from '../../src/contract.ts'

type Skills = NonNullable<ReturnType<typeof supervisedFiles>>['skills']
type Panel = (endpoint: string, payload: object, signal: AbortSignal) => Promise<unknown>
type Reply = {
  ok: boolean; value?: { content?: string; skills?: { name: string; modelInvocable: boolean }[] }
}

export async function mountSkills(ctx: Context, enhanced: boolean) {
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(NativeSkills)
  const panels = new Map<string, Panel>()
  if (enhanced) {
    ctx.provide('webServer', {} as never)
    ctx.provide('connection', { rpc: { handle(key: string, handler: Panel) {
      panels.set(key, handler)
      return () => panels.delete(key)
    } } } as never)
  }
  return async (session: Agent['session'], skills: Skills, origin: Parameters<Skills['listCatalog']>[0],
    budget: () => Parameters<Skills['listCatalog']>[1], second: string, panel = panels.get(PANEL_CHANNEL)) => {
    const alias = enhanced ? 'extra-root' : 'docs-root'
    const name = alias + ':review'
    const other = alias + ':second'
    const body = enhanced ? 'enhanced body' : 'body v2'
    const agent = { id: session.id, session, ctx } as Agent
    const leave = ctx.agents.enter(agent)
    const step = async (text: string) => {
      const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })]
      return JSON.stringify(await agentEvents(ctx, agent).waterfall('agent/pre-step',
        { turn: 1, step: 1, messages, signal: budget().signal }, async () => ({ kind: 'enter' as const, messages })))
    }
    try {
      const secondText = '---\nname: second\ndescription: second\ndisable-model-invocation: true\n---\nsecond body\n'
      writeFileSync(second, secondText)
      const ordinary = budget()
      const catalog = await skills.listCatalog(origin, ordinary)
      const first = await skills.getInvocation(origin, ordinary, name)
      if (!catalog.ok || !first.ok || first.value.content !== body + '\n') throw new Error('ordinary list/get')
      Object.freeze(ordinary)
      if ((await skills.listCatalog(origin, ordinary)).ok || (await skills.getInvocation(origin, ordinary, name)).ok) {
        throw new Error('ordinary budget upgraded')
      }
      const restricted = catalog.value.skills.find(row => row.name === other)
      const snapshot = await ctx.skills.snapshot({ scope: agent })
      if (!restricted || restricted.modelInvocable || !snapshot.skills.some(row => row.name === first.value.internalId) ||
        (await ctx.skills.get(first.value.internalId, { scope: agent }))?.content !== first.value.content ||
        await ctx.skills.get(restricted.internalId, { scope: agent })) throw new Error('model policy')
      const sessionId = session.id
      const list = await panel?.('skillsList', { sessionId }, budget().signal) as Reply | undefined
      const preview = await panel?.('skillsPreview', { sessionId, name }, budget().signal) as Reply | undefined
      if (!list?.ok || !list.value?.skills?.some(row => row.name === other && !row.modelInvocable) ||
        !preview?.ok || preview.value?.content !== body + '\n') throw new Error('panel policy')
      for (const late of [false, true]) {
        const request = Object.freeze(budget())
        const listed = await skills.listCatalog(origin, request)
        const a = await skills.getInvocation(origin, request, name)
        const b = await skills.getInvocation(origin, request, other)
        if (!listed.ok || !a.ok || !b.ok) throw new Error('batch preparation')
        if (!late) rmSync(second)
        const review = join(dirname(second), 'review', 'SKILL.md')
        const original = readFileSync(review)
        let entered = false
        let published = false
        const result = await skills.consumeBatch(origin, request, Object.freeze([a.value, b.value]), claim => {
          entered = true
          if (late) {
            rmSync(review)
            writeFileSync(review, original)
          }
          published = claim()
          return published
        })
        if (entered !== late || result.ok || published) throw new Error('lost file delivered')
        if (!late) writeFileSync(second, secondText)
      }
      const result = await step('/' + name + ' /' + other + ' /' + name)
      if (result.match(/body v2|enhanced body|second body/g)?.join('|') !== body + '|second body') throw new Error('ordered bodies')
      rmSync(second)
      const notice = await step('')
      if (notice.split('previous instructions: ' + other).length !== 2 || (await step('')).includes('no longer available')) {
        throw new Error('withdrawal count')
      }
    } finally {
      leave()
      rmSync(second, { force: true })
    }
  }
}
