import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Lsp, LspProviderId } from '@deepseek-ai/dsh-lsp'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLspRouter } from '../packages/features/src/context.ts'
import { createRootFeatureGate, rootOriginOf } from '../src/production/root-gate.ts'
import { denialCode, denied, must } from './support/feature-fixtures.ts'
import * as LspRouting from '../src/lsp.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'
import { SessionStore as Sessions, createTestSession } from './support/session.ts'
import { createFixtureWorkspace, symlinkUnsupportedReason, type FixtureWorkspace } from './support/temp-workspace.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function waterfall(ctx: RegistryStack['ctx'], agent: Agent, next: () => Promise<unknown>): Promise<unknown> {
  const dispatch = ctx.waterfall.bind(ctx) as (event: string, payload: unknown, body: () => Promise<unknown>) => Promise<unknown>
  return dispatch('tools/execute', { name: 'lsp', callId: 'production-lsp', token: {}, agent }, next)
}

async function world(
  providerQuery?: (request: { readonly filePath: string; readonly workspaceRoot: string }) => Promise<unknown>,
): Promise<{ fixture: FixtureWorkspace; stack: RegistryStack; agent: Agent; query: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown> }> {
  const fixture = createFixtureWorkspace('production-lsp')
  const stack = await mountRegistryStack(join(fixture.base, 'store'), {}, {
    beforeGate: async ctx => {
      await ctx.plugin(Sessions)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(Policy, { mode: 'danger-full-access', workspaceRoot: fixture.workspace })
      await ctx.plugin(LocalFileSystem, { cwd: fixture.workspace })
    },
  })
  cleanups.push(async () => { await stack.dispose(); fixture.dispose() })
  const ctx = stack.ctx
  await ctx.plugin(Lsp)
  ctx.lsp.registerProvider({
    id: LspProviderId('production-lsp'),
    extensionToLanguage: { '.ts': 'typescript' },
    query: async request => (providerQuery === undefined
      ? { kind: 'hover', hover: { contents: JSON.stringify(request) } }
      : await providerQuery(request)),
  })
  await ctx.plugin(LspRouting)
  await stack.registry.add(fixture.workspace, { path: fixture.outside })
  const session = createTestSession(ctx, SessionId('production-lsp-session'), { meta: { cwd: fixture.workspace } })
  const agent = { id: session.id, session, ctx, options: {}, inject() {} } as unknown as Agent
  const query = (request: Record<string, unknown>, signal?: AbortSignal) =>
    waterfall(ctx, agent, async () => await ctx.lsp.query({
      operation: 'hover',
      position: { line: 0, character: 0 },
      ...request,
    } as never, signal))
  return { fixture, stack, agent, query }
}

describe('production LSP routing through createLspRouter', () => {
  it('routes session queries by their live origin and additional roots with package results', async () => {
    const w = await world()
    writeFileSync(join(w.fixture.workspace, 'same.ts'), 'primary')
    writeFileSync(join(w.fixture.outside, 'same.ts'), 'additional')
    const additional = await w.query({ workspaceRoot: w.fixture.workspace, filePath: '../out/same.ts' })
    expect(JSON.parse((additional as { hover: { contents: string } }).hover.contents)).toMatchObject({
      workspaceRoot: canonicalPath(w.fixture.outside),
      filePath: join(canonicalPath(w.fixture.outside), 'same.ts'),
      operation: 'hover',
    })
    const primary = await w.query({ workspaceRoot: w.fixture.workspace, filePath: 'same.ts' })
    expect(JSON.parse((primary as { hover: { contents: string } }).hover.contents)).toMatchObject({
      workspaceRoot: w.fixture.workspace,
      filePath: join(canonicalPath(w.fixture.workspace), 'same.ts'),
    })
  })

  it('drops a stale result when the workspace scope changes while the package router is delivering', async () => {
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const w = await world(async () => {
      started.resolve()
      await gate.promise
      return { kind: 'hover', hover: { contents: 'late' } }
    })
    writeFileSync(join(w.fixture.outside, 'same.ts'), 'additional')
    const pending = w.query({ workspaceRoot: w.fixture.workspace, filePath: join(w.fixture.outside, 'same.ts') })
    await started.promise
    await w.stack.registry.setAccess(w.fixture.workspace, { kind: 'path', path: w.fixture.outside }, 'read-only')
    gate.resolve()
    await expect(pending).rejects.toMatchObject({ code: 'lsp-stale-result' })
  })

  it('refuses unproven paths and canonicalization failures before provider dispatch', async () => {
    const provider = vi.fn(async () => ({ kind: 'hover' }))
    const w = await world(provider)
    const workspaceRoot = w.fixture.workspace
    const denial = { code: 'lsp-workspace-unproven' }
    await expect(w.query({ workspaceRoot, filePath: join(w.fixture.base, 'outside-authorized-roots.ts') }))
      .rejects.toMatchObject(denial)
    const resolve = vi.spyOn(w.stack.ctx.fs, 'resolve').mockRejectedValueOnce('fs offline')
    await expect(w.query({ workspaceRoot, filePath: 'same.ts' })).rejects.toMatchObject(denial)
    expect(resolve).toHaveBeenCalledOnce()
    expect(provider).not.toHaveBeenCalled()
  })

  it('does not dispatch a removed root to the primary provider and routes again after re-add', async () => {
    const provider = vi.fn(async () => ({ kind: 'hover', hover: { contents: 'served' } }))
    const w = await world(provider)
    const { workspace, outside } = w.fixture
    const request = { workspaceRoot: workspace, filePath: join(outside, 'same.ts') }
    writeFileSync(request.filePath, 'additional')
    await w.query(request)
    await w.stack.registry.remove(workspace, { kind: 'path', path: outside })
    await expect(w.query(request)).rejects.toMatchObject({ code: 'lsp-workspace-unproven' })
    expect(provider).toHaveBeenCalledOnce()
    await w.stack.registry.add(workspace, { path: outside })
    await w.query(request)
    expect(provider).toHaveBeenCalledTimes(2)
    expect(provider).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceRoot: canonicalPath(outside) }))
  })

  it('preserves upstream provider codes and pre-query cancellation on the package path', async () => {
    const w = await world()
    mkdirSync(join(w.fixture.outside, 'nested'))
    writeFileSync(join(w.fixture.outside, 'nested', 'readme.md'), 'no provider')
    await expect(w.query({
      workspaceRoot: w.fixture.workspace,
      filePath: join(w.fixture.outside, 'nested', 'readme.md'),
    })).rejects.toMatchObject({ code: 'LSP_UNAVAILABLE', message: expect.stringContaining('no LSP provider handles') })
    const controller = new AbortController()
    controller.abort(new Error('canceled'))
    await expect(w.query({
      workspaceRoot: w.fixture.workspace,
      filePath: join(w.fixture.outside, 'nested', 'readme.ts'),
    }, controller.signal)).rejects.toThrow('canceled')
  })
})

it('never localizes an LSP call from a resolved tool environment or forwards ambient authority fields', async () => {
  const provider = vi.fn(async (_request: object) => ({ kind: 'hover', hover: null }))
  const w = await world(provider)
  const request = { workspaceRoot: w.fixture.workspace, filePath: join(w.fixture.outside, 'same.ts'),
    operation: 'hover' as const, position: { line: 0, character: 0 } }
  writeFileSync(request.filePath, 'test')
  const ctx = w.stack.ctx
  const dispatch = ctx.waterfall.bind(ctx) as (event: string, payload: unknown, next: () => Promise<unknown>) => Promise<unknown>
  await expect(dispatch('tools/execute', { agent: w.agent, name: 'lsp', environment: { kind: 'ssh' } },
    async () => await ctx.lsp.query(request))).rejects.toThrow('DSH tool environments')
  expect(provider).not.toHaveBeenCalled()
  await w.query({ ...request, remoteAuthorization: 'fixture', environment: { kind: 'ssh' } })
  expect(provider).toHaveBeenCalledWith({ ...request, workspaceRoot: canonicalPath(w.fixture.outside), languageId: 'typescript' })
})

it.skipIf(symlinkUnsupportedReason() !== undefined)('drops a real alias redirected across roots while the provider is busy', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const w = await world(async () => {
    started.resolve()
    await release.promise
    return { kind: 'hover', hover: { contents: 'stale' } }
  })
  const { workspace, outside } = w.fixture
  const link = join(workspace, 'link.ts')
  for (const path of [workspace, outside]) writeFileSync(join(path, 'same.ts'), 'test')
  symlinkSync(join(outside, 'same.ts'), link)
  const pending = w.query({ filePath: 'link.ts', workspaceRoot: workspace })
  try {
    await Promise.race([started.promise, pending])
    unlinkSync(link)
    symlinkSync(join(workspace, 'same.ts'), link)
  } finally { release.resolve() }
  await expect(pending).rejects.toMatchObject({ code: 'lsp-stale-result' })
})

it.each(['remove', 'regrant'])('withholds hover after %s during delivery path resolution', async change => {
  const resolving = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let returned = false
  const w = await world(async () => {
    returned = true
    return { kind: 'hover', hover: { contents: 'obsolete' } }
  })
  const { workspace, outside } = w.fixture
  const filePath = join(outside, 'late.ts')
  writeFileSync(filePath, 'late')
  const fs = w.stack.ctx.fs
  const resolve = fs.resolve.bind(fs)
  const spy = vi.spyOn(fs, 'resolve').mockImplementation(async (...args) => {
    if (returned) {
      returned = false
      resolving.resolve()
      await release.promise
    }
    return await resolve(...args)
  })
  const pending = w.query({ filePath, workspaceRoot: workspace })
  try {
    await Promise.race([resolving.promise, pending.then(() => { throw new Error('no delivery resolution') })])
    await w.stack.registry.remove(workspace, { kind: 'path', path: outside })
    if (change === 'regrant') await w.stack.registry.add(workspace, { path: outside })
  } finally {
    spy.mockRestore()
    release.resolve()
  }
  await expect(pending).rejects.toMatchObject({ code: 'lsp-stale-result' })
  if (change === 'regrant') await expect(w.query({ filePath, workspaceRoot: workspace })).resolves.toMatchObject({ kind: 'hover' })
})

describe('shared router diagnostics under a live Registry', () => {
  it.each(['remove', 'regrant', 'replace'])('evicts stale siblings at delivery without erasing a replacement (%s)', async change => {
    const { agent, stack, fixture } = await world()
    const origin = must(rootOriginOf(stack.ctx, agent.session.id))
    const primary = join(canonicalPath(fixture.workspace), 'a.ts')
    const additional = join(canonicalPath(fixture.outside), 'b.ts')
    for (const file of [primary, additional]) writeFileSync(file, 'test')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const router = createLspRouter({ origin, gate: createRootFeatureGate(stack.ctx),
      canonicalizePath: path => ({ ok: true, value: canonicalPath(path) }),
      query: async request => {
        if (request.filePath === primary) { entered.resolve(); await release.promise }
        return request.filePath
      } })
    try {
      must(await router.query({ filePath: additional }))
      const pending = router.query({ filePath: primary })
      await Promise.race([entered.promise, pending.then(() => { throw new Error('primary never entered') })])
      await stack.registry.remove(fixture.workspace, { kind: 'path', path: fixture.outside })
      if (change !== 'remove') await stack.registry.add(fixture.workspace, { path: fixture.outside })
      if (change === 'replace') must(await router.query({ filePath: additional }))
      const expected = change === 'replace' ? router.bindings({ origin }) : []
      release.resolve()
      expect(denialCode(await pending)).toBe('lsp-stale-result')
      expect(router.bindings({ origin })).toEqual(expected)
      if (change === 'replace') expect(expected).toMatchObject([{ absolutePath: additional }])
    } finally { release.resolve(); router.dispose() }
  })

  it.each(['early', 'late'])('preserves the successful same-root mapping when a failed query resolves %s', async order => {
    const { agent, stack, fixture } = await world()
    const origin = must(rootOriginOf(stack.ctx, agent.session.id))
    const a = join(canonicalPath(fixture.outside), 'a.ts')
    const b = join(canonicalPath(fixture.outside), 'b.ts')
    for (const file of [a, b]) writeFileSync(file, 'test')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pause = async () => { entered.resolve(); await release.promise }
    const router = createLspRouter({ origin, gate: createRootFeatureGate(stack.ctx),
      canonicalizePath: async path => {
        if (order === 'late' && path === a) await pause()
        return { ok: true, value: canonicalPath(path) }
      },
      query: async request => {
        if (request.filePath !== a) return request.filePath
        if (order === 'early') await pause()
        return denied('timeout')
      } })
    try {
      const pending = router.query({ filePath: a })
      await Promise.race([entered.promise, pending.then(() => { throw new Error('query never paused') })])
      must(await router.query({ filePath: b }))
      release.resolve()
      expect(denialCode(await pending)).toBe('timeout')
      expect(router.bindings({ origin })).toMatchObject([{ absolutePath: b }])
    } finally { release.resolve(); router.dispose() }
  })
})

describe('LSP decisions after asynchronous resolution', () => {
  it.each(['route', 'query'] as const)('withholds a stale %s before publication or dispatch', async operation => {
    const { agent, stack, fixture } = await world()
    const origin = must(rootOriginOf(stack.ctx, agent.session.id))
    const old = join(canonicalPath(fixture.outside), 'old.ts')
    const fresh = join(canonicalPath(fixture.outside), 'fresh.ts')
    for (const file of [old, fresh]) writeFileSync(file, 'test')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const provider = vi.fn(async () => 'obsolete')
    const router = createLspRouter({ origin, gate: createRootFeatureGate(stack.ctx), query: provider,
      canonicalizePath: async path => {
        if (path === old) { entered.resolve(); await release.promise }
        return { ok: true, value: canonicalPath(path) }
      } })
    try {
      const pending = router[operation]({ filePath: old })
      await Promise.race([entered.promise, pending.then(() => { throw new Error('resolution did not start') })])
      await stack.registry.remove(fixture.workspace, { kind: 'path', path: fixture.outside })
      await stack.registry.add(fixture.workspace, { path: fixture.outside })
      must(await router.route({ filePath: fresh }))
      const replacement = router.bindings({ origin })
      expect(replacement).toMatchObject([{ absolutePath: fresh }])
      release.resolve()
      expect(denialCode(await pending)).toBe('lsp-stale-result')
      expect(provider).not.toHaveBeenCalled()
      expect(router.bindings({ origin })).toEqual(replacement)
    } finally { release.resolve(); router.dispose() }
  })

  it.each(['cancelled', 'timeout'])('purges withdrawn siblings when the final probe returns %s', async reason => {
    const { agent, stack, fixture } = await world()
    const origin = must(rootOriginOf(stack.ctx, agent.session.id))
    const primary = join(canonicalPath(fixture.workspace), 'primary.ts')
    const extra = join(canonicalPath(fixture.outside), 'extra.ts')
    for (const file of [primary, extra]) writeFileSync(file, 'test')
    const gate = createRootFeatureGate(stack.ctx)
    const controller = new AbortController()
    const budget = Object.freeze({ signal: controller.signal, deadlineMonoMs: performance.now() + 30_000 })
    let expired = false
    const provider = vi.fn(async () => 'withheld')
    const router = createLspRouter({ origin, query: provider, nowMonoMs: () => expired ? budget.deadlineMonoMs : performance.now(),
      canonicalizePath: path => ({ ok: true, value: canonicalPath(path) }),
      gate: { run: gate.run, async probe(ref) {
        if (!provider.mock.calls.length) return await gate.probe(ref)
        await stack.registry.remove(fixture.workspace, { kind: 'path', path: fixture.outside })
        const current = await gate.probe(ref)
        if (reason === 'cancelled') controller.abort()
        else expired = true
        return current
      } } })
    try {
      must(await router.route({ filePath: extra }))
      expect(denialCode(await router.query({ filePath: primary, budget }))).toBe(reason)
      expect(provider).toHaveBeenCalledTimes(1)
      expect(router.bindings({ origin })).toEqual([])
    } finally { router.dispose() }
  })
})
