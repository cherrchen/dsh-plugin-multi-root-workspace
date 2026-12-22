/**
 * Production Skills entry proofs: MultiRootSkills.listSession/previewSession
 * execute the accepted package SkillsFeature over the real root Registry/Scope
 * gate, and the root row preserves its public invocation/security contract.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'
import { skillsStack, project, writeSkill } from './support/skills-stack.ts'
import { AdditionalSkillCatalog } from '../src/skills/catalog.ts'

const probe = vi.hoisted(() => ({
  features: 0,
  calls: [] as Array<{ readonly method: string; readonly input: unknown }>,
  results: [] as Array<{ readonly method: string; readonly result: unknown }>,
  afterListCatalog: undefined as (() => Promise<void> | void) | undefined,
}))

vi.mock('@dsh-plugin-multi-root-workspace/features/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../packages/features/src/context.ts')>()
  return {
    ...actual,
    createSkillsFeature(options: Parameters<typeof actual.createSkillsFeature>[0]) {
      const feature = actual.createSkillsFeature(options)
      probe.features += 1
      const wrapped = { ...feature }
      wrapped.listCatalog = async (input) => {
        probe.calls.push({ method: 'listCatalog', input })
        const result = await feature.listCatalog(input)
        probe.results.push({ method: 'listCatalog', result })
        if (probe.afterListCatalog !== undefined) await probe.afterListCatalog()
        return result
      }
      wrapped.getInvocation = async (input) => {
        probe.calls.push({ method: 'getInvocation', input })
        const result = await feature.getInvocation(input)
        probe.results.push({ method: 'getInvocation', result })
        return result
      }
      return wrapped
    },
  }
})

let fixture: FixtureWorkspace
let stack: Awaited<ReturnType<typeof skillsStack>>
let primary: string
let extra: string

beforeEach(async () => {
  fixture = createFixtureWorkspace('production-skills-entry')
  probe.features = 0
  probe.calls.length = 0
  probe.results.length = 0
  probe.afterListCatalog = undefined
  stack = await skillsStack(fixture.base)
  primary = project(fixture.base, 'a')
  extra = project(fixture.base, 'extra')
})

afterEach(async () => {
  vi.restoreAllMocks()
  probe.afterListCatalog = undefined
  await stack.dispose()
  fixture.dispose()
})

function coldSession(agent: ReturnType<typeof stack.agent>) {
  const cold = 'cold-production-skills' as typeof agent.id
  stack.headers.set(cold, { ...agent.session.header, id: cold })
  return cold
}

describe('production Skills entry through createSkillsFeature', () => {
  it('routes list and preview through the package feature and preserves user/model invocation policy', async () => {
    writeSkill(extra, 'review', 'REVIEW BODY')
    writeSkill(extra, 'user-only', 'USER BODY', 'disable-model-invocation: true\n')
    writeSkill(extra, 'model-only', 'MODEL BODY', 'user-invocable: false\n')
    const [row] = await stack.registry.add(primary, { path: extra })
    const alias = String(row!.aliasId)
    const cold = coldSession(stack.agent(primary))
    const skills = stack.ctx.multiRootSkills

    expect(probe.features).toBeGreaterThanOrEqual(1)
    expect(probe.calls).toEqual([])

    const catalog = await skills.listSession(cold)
    expect(catalog.enabled).toBe(true)
    expect(catalog.skills).toEqual([
      { name: `${alias}:review`, description: 'review description', modelInvocable: true },
      { name: `${alias}:user-only`, description: 'user-only description', modelInvocable: false },
    ])
    expect(JSON.stringify(catalog)).not.toContain('BODY')
    const listed = probe.results.filter(entry => entry.method === 'listCatalog').at(-1)?.result as
      | { readonly ok: true; readonly value: { readonly skills: readonly { readonly name: string }[] } }
      | undefined
    expect(listed?.ok).toBe(true)
    expect(listed?.value.skills.map(entry => entry.name)).toEqual([
      `${alias}:model-only`, `${alias}:review`, `${alias}:user-only`,
    ])
    expect(probe.calls.some(call => call.method === 'listCatalog'
      && (call.input as { readonly sessionId?: string }).sessionId === cold)).toBe(true)

    expect((await skills.previewSession(cold, `${alias}:review`)).content).toContain('REVIEW BODY')
    expect((await skills.previewSession(cold, `${alias}:user-only`)).content).toContain('USER BODY')
    const previewInvocation = probe.calls.filter(call => call.method === 'getInvocation').at(-1)?.input as
      | { readonly name?: string; readonly sessionId?: string }
      | undefined
    expect(previewInvocation).toMatchObject({ name: `${alias}:user-only`, sessionId: cold })

    await expect(skills.previewSession(cold, `${alias}:model-only`)).rejects.toThrow('multi-root skills: Skill is unavailable')
    const rejected = probe.results.filter(entry => entry.method === 'getInvocation').at(-1)?.result as
      | { readonly ok: false; readonly error: { readonly code: string } }
      | undefined
    expect(rejected?.ok).toBe(false)
    expect(rejected?.error.code).toBe('unknown-skill')

    for (const invalid of [`/${alias}:review`, ` ${alias}:review`, `${alias}:review `, alias, `${alias}:review:extra`]) {
      await expect(skills.previewSession(cold, invalid)).rejects.toThrow('multi-root skills: Skill is unavailable')
    }
  })

  it('accepts a live session policy while keeping the observed primary root as the Registry key', async () => {
    writeSkill(extra, 'review', 'LIVE POLICY BODY')
    await stack.registry.add(primary, { path: extra })
    const agent = stack.agent(primary)
    const policyRequests: Array<{ readonly session?: unknown }> = []
    stack.ctx.provide('sessions' as never, {
      get: (id: string) => id === agent.id ? agent.session : undefined,
    } as never)
    stack.ctx.provide('sandboxPolicy' as never, {
      resolve: (request: { readonly session?: unknown } = {}) => {
        policyRequests.push(request)
        return { mode: 'read-only', workspaceRoot: fixture.outside }
      },
    } as never)
    const skills = stack.ctx.multiRootSkills
    expect((await skills.listSession(agent.id)).skills.map(skill => skill.name)).toEqual(['extra:review'])
    expect((await skills.previewSession(agent.id, 'extra:review')).content).toContain('LIVE POLICY BODY')
    expect(policyRequests.length).toBeGreaterThan(0)
    expect(policyRequests.every(request => request.session === agent.session)).toBe(true)
  })

  it('reflects registry alias, disable and removal updates in later list and preview calls', async () => {
    writeSkill(extra, 'review', 'LIVE BODY')
    const [row] = await stack.registry.add(primary, { path: extra })
    const alias = String(row!.aliasId)
    const cold = coldSession(stack.agent(primary))
    const skills = stack.ctx.multiRootSkills

    expect((await skills.listSession(cold)).skills.map(skill => skill.name)).toEqual([`${alias}:review`])

    await stack.registry.setAliasId(primary, { kind: 'id', id: row!.id }, 'renamed')
    expect((await skills.listSession(cold)).skills.map(skill => skill.name)).toEqual(['renamed:review'])
    await expect(skills.previewSession(cold, `${alias}:review`)).rejects.toThrow('multi-root skills: Skill is unavailable')
    expect((await skills.previewSession(cold, 'renamed:review')).content).toContain('LIVE BODY')

    await stack.registry.setSkillsEnabled(primary, { kind: 'id', id: row!.id }, false)
    expect((await skills.listSession(cold)).skills).toEqual([])
    await expect(skills.previewSession(cold, 'renamed:review')).rejects.toThrow('multi-root skills: Skill is unavailable')

    await stack.registry.setSkillsEnabled(primary, { kind: 'id', id: row!.id }, true)
    expect((await skills.listSession(cold)).skills.map(skill => skill.name)).toEqual(['renamed:review'])
    await stack.registry.remove(primary, { kind: 'id', id: row!.id })
    expect((await skills.listSession(cold)).skills).toEqual([])
    await expect(skills.previewSession(cold, 'renamed:review')).rejects.toThrow('multi-root skills: Skill is unavailable')
  })

  it('fails closed when registry or scope authority is unavailable without an unauthenticated fallback', async () => {
    writeSkill(extra, 'review', 'SECRET BODY')
    await stack.registry.add(primary, { path: extra })
    const cold = coldSession(stack.agent(primary))
    const skills = stack.ctx.multiRootSkills
    const legacyList = vi.spyOn(AdditionalSkillCatalog.prototype, 'list')
    const legacyLoad = vi.spyOn(AdditionalSkillCatalog.prototype, 'load')

    stack.scope.setRegistryAuthority(false)
    await expect(skills.listSession(cold)).rejects.toThrow('multi-root skills: registry authority is unavailable')
    await expect(skills.previewSession(cold, 'extra:review')).rejects.toThrow('multi-root skills: Skill is unavailable')
    const deniedList = probe.results.filter(entry => entry.method === 'listCatalog').at(-1)?.result as
      | { readonly ok: false; readonly error: { readonly code: string } }
      | undefined
    expect(deniedList?.ok).toBe(false)
    expect(deniedList?.error.code).toBe('authority-unavailable')
    expect(legacyList).not.toHaveBeenCalled()
    expect(legacyLoad).not.toHaveBeenCalled()

    stack.scope.setRegistryAuthority(true)
    const available = vi.spyOn(stack.registry, 'available', 'get').mockReturnValue(false)
    try {
      await expect(skills.listSession(cold)).rejects.toThrow('multi-root skills: registry authority is unavailable')
    } finally {
      available.mockRestore()
    }
    expect((await skills.listSession(cold)).skills.map(skill => skill.name)).toEqual(['extra:review'])
  })

  it('rejects stale sessions, stale generations and scope changes during preview delivery', async () => {
    writeSkill(extra, 'review', 'STALE BODY')
    const [row] = await stack.registry.add(primary, { path: extra })
    const cold = coldSession(stack.agent(primary))
    const skills = stack.ctx.multiRootSkills
    const other = project(fixture.base, 'other')

    const query = stack.ctx.sessionQuery
    const savedObserve = query.observeSession
    let observes = 0
    query.observeSession = async (...args) => {
      const value = await savedObserve.call(query, ...args)
      observes += 1
      return observes === 1 ? value : { ...value, header: { ...value.header, cwd: other } } as never
    }
    try {
      // The observed primary changed between the package result and the fence.
      await expect(skills.listSession(cold)).rejects.toThrow('multi-root skills: stale Session catalog; retry')
    } finally {
      query.observeSession = savedObserve
    }

    probe.afterListCatalog = async () => {
      await stack.registry.setSkillsEnabled(primary, { kind: 'id', id: row!.id }, false)
    }
    try {
      await expect(skills.listSession(cold)).rejects.toThrow('multi-root skills: stale Session catalog; retry')
    } finally {
      probe.afterListCatalog = undefined
      await stack.registry.setSkillsEnabled(primary, { kind: 'id', id: row!.id }, true)
    }

    const originalWith = stack.registry.withOperation.bind(stack.registry)
    let admissions = 0
    const spy = vi.spyOn(stack.registry, 'withOperation').mockImplementation((async (...args: unknown[]) => {
      const result = await (originalWith as (...values: unknown[]) => Promise<unknown>)(...args)
      admissions += 1
      if (admissions === 1) await stack.registry.setSkillsEnabled(primary, { kind: 'id', id: row!.id }, false)
      return result
    }) as never)
    try {
      await expect(skills.previewSession(cold, 'extra:review')).rejects.toThrow('multi-root skills: Skill is unavailable')
    } finally {
      spy.mockRestore()
    }
    expect((await skills.listSession(cold)).skills).toEqual([])
  })

  it('rejects aborted listSession and previewSession signals before calling the package feature', async () => {
    const cold = coldSession(stack.agent(primary))
    const skills = stack.ctx.multiRootSkills
    const signal = AbortSignal.abort(new Error('cancelled by test'))
    probe.calls.length = 0
    await expect(skills.listSession(cold, signal)).rejects.toThrow('cancelled by test')
    await expect(skills.previewSession(cold, 'extra:review', signal)).rejects.toThrow('cancelled by test')
    expect(probe.calls).toEqual([])
  })

  it('fails closed after the Skills owner is disposed', async () => {
    const cold = coldSession(stack.agent(primary))
    const skills = stack.ctx.multiRootSkills
    await stack.owner.dispose()
    await expect(skills.listSession(cold)).rejects.toThrow('multi-root skills: stale Session catalog; retry')
    await expect(skills.previewSession(cold, 'extra:review')).rejects.toThrow('multi-root skills: Skill is unavailable')
    await expect(skills.changes(cold, 0)).rejects.toThrow('multi-root skills: closing')
  })
})
