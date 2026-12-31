import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ok, fail, type Id } from '@dsh-plugin-multi-root-workspace/application/ports'
import { internalSkillId, SKILLS_PROVIDER, type SkillInvocation } from '@dsh-plugin-multi-root-workspace/features/context'
import * as renderer from '../src/compat/skill-content.ts'
import * as installed from '../src/production/installed-authority.ts'
import * as gate from '../src/production/root-gate.ts'
import { installManagedSkillsProvider, type ManagedSkillsPort } from '../src/production/managed-skills-provider.ts'
import { createManagedSkillsPanel } from '../src/production/managed-skills-panel.ts'
import { apply } from '../src/command.ts'
import { PANEL_CHANNEL } from '../src/contract.ts'
import { installSkillsClient, type namespaceSource } from '../src/client/skills.tsx'
import { SessionStore } from './support/session.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'
import { skillsStack, project, writeSkill } from './support/skills-stack.ts'

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
describe.each(['native', 'enhanced'])('managed Skills on DSH (%s launch fixture)', mode => {
  let fixture: ReturnType<typeof createFixtureWorkspace>
  let stack: Awaited<ReturnType<typeof skillsStack>>
  let agent: ReturnType<typeof stack.agent>
  let release: () => Promise<void>
  let rows: SkillInvocation[]
  let port: ManagedSkillsPort
  let ready: boolean
  let enabled: boolean
  beforeEach(async () => {
    fixture = createFixtureWorkspace('managed-skills')
    stack = await skillsStack(fixture.base)
    await stack.owner.dispose()
    const cwd = project(fixture.base, 'primary')
    agent = stack.agent(cwd)
    ready = enabled = true
    const host = { captureConnection: () => () => true, get businessReady() { return ready } }
    vi.spyOn(installed, 'installedAuthority').mockReturnValue({ host, launch: { mode, supervisedEntry: true } } as never)
    vi.spyOn(gate, 'rootOriginOf').mockReturnValue(ok({ session: agent.id, epoch: gate.rootSessionEpoch(agent.session), hostRun: 'host' }) as never)
    vi.spyOn(gate, 'resolveRootLiveSession').mockReturnValue(ok({ session: agent.session, sessionCwd: cwd }) as never)
    vi.spyOn(gate, 'recheckLiveSession').mockReturnValue(ok({}) as never)
    rows = ['left', 'right'].map(aliasId => {
      const rootPath = project(fixture.base, aliasId)
      const internalId = internalSkillId(cwd, aliasId, 'review')
      return { name: aliasId + ':review', aliasId, skillName: 'review', internalId, internalSkillId: internalId,
        rootPath, skillPath: join(rootPath, '.dsh/skills/review/SKILL.md'), rootId: aliasId, rootIncarnation: aliasId,
        provider: SKILLS_PROVIDER, description: aliasId + ' description', content: aliasId + ' BODY', digest: aliasId,
        modelInvocable: true, userInvocable: true, invocation: '/' + aliasId + ':review', scopeIncarnation: 'scope', kind: 'skill' } as SkillInvocation
    })
    vi.spyOn(gate, 'readInstalledRoots').mockImplementation(async () => ok({ rows: rows.map(row => ({ path: row.rootPath })) }) as never)
    port = {
      listCatalog: vi.fn(async origin => ok({ provider: SKILLS_PROVIDER, enabled, globalEnabled: enabled, sessionId: origin.session,
        scopeIncarnation: 'scope' as Id, diagnostics: [], skills: enabled ? rows.map(row => ({ ...row, projectedName: row.name })) : [] })),
      getInvocation: vi.fn(async (_origin, _budget, name) => ok(rows.find(row => row.name === name)!)),
      consumeBatch: vi.fn(async (_origin, _budget, receipts, publish) => {
        if (!enabled || !receipts.every(row => rows.includes(row))) return fail('session-stale', 'changed')
        publish(() => true)
        return ok(undefined)
      }),
    }
    release = await installManagedSkillsProvider(stack.ctx, port)
  })
  afterEach(async () => { await release?.(); vi.restoreAllMocks(); await stack.dispose(); fixture.dispose() })

  it('delivers client picks and one withdrawal through AgentLoop to the model adapter', async () => {
    const { ctx } = stack
    await ctx.plugin(SessionStore)
    if (AgentLoop.inject.includes('sessionData')) {
      const kit = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await ctx.plugin(kit.MemorySessionDataService)
    }
    await ctx.plugin(Llm)
    const requests: GenerateOptions[] = []
    class Recorder extends LlmAdapter {
      async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
        requests.push(request)
        yield { type: 'text-delta', index: 0, text: 'Done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['skills-test'], new Recorder())
    await ctx.plugin(AgentLoop, { agents: [] })
    const cwd = agent.session.header.cwd
    if (!cwd) throw new Error('missing Skills fixture origin')
    const live = await ctx.agentLoop.create(SessionId('skills-delivery'), { provider: 'skills-test', model: 'local' }, { cwd })
    const session = { sessionId: live.id }
    vi.mocked(gate.rootOriginOf).mockReturnValue(ok({ session: live.id, epoch: gate.rootSessionEpoch(live.session), hostRun: 'host' }) as never)
    vi.mocked(gate.resolveRootLiveSession).mockReturnValue(ok({ session: live.session, sessionCwd: cwd }) as never)

    // Real registered endpoints and client source, with in-process RPC and a fixture trigger registry.
    const startup = installed.installedAuthority(ctx)!
    startup.management = { skills: createManagedSkillsPanel(ctx, port) } as never
    type Handler = (endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>
    const routes = new Map<string, Handler>()
    ctx.provide('commands', { register: () => () => {} } as never)
    ctx.provide('webServer', {} as never)
    ctx.provide('connection', { rpc: {
      handle: (key: string, handler: Handler) => { routes.set(key, handler); return () => routes.delete(key) },
      call: (key: string, ...args: Parameters<Handler>) => routes.get(key)!(...args),
    } } as never)
    await ctx.plugin({ name: 'skills-panel', apply })
    expect([...routes.keys()]).toEqual([PANEL_CHANNEL])
    type Source = ReturnType<typeof namespaceSource>
    const registered = Promise.withResolvers<Source>()
    ctx.provide('inputTriggers' as never, { registerSource(value: Source) { registered.resolve(value); return () => {} } } as never)
    installSkillsClient(ctx, key => key, () => () => {})
    const source = await registered.promise
    rows[1] = { ...rows[1]!, modelInvocable: false }
    const candidates = await source.candidates(session, { query: 'review', signal: new AbortController().signal })
    expect(candidates.map(row => row.name)).toEqual(['left:review', 'right:review'])
    expect(JSON.stringify(candidates)).not.toContain('BODY')
    const pick = (index: number) => source.onPick({ candidate: candidates[index]! }).text
    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })
    async function turn(text: string) {
      const count = requests.length
      live.followup(user(text))
      await live.whenIdle()
      expect(errors).toEqual([])
      expect(requests).toHaveLength(count + 1)
      const request = requests[count]!
      expect(request.sessionId).toBe(live.id)
      return JSON.stringify(request.messages)
    }
    const first = await turn('list')
    expect(first).toContain('left description')
    expect(first).not.toMatch(/right description|BODY/)
    const input = pick(1) + pick(0) + pick(1)
    const sent = await turn(input)
    expect(sent).toContain(input)
    expect(sent.match(/(left|right) BODY/g)).toEqual(['right BODY', 'left BODY'])
    expect(port.consumeBatch).toHaveBeenCalledOnce()
    enabled = false
    const revoked = await turn(input)
    expect(revoked).toMatch(/previous instructions: left:review, right:review/)
    const history = await turn('continue')
    expect(history.match(/no longer available/g)).toHaveLength(1)
    expect(history.match(/(left|right) BODY/g)).toEqual(['right BODY', 'left BODY'])
    expect(port.consumeBatch).toHaveBeenCalledOnce()
  })

  it('tracks same-name direct model reads across two grants until each is withdrawn', async () => {
    const first = rows[0]!
    expect((await stack.ctx.skills.get(first.internalId, { scope: agent }))?.content).toBe(first.content)
    rows[0] = { ...first, content: 'replacement', rootIncarnation: 'next-grant' as Id }
    expect((await stack.ctx.skills.get(first.internalId, { scope: agent }))?.content).toBe('replacement')
    expect(JSON.stringify(await stack.preStep(agent))).toContain('previous instructions: left:review')
    enabled = false
    expect(JSON.stringify(await stack.preStep(agent))).toContain('previous instructions: left:review')
    expect(JSON.stringify(await stack.preStep(agent))).not.toContain('no longer available')
  })

  it('hands the decision to the waterfall before batch completion', async () => {
    rows = rows.map(row => ({ ...row, modelInvocable: false }))
    let finish!: () => void
    const hold = new Promise<void>(resolve => { finish = resolve })
    let admitted!: () => void
    const started = new Promise<void>(resolve => { admitted = resolve })
    vi.mocked(port.consumeBatch).mockImplementationOnce(async (_origin, _budget, _receipts, publish) => {
      publish(() => true)
      ready = false
      admitted()
      await hold
      return ok(undefined)
    })
    const step = stack.preStep(agent, [user('/left:review')])
    await started
    const observed = await Promise.race([step, new Promise(resolve => setImmediate(() => resolve('pending')))])
    const withdrawal = await stack.preStep(agent)
    finish()
    const completed = await step
    expect.soft(JSON.stringify(observed)).toContain('left BODY')
    expect.soft(JSON.stringify(withdrawal)).toContain('no longer available')
    expect(JSON.stringify(completed)).toContain('left BODY')
  })

  it.each(['legacy', 'expired', 'async', 'missing', 'throw'] as const)('rejects %s delivery and permits retry', async action => {
    rows = rows.map(row => ({ ...row, modelInvocable: false }))
    const outcomes: boolean[] = []
    vi.mocked(port.consumeBatch).mockImplementationOnce((_ref, _budget, _receipts, publish) => {
      if (action === 'throw') throw new Error('before handoff')
      if (action === 'legacy') outcomes.push(Reflect.apply(publish, undefined, []))
      if (action === 'async') outcomes.push(publish((async () => true) as never))
      const settled = Promise.resolve(ok(undefined))
      if (action === 'expired') {
        // This job can precede the await continuation. Only the port knows
        // that its synchronous final-review frame is already closed.
        let frame = true
        queueMicrotask(() => outcomes.push(publish(() => frame)))
        frame = false
      }
      return settled
    })
    expect(JSON.stringify(await stack.preStep(agent, [user('/left:review')]))).not.toContain('BODY')
    expect(outcomes).toEqual(['missing', 'throw'].includes(action) ? [] : [false])
    enabled = false
    expect(JSON.stringify(await stack.preStep(agent))).not.toContain('no longer available')
    enabled = true
    expect(JSON.stringify(await stack.preStep(agent, [user('/left:review')]))).toContain('left BODY')
  })

  it('refuses nested and repeated publication and records a post-handoff failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const attempts: boolean[] = []
    const extra = vi.fn(() => true)
    vi.mocked(port.consumeBatch).mockImplementationOnce(async (_ref, _budget, _receipts, publish) => {
      attempts.push(publish(() => {
        attempts.push(publish(extra))
        return true
      }))
      attempts.push(publish(extra))
      throw new Error('cleanup failed')
    })
    const result = await stack.preStep(agent, [user('/left:review')])
    expect(JSON.stringify(result).match(/left BODY/g)).toHaveLength(1)
    expect(attempts).toEqual([false, true, false])
    expect(extra).not.toHaveBeenCalled()
    await new Promise(resolve => setImmediate(resolve))
    expect(warn).toHaveBeenCalledWith('multi-root skills: batch threw after handoff')
  })

  it.each(['abort', 'stale'] as const)('does not commit a withdrawal or a body on pre-handoff %s', async action => {
    rows = rows.map(row => ({ ...row, modelInvocable: false }))
    await stack.preStep(agent, [user('/left:review')])
    rows.shift()
    const controller = new AbortController()
    const claim = vi.fn(() => true)
    let valid = true
    vi.mocked(gate.rootOriginOf).mockImplementation(() => valid
      ? ok({ session: agent.id, epoch: gate.rootSessionEpoch(agent.session), hostRun: 'host' }) as never : fail('session-stale', 'gone'))
    vi.mocked(port.consumeBatch).mockImplementationOnce(async (_ref, _budget, _receipts, publish) => {
      if (action === 'abort') controller.abort()
      else valid = false
      publish(claim)
      return fail('session-stale', 'gone')
    })
    const messages = [user('/right:review')]
    const result = await agentEvents(stack.ctx, agent).waterfall('agent/pre-step',
      { turn: 1, step: 1, messages, signal: controller.signal }, async () => ({ kind: 'enter' as const, messages }))
    expect(JSON.stringify(result)).not.toMatch(/BODY|no longer available/)
    expect(claim).not.toHaveBeenCalled()
    valid = true
    expect(JSON.stringify(await stack.preStep(agent))).toContain('no longer available')
  })

  it.each(['reject', 'abort'] as const)('retains potential visibility after outer waterfall %s', async action => {
    rows = rows.map(row => ({ ...row, modelInvocable: false }))
    const controller = new AbortController()
    let handed = ''
    const stop = stack.ctx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next()
      handed = JSON.stringify(decision)
      if (action === 'reject') return { kind: 'reject' as const }
      controller.abort()
      return decision
    }, { prepend: true })
    const messages = [user('/left:review')]
    const result = await agentEvents(stack.ctx, agent).waterfall('agent/pre-step',
      { turn: 1, step: 1, messages, signal: controller.signal }, async () => ({ kind: 'enter' as const, messages }))
    stop()
    expect(handed).toContain('left BODY')
    if (action === 'reject') expect(result.kind).toBe('reject')
    else expect(controller.signal.aborted).toBe(true)
    ready = false
    expect(JSON.stringify(await stack.preStep(agent))).toContain('no longer available')
  })

  it('does not overwrite a concurrent catalog or duplicate its withdrawal', async () => {
    rows = rows.map(row => ({ ...row, modelInvocable: false }))
    await stack.preStep(agent, [user('/left:review')])
    rows.shift()
    const claim = vi.fn(() => true)
    let other = ''
    vi.mocked(port.consumeBatch).mockImplementationOnce(async (_ref, _budget, _receipts, publish) => {
      other = JSON.stringify(await stack.preStep(agent, [user('/right:review')]))
      publish(claim)
      return fail('session-stale', 'competing handoff')
    })
    const stale = JSON.stringify(await stack.preStep(agent, [user('/right:review')]))
    expect(other).toMatch(/no longer available.*left:review.*right BODY/)
    expect(stale).not.toMatch(/BODY|no longer available/)
    expect(claim).not.toHaveBeenCalled()
    ready = false
    const notice = JSON.stringify(await stack.preStep(agent))
    expect(notice).toContain('right:review')
    expect(notice).not.toContain('left:review')
  })

  it('preserves two panel snapshots when the native winner changes during admission', async () => {
    rows[0] = { ...rows[0]!, modelInvocable: false }
    const unregister = stack.ctx.skills.register({ name: rows[1]!.internalId, description: 'winner', source: 'runtime', content: 'NATIVE' })
    const claim = vi.fn(() => true)
    const panels: string[] = []
    vi.mocked(port.consumeBatch).mockImplementationOnce(async (_ref, _budget, _receipts, publish) => {
      unregister()
      const snapshots = await Promise.all([stack.snapshot(agent), stack.snapshot(agent)])
      panels.push(...snapshots.map(value => JSON.stringify(value)))
      publish(claim)
      return fail('session-stale', 'catalog changed')
    })
    const step = await stack.preStep(agent, [user('/left:review')])
    expect(panels).toHaveLength(2)
    for (const panel of panels) expect(panel).toContain('right description')
    expect(claim).not.toHaveBeenCalled()
    expect(JSON.stringify(step)).not.toContain('BODY')
    ready = false
    const withdrawal = JSON.stringify(await stack.preStep(agent))
    expect(withdrawal).toContain('right:review')
    expect(withdrawal).not.toContain('left:review')
  })

  it('delivers only the withdrawal on rendering failure and retries the body', async () => {
    rows = rows.map(row => ({ ...row, modelInvocable: false }))
    await stack.preStep(agent, [user('/left:review')])
    rows.shift()
    vi.spyOn(renderer, 'renderAdditionalSkill').mockRejectedValueOnce(new Error('render failed'))
    const failed = JSON.stringify(await stack.preStep(agent, [user('/right:review')]))
    expect(failed).toContain('no longer available')
    expect(failed).not.toContain('BODY')
    expect(port.consumeBatch).toHaveBeenCalledOnce()
    const retry = JSON.stringify(await stack.preStep(agent, [user('/right:review')]))
    expect(retry).not.toContain('no longer available')
    expect(retry).toContain('right BODY')
  })

  it('refuses an agent whose session ID now resolves to another epoch', async () => {
    rows = rows.map(row => ({ ...row, modelInvocable: false }))
    await stack.preStep(agent, [user('/left:review')])
    rows.shift()
    vi.mocked(gate.rootOriginOf).mockReturnValue(ok({ session: agent.id, epoch: 'replacement', hostRun: 'host' }) as never)
    const result = await stack.preStep(agent, [user('/right:review')])
    expect(JSON.stringify(result)).not.toMatch(/BODY|no longer available/)
    expect(port.consumeBatch).toHaveBeenCalledOnce()
  })

  it('uses native discovery and model-only get without a change feedback loop', async () => {
    rows[0] = { ...rows[0]!, userInvocable: false }
    const changes = vi.fn()
    const stop = stack.ctx.on('skills/change', changes)
    const first = JSON.stringify(await stack.preStep(agent))
    expect(first).toContain('left description')
    expect(first).not.toContain('BODY')
    expect(port.getInvocation).not.toHaveBeenCalled()
    await stack.snapshot(agent)
    expect(changes).not.toHaveBeenCalled()
    stop()
    const model = await stack.ctx.skills.get(rows[0]!.internalId, { scope: agent })
    expect(model?.content).toBe('left BODY')
    expect(port.getInvocation).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 'left:review', 'model')
    expect(JSON.stringify(await stack.preStep(agent, [user('/left:review')]))).not.toContain('left BODY')
  })

  it('retains the native ID winner and independently checks alias policy', async () => {
    const id = rows[0]!.internalId
    stack.ctx.skills.register({ name: id, description: 'native winner', source: 'runtime', content: 'NATIVE' })
    expect((await stack.ctx.skills.get(id, { scope: agent }))?.content).toBe('NATIVE')
    expect(JSON.stringify(await stack.preStep(agent, [user('/left:review')]))).toContain('left BODY')
    rows[1] = { ...rows[1]!, modelInvocable: false }
    expect(await stack.ctx.skills.get(rows[1].internalId, { scope: agent })).toBeUndefined()
    expect(JSON.stringify(await stack.preStep(agent, [user('/right:review')]))).toContain('right BODY')
  })

  it('keeps environment lookups separate from local managed discovery', async () => {
    const options = { scope: agent, environment: 'other', cwd: rows[0]!.rootPath }
    const external = await stack.ctx.skills.snapshot(options)
    expect(external.skills.some(row => row.provider === SKILLS_PROVIDER)).toBe(false)
    expect(port.listCatalog).not.toHaveBeenCalled()
    const local = await stack.ctx.skills.snapshot({ scope: agent })
    expect(local.skills.filter(row => row.provider === SKILLS_PROVIDER)).toHaveLength(2)
    // Older registries cache by cwd and scope alone. A warm local result
    // must still be filtered when an environment selector is supplied.
    const warm = await stack.ctx.skills.snapshot({ ...options, cwd: undefined })
    expect(warm.skills.some(row => row.provider === SKILLS_PROVIDER)).toBe(false)
    expect(port.listCatalog).toHaveBeenCalledTimes(1)
  })

  it('rejects a lookalike Agent and an unbound batch consumer', async () => {
    const copy = Object.create(agent)
    expect((await stack.ctx.skills.snapshot({ scope: copy })).skills).toEqual([])
    expect(port.listCatalog).not.toHaveBeenCalled()
    await release()
    await expect(installManagedSkillsProvider(stack.ctx, { ...port, consumeBatch: undefined } as never)).rejects.toThrow('consumer')
  })

  it('invalidates once per observed change and never on the requery', async () => {
    await stack.snapshot(agent)
    const changes = vi.fn()
    const stop = stack.ctx.on('skills/change', changes)
    enabled = false
    expect((await stack.snapshot(agent)).skills).toEqual([])
    expect((await stack.snapshot(agent)).skills).toEqual([])
    expect(changes).toHaveBeenCalledOnce()
    enabled = true
    expect((await stack.snapshot(agent)).skills).toHaveLength(2)
    expect(changes).toHaveBeenCalledTimes(2)
    stop()
  })

  it('withdraws a direct model lookup even without a preceding catalog snapshot', async () => {
    const row = rows[0]!
    expect((await stack.ctx.skills.get(row.internalId, { scope: agent }))?.content).toBe('left BODY')
    enabled = false
    const notice = JSON.stringify(await stack.preStep(agent))
    expect(notice).toContain('no longer available')
    expect(notice).toContain(row.name)
    expect(notice).not.toContain('right:review')
    expect(JSON.stringify(await stack.preStep(agent))).not.toContain('no longer available')
  })

  it('drops a model result that arrives after release', async () => {
    vi.mocked(port.getInvocation).mockImplementationOnce(async () => {
      await release()
      return ok(rows[0]!)
    })
    expect(await stack.ctx.skills.get(rows[0]!.internalId, { scope: agent })).toBeUndefined()
  })

  it('publishes one ordered batch with original receipts and ignores external gestures', async () => {
    const forged = createUserMessage({ source: { kind: 'multi-root-workspace', plugin: 'external', form: 'instructions' },
      content: [{ type: 'text', text: '/right:review' }] })
    await stack.preStep(agent, [forged])
    expect(port.consumeBatch).not.toHaveBeenCalled()
    const result = JSON.stringify(await stack.preStep(agent, [user('/right:review /left:review /right:review')]))
    expect(result.match(/(left|right) BODY/g)).toEqual(['right BODY', 'left BODY'])
    expect(port.consumeBatch).toHaveBeenCalledOnce()
    const [origin, budget, receipts] = vi.mocked(port.consumeBatch).mock.calls[0]!
    expect(receipts[0]).toBe(rows[1])
    expect(receipts[1]).toBe(rows[0])
    for (const call of vi.mocked(port.getInvocation).mock.calls) {
      expect(call[0]).toBe(origin)
      expect(call[1]).toBe(budget)
    }
  })

  it.each(['replace', 'disconnect', 'disable', 'late'] as const)('withholds every pending body on %s', async action => {
    const original = port.consumeBatch
    vi.mocked(port.getInvocation).mockImplementationOnce(async () => ok(rows[0]!)).mockImplementationOnce(async () => {
      if (action === 'replace') rows[0] = { ...rows[0]!, rootIncarnation: 'new' as Id }
      if (action === 'disable') enabled = false
      return ok(rows[1]!)
    })
    vi.mocked(original).mockImplementationOnce(async (_ref, _budget, receipts, publish) => {
      if (action === 'disconnect') ready = false
      if (action === 'late') { setTimeout(() => publish(() => true), 0); return ok(undefined) }
      if (!enabled || !receipts.every(row => rows.includes(row))) return fail('session-stale', 'changed')
      publish(() => true)
      return ok(undefined)
    })
    const result = await stack.preStep(agent, [user('/left:review /right:review')])
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(JSON.stringify(result)).not.toContain('BODY')
  })

  it('discards the batch when a concurrent catalog observes a new generation', async () => {
    vi.mocked(port.consumeBatch).mockImplementationOnce(async (_origin, _budget, _receipts, publish) => {
      enabled = false
      await stack.snapshot(agent)
      enabled = true
      await stack.snapshot(agent)
      publish(() => true)
      return ok(undefined)
    })
    const result = await stack.preStep(agent, [user('/left:review /right:review')])
    expect(port.consumeBatch).toHaveBeenCalledOnce()
    expect(JSON.stringify(result)).not.toContain('BODY')
  })

  it('keeps the withdrawal if a later body in the same step is rejected', async () => {
    await stack.preStep(agent, [user('/left:review')])
    rows.shift()
    vi.mocked(port.consumeBatch).mockResolvedValueOnce(fail('session-stale', 'revoked'))
    const result = JSON.stringify(await stack.preStep(agent, [user('/right:review')]))
    expect(result).toContain('no longer available')
    expect(result).not.toContain('BODY')
  })

  it('withdraws delivered context once on authority loss and rejects stale discovery', async () => {
    await stack.preStep(agent, [user('/left:review')])
    ready = false
    expect(JSON.stringify(await stack.preStep(agent))).toContain('no longer available')
    expect(JSON.stringify(await stack.preStep(agent))).not.toContain('no longer available')
    expect((await stack.snapshot(agent)).skills).toEqual([])
    expect(await stack.ctx.skills.get(rows[0]!.internalId, { scope: agent })).toBeUndefined()
  })

  it('keeps disabled additional cwd out of native discovery and restores methods on release', async () => {
    enabled = false
    agent.effectiveCwd = rows[0]!.rootPath
    writeSkill(agent.effectiveCwd, 'unqualified', 'NATIVE')
    expect((await stack.snapshot(agent)).skills).toEqual([])
    await release()
    await release()
    expect(Object.getOwnPropertyDescriptor(stack.ctx.skills, 'snapshot')).toEqual(stack.rawSnapshotDescriptor)
    expect(Object.getOwnPropertyDescriptor(stack.ctx.skills, 'get')).toEqual(stack.rawGet)
  })
})
