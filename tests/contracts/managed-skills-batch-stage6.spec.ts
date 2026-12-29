import { createHash } from 'node:crypto'
import { realpathSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fail, ok, type OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { SkillInvocation, SkillsCatalog } from '@dsh-plugin-multi-root-workspace/features/context'
import { createNodeContextFsPort } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { managedSkills, type SkillReview } from '../../packages/distribution/src/internal/managed-skills-batch.ts'
import type { FeatureScope } from '../../packages/distribution/src/internal/feature-gate.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'

describe('private Skills batch handoff', () => {
  const dispose: Array<() => void> = []
  afterEach(() => {
    vi.restoreAllMocks()
    for (const close of dispose.splice(0)) close()
  })

  const strict = createNodeContextFsPort({ followSymlinks: false })
  async function load(path: string, review: SkillReview) {
    const stat = await strict.stat(path)
    if (!stat.ok || !stat.value.stamp) throw new Error('missing fixture stat')
    const options: { maxBytes?: number; managedSkill: unknown } = {
      managedSkill: { stamp: stat.value.stamp, record: review.record },
    }
    return strict.readText(path, review.record ? options : undefined)
  }

  async function prepare(mode: 'normal' | 'audit' | 'global' | 'member' | 'digest' = 'normal') {
    const fixture = createFixtureWorkspace('skills-claim')
    dispose.push(fixture.dispose)
    const rootPath = realpathSync(fixture.workspace)
    const skillPath = join(rootPath, 'SKILL.md')
    const text = '---\nname: review\ndescription: review\n---\nbody'
    writeFileSync(skillPath, text)
    const origin = { session: 'session', epoch: 'epoch', hostRun: 'run' } as OriginRef
    const budget = Object.freeze({ signal: new AbortController().signal, deadlineMonoMs: performance.now() + 20_000 })
    const entry = { name: 'docs:review', aliasId: 'docs', rootId: 'root', rootIncarnation: 'inc',
      userInvocable: true, modelInvocable: true, rootPath, skillPath }
    const scope = { incarnation: 'scope', roots: [{ id: 'root', path: rootPath, incarnation: 'inc',
      aliasId: 'docs', skillsEnabled: mode !== 'member' }] } as unknown as FeatureScope
    let connected = true
    const port = managedSkills(
      async () => ok({ enabled: true, globalEnabled: mode !== 'global', scopeIncarnation: 'scope',
        skills: [{ ...entry, projectedName: entry.name }] } as unknown as SkillsCatalog),
      async (_origin, _budget, _name, review) => {
        const read = await load(skillPath, review)
        if (!read.ok) return read
        return ok({ ...entry, scopeIncarnation: 'scope', content: 'body',
          digest: sha256Hex(mode === 'digest' ? 'different' : 'body') } as SkillInvocation)
      },
      async (_origin, _budget, review) => {
        const result = review.consume!(scope, () => connected)
        return mode === 'audit' ? fail('audit-failed', 'cleanup failed') : result
      },
    )
    expect((await port.listCatalog(origin, budget)).ok).toBe(true)
    const read = await port.getInvocation(origin, budget, entry.name)
    if (!read.ok) throw new Error('fixture failed')
    const receipts = Object.freeze([read.value])
    return { port, origin, budget, receipts, skillPath, disconnect() { connected = false },
      consume: (publish: (claim: () => boolean) => boolean) => port.consumeBatch(origin, budget, receipts, publish) }
  }

  it('retains ordinary list and get across retries and ports without upgrading a used budget', async () => {
    const a = await prepare()
    const b = await prepare()
    const ordinary = { ...a.budget }
    for (const { port, origin } of [a, a, b]) {
      expect((await port.listCatalog(origin, ordinary)).ok).toBe(true)
      const result = await port.getInvocation(origin, ordinary, 'docs:review')
      expect(result.ok).toBe(true)
      expect((await port.consumeBatch(origin, ordinary, a.receipts, claim => claim())).ok).toBe(false)
    }
    Object.freeze(ordinary)
    expect((await a.port.listCatalog(a.origin, ordinary)).ok).toBe(false)
    expect((await b.port.listCatalog(b.origin, ordinary)).ok).toBe(false)
    expect((await a.consume(claim => claim())).ok).toBe(true)
    const fresh = Object.freeze({ ...ordinary })
    expect((await b.port.listCatalog(b.origin, fresh)).ok).toBe(true)
    expect((await b.port.getInvocation(b.origin, fresh, 'docs:review')).ok).toBe(true)
  })

  it('accepts two individually bounded files exceeding 64 MiB together', async () => {
    const fixture = createFixtureWorkspace('skills-pair')
    dispose.push(fixture.dispose)
    const rootPath = realpathSync(fixture.workspace)
    const origin = { session: 'session', epoch: 'epoch', hostRun: 'run' } as OriginRef
    const budget = Object.freeze({ signal: new AbortController().signal, deadlineMonoMs: performance.now() + 20_000 })
    const entries = ['left', 'right'].map(name => {
      const skillPath = join(rootPath, name + '.md')
      writeFileSync(skillPath, '---\nname: ' + name + '\ndescription: x\n---\nbody')
      truncateSync(skillPath, 33 * 1024 * 1024)
      return { name: 'docs:' + name, aliasId: 'docs', rootId: 'root', rootIncarnation: 'inc',
        userInvocable: true, modelInvocable: true, rootPath, skillPath }
    })
    const scope = { incarnation: 'scope', roots: [{ id: 'root', path: rootPath, incarnation: 'inc',
      aliasId: 'docs', skillsEnabled: true }] } as unknown as FeatureScope
    const port = managedSkills(
      async () => ok({ enabled: true, globalEnabled: true, scopeIncarnation: 'scope',
        skills: entries.map(entry => ({ ...entry, projectedName: entry.name })) } as unknown as SkillsCatalog),
      async (_origin, _budget, name, review) => {
        const entry = entries.find(row => row.name === name)!
        const read = await load(entry.skillPath, review)
        if (!read.ok) return read
        const content = read.value.slice(read.value.indexOf('body'))
        return ok({ ...entry, scopeIncarnation: 'scope', content,
          digest: createHash('sha256').update(content).digest('hex') } as SkillInvocation)
      },
      async (_origin, _budget, review) => review.consume!(scope, () => true),
    )
    expect((await port.listCatalog(origin, budget)).ok).toBe(true)
    const receipts = []
    for (const entry of entries) {
      const read = await port.getInvocation(origin, budget, entry.name)
      if (!read.ok) throw new Error('fixture failed')
      receipts.push(read.value)
    }
    expect((await port.consumeBatch(origin, budget, Object.freeze(receipts), claim => claim())).ok).toBe(true)
  })

  it('checks the budget inside the synchronous read and preserves split UTF-8 and UTF-16 characters', async () => {
    const { skillPath, budget } = await prepare()
    const content = 'x'.repeat(65535) + '🌿' + 'y'.repeat(130000)
    writeFileSync(skillPath, content)
    const record = vi.fn<NonNullable<SkillReview['record']>>()
    expect((await load(skillPath, { record })).ok).toBe(true)
    const proof = record.mock.calls[0]![0]
    const digest = sha256Hex(content)
    expect(proof.verify(budget, content, digest)).toBe(true)
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1)
      .mockReturnValue(budget.deadlineMonoMs)
    expect(proof.verify(budget, content, digest)).toBe(false)
    expect(now).toHaveBeenCalledTimes(3)
    now.mockRestore()
    expect(proof.verify(budget, content, digest)).toBe(true)
  })

  it('keeps the single-file adapter ceiling and issues no proof on an oversized read', async () => {
    const batch = await prepare()
    truncateSync(batch.skillPath, 64 * 1024 * 1024 + 1)
    const record = vi.fn()
    expect(await load(batch.skillPath, { record })).toMatchObject({ ok: false, error: { code: 'file-too-large' } })
    expect(record).not.toHaveBeenCalled()
    expect((await batch.consume(claim => claim())).ok).toBe(false)
  })

  it.each(['global', 'member', 'digest'] as const)('rejects %s before entering publish', async mode => {
    const batch = await prepare(mode)
    const publish = vi.fn((claim: () => boolean) => claim())
    expect((await batch.consume(publish)).ok).toBe(false)
    expect(publish).not.toHaveBeenCalled()
  })

  it.each(['file', 'connection', 'deadline'] as const)('revalidates %s at the claim itself', async mode => {
    const batch = await prepare()
    let granted: boolean | undefined
    const result = await batch.consume(claim => {
      if (mode === 'file') writeFileSync(batch.skillPath, 'changed')
      if (mode === 'connection') batch.disconnect()
      if (mode === 'deadline') vi.spyOn(performance, 'now').mockReturnValue(batch.budget.deadlineMonoMs)
      granted = claim()
      return granted
    })
    expect(granted).toBe(false)
    expect(result.ok).toBe(false)
  })

  it('burns the original batch on a foreign port', async () => {
    const a = await prepare()
    const b = await prepare()
    expect((await b.port.consumeBatch(a.origin, a.budget, a.receipts, claim => claim())).ok).toBe(false)
    expect((await a.consume(claim => claim())).ok).toBe(false)
    expect((await b.consume(claim => claim())).ok).toBe(true)
  })

  it('distinguishes an audit failure after irrevocable handoff', async () => {
    const batch = await prepare('audit')
    const publish = vi.fn((claim: () => boolean) => claim())
    expect(await batch.consume(publish)).toMatchObject({ ok: false, error: { code: 'skills-post-claim-failure', message: 'audit-failed' } })
    expect((await batch.consume(publish)).ok).toBe(false)
    expect(publish).toHaveReturnedWith(true)
    expect(publish).toHaveBeenCalledOnce()
  })
})
