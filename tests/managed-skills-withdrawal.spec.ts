// Exercise the real Provider and batch port with synthetic Host callbacks,
// fixture files and a local model recorder. The root toggle occurs at commit.
import { realpathSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { fail, ok, type Id } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createNodeContextFsPort } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { internalSkillId, SKILLS_PROVIDER, type SkillInvocation, type SkillsCatalog } from '@dsh-plugin-multi-root-workspace/features/context'
import { managedSkills, type SkillReview } from '../packages/distribution/src/internal/managed-skills-batch.ts'
import type { FeatureScope } from '../packages/distribution/src/internal/feature-gate.ts'
import * as installed from '../src/production/installed-authority.ts'
import * as gate from '../src/production/root-gate.ts'
import { installManagedSkillsProvider, type ManagedSkillsPort } from '../src/production/managed-skills-provider.ts'
import { SessionStore } from './support/session.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'
import { skillsStack, project, writeSkill } from './support/skills-stack.ts'

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

describe.each(['native', 'enhanced'])('managed Skills withdrawal over the real batch port (%s launch)', mode => {
  let fixture: ReturnType<typeof createFixtureWorkspace>
  let stack: Awaited<ReturnType<typeof skillsStack>>
  let agent: ReturnType<typeof stack.agent>
  let release: () => Promise<void>
  let rows: SkillInvocation[]
  let armToggle: boolean
  const perRootEnabled = new Map<string, boolean>()
  const events: string[] = []

  beforeEach(async () => {
    fixture = createFixtureWorkspace('skills-withdrawal')
    stack = await skillsStack(fixture.base)
    await stack.owner.dispose()
    const cwd = project(fixture.base, 'primary')
    agent = stack.agent(cwd)
    armToggle = false
    perRootEnabled.clear()
    events.length = 0
    const host = { captureConnection: () => () => true, businessReady: true }
    vi.spyOn(installed, 'installedAuthority').mockReturnValue({ host, launch: { mode, supervisedEntry: true } } as never)
    vi.spyOn(gate, 'rootOriginOf').mockReturnValue(ok({ session: agent.id, epoch: gate.rootSessionEpoch(agent.session), hostRun: 'host' }) as never)
    vi.spyOn(gate, 'resolveRootLiveSession').mockReturnValue(ok({ session: agent.session, sessionCwd: cwd }) as never)
    vi.spyOn(gate, 'recheckLiveSession').mockReturnValue(ok({}) as never)
    rows = ['left', 'right'].map(aliasId => {
      const rootPath = realpathSync(project(fixture.base, aliasId))
      const skillPath = realpathSync(writeSkill(rootPath, 'review', aliasId.toUpperCase() + ' BODY', '', '.dsh/skills'))
      const internalId = internalSkillId(cwd, aliasId, 'review')
      perRootEnabled.set(aliasId, true)
      return { name: aliasId + ':review', aliasId, skillName: 'review', internalId, internalSkillId: internalId,
        rootPath, skillPath, rootId: aliasId, rootIncarnation: 'inc-' + aliasId,
        provider: SKILLS_PROVIDER, description: aliasId + ' description', invocation: '/' + aliasId + ':review',
        modelInvocable: true, userInvocable: true, scopeIncarnation: 'scope', kind: 'skill' } as SkillInvocation
    })
    vi.spyOn(gate, 'readInstalledRoots').mockImplementation(async () => ok({ rows: rows.map(row => ({ path: row.rootPath })) }) as never)

    // The real supervised port; only the three host callbacks are stand-ins.
    const strict = createNodeContextFsPort({ followSymlinks: false })
    const list = async (origin: { session: Id }) => {
      events.push('list')
      return ok({ provider: SKILLS_PROVIDER, enabled: true, globalEnabled: true, sessionId: origin.session,
        scopeIncarnation: 'scope' as Id, diagnostics: [],
        skills: rows.filter(row => perRootEnabled.get(row.aliasId)).map(row => ({ ...row, projectedName: row.name })) } as unknown as SkillsCatalog)
    }
    const get = async (_origin: unknown, _budget: unknown, name: string, review: SkillReview) => {
      events.push('get:' + (review.record ? 'user' : 'model') + ':' + name)
      const entry = rows.find(row => row.name === name)
      if (!entry) return fail('unknown-skill', 'no such skill')
      const stat = await strict.stat(entry.skillPath)
      if (!stat.ok || !stat.value.stamp) return fail('authority-unavailable', 'missing fixture stat')
      const options: { maxBytes?: number; managedSkill: unknown } = {
        managedSkill: { stamp: stat.value.stamp, record: review.record },
      }
      const read = await strict.readText(entry.skillPath, review.record ? options : undefined)
      if (!read.ok) return read
      return ok({ ...entry, content: read.value, digest: sha256Hex(read.value) } as SkillInvocation)
    }
    const scope = () => ({ incarnation: 'scope',
      roots: rows.map(row => ({ id: row.rootId, path: row.rootPath, incarnation: row.rootIncarnation,
        aliasId: row.aliasId, skillsEnabled: perRootEnabled.get(row.aliasId) ?? true })) } as unknown as FeatureScope)
    const commit = async (_origin: unknown, _budget: unknown, review: SkillReview) => {
      events.push('commit')
      // The per-root toggle lands at the commit boundary, inside the open batch.
      if (armToggle) { armToggle = false; perRootEnabled.set('left', false); events.push('toggle:left-off') }
      const result = review.consume!(scope(), () => true)
      events.push('consume:' + (result.ok ? 'ok' : result.error.code))
      return result
    }
    const port: ManagedSkillsPort = managedSkills(list as never, get as never, commit as never)
    release = await installManagedSkillsProvider(stack.ctx, port)
  })

  afterEach(async () => {
    try { await release?.() } finally {
      vi.restoreAllMocks()
      try { await stack?.dispose() } finally { fixture?.dispose() }
    }
  })

  it('keeps a per-root toggle that lands inside an open pre-step batch silent, then withdraws once', async () => {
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
    const cwd = agent.session.header.cwd!
    const live = await ctx.agentLoop.create(SessionId('skills-withdrawal'), { provider: 'skills-test', model: 'local' }, { cwd })
    vi.mocked(gate.rootOriginOf).mockReturnValue(ok({ session: live.id, epoch: gate.rootSessionEpoch(live.session), hostRun: 'host' }) as never)
    vi.mocked(gate.resolveRootLiveSession).mockReturnValue(ok({ session: live.session, sessionCwd: cwd }) as never)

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

    // The catalog is visible to the model stand-in before any batch.
    const listed = await turn('list')
    expect(listed).toContain('left description')
    expect(listed).toContain('right description')
    expect(listed).not.toContain('BODY')

    // One real batch delivers both bodies in invocation order.
    const delivered = await turn('/left:review /right:review')
    expect(delivered.match(/(LEFT|RIGHT) BODY/g)).toEqual(['LEFT BODY', 'RIGHT BODY'])
    expect(events.join(' ')).toContain('get:user:left:review get:user:right:review commit consume:ok')

    // The toggle lands inside the next open batch: list→get×2→commit flip→stale.
    events.length = 0
    armToggle = true
    const silent = await turn('/left:review /right:review')
    expect(silent.match(/LEFT BODY/g)).toHaveLength(1)
    expect(silent.match(/RIGHT BODY/g)).toHaveLength(1)
    expect(silent).not.toContain('no longer available')
    expect(events.slice(-6)).toEqual(['list', 'get:user:left:review', 'get:user:right:review', 'commit',
      'toggle:left-off', 'consume:stale-authorization'])

    // The withdrawal is deferred, explicit and names only the disabled root.
    const notice = await turn('continue')
    expect(notice.match(/no longer available/g)).toHaveLength(1)
    expect(notice).toMatch(/previous instructions: left:review(?![\w,:-])/)
    expect(events.filter(event => event === 'commit')).toHaveLength(1)

    // No duplicate withdrawal on a further quiet step.
    const quiet = await turn('continue')
    expect(quiet.match(/no longer available/g)).toHaveLength(1)
    expect(events.filter(event => event === 'commit')).toHaveLength(1)

    // Re-enable restores the body through a fresh real batch.
    perRootEnabled.set('left', true)
    const restored = await turn('/left:review')
    expect(restored.match(/LEFT BODY/g)).toHaveLength(2)
    expect(events.filter(event => event === 'consume:ok')).toHaveLength(1)

    // The model audience still uses the same real port on a fresh frozen budget.
    const liveAgent = ctx.agents.get(live.id)
    expect(liveAgent).toBeDefined()
    const fetched = await ctx.skills.get(rows[0]!.internalId, { scope: liveAgent })
    expect(fetched?.content).toContain('LEFT BODY')
    expect(events).toContain('get:model:left:review')
  })
})
