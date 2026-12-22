import { mkdirSync, writeFileSync } from 'node:fs'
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
import * as LspRouting from '../src/lsp.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'
import { SessionStore as Sessions, createTestSession } from './support/session.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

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

  it('falls back to the primary workspace for unproven paths and non-Error canonicalization failures', async () => {
    const w = await world()
    const outside = await w.query({
      workspaceRoot: w.fixture.workspace,
      filePath: join(w.fixture.base, 'outside-authorized-roots.ts'),
    })
    expect(outside).toMatchObject({
      kind: 'hover',
      hover: { contents: expect.stringContaining('outside-authorized-roots.ts') },
    })
    const fallbackPayload = JSON.parse((outside as { hover: { contents: string } }).hover.contents)
    expect(fallbackPayload.workspaceRoot).toBe(w.fixture.workspace)
    const resolve = vi.spyOn(w.stack.ctx.fs, 'resolve').mockRejectedValueOnce('fs offline')
    const fallback = await w.query({
      workspaceRoot: w.fixture.workspace,
      filePath: 'same.ts',
    })
    expect(resolve).toHaveBeenCalled()
    expect(fallback).toMatchObject({ kind: 'hover' })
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
