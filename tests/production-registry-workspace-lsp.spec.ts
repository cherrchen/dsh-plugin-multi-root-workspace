/**
 * Production seam proofs for the remaining root registry/workspace/LSP
 * convergence: application validators, the Files helper seam on real routed
 * calls, and LSP routing exclusively through the package router.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { Lsp, LspProviderId } from '@deepseek-ai/dsh-lsp'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as FilesRouting from '../src/workspace-files.ts'
import * as LspRouting from '../src/lsp.ts'
import { searchAdditionalRoot } from '../src/files-search.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import { mountRegistryStack } from './support/registry-stack.ts'
import { mountCompat } from './support/compat.ts'
import { mountProviderGate } from './support/providers.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

const probe = vi.hoisted(() => ({
  parseRootLimit: [] as unknown[],
  parseBackgroundRecovery: [] as unknown[],
  normalizeRootAlias: [] as unknown[],
  validateRootAliasId: [] as Array<{ readonly value: unknown; readonly taken: readonly string[] | undefined }>,
  validateRootSkillsEnabled: [] as unknown[],
  validateAccessValue: [] as unknown[],
  createLspRouter: 0,
  normalizeRootRef: [] as unknown[],
  deriveFilesCapabilitySurfaces: 0,
  routeWorkspacePath: 0,
}))

vi.mock('@dsh-plugin-multi-root-workspace/application/use-cases', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/application/src/use-cases.ts')>()
  return {
    ...actual,
    parseRootLimit(value: unknown) {
      probe.parseRootLimit.push(value)
      return actual.parseRootLimit(value)
    },
    parseBackgroundRecovery(value: unknown) {
      probe.parseBackgroundRecovery.push(value)
      return actual.parseBackgroundRecovery(value)
    },
    normalizeRootAlias(alias: unknown) {
      probe.normalizeRootAlias.push(alias)
      return actual.normalizeRootAlias(alias)
    },
    validateRootAliasId(aliasId: unknown, taken?: readonly string[]) {
      probe.validateRootAliasId.push({ value: aliasId, taken })
      return actual.validateRootAliasId(aliasId, taken)
    },
    validateRootSkillsEnabled(value: unknown) {
      probe.validateRootSkillsEnabled.push(value)
      return actual.validateRootSkillsEnabled(value)
    },
    validateAccessValue(value: unknown) {
      probe.validateAccessValue.push(value)
      return actual.validateAccessValue(value)
    },
  }
})

vi.mock('@dsh-plugin-multi-root-workspace/features/context', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/features/src/context.ts')>()
  return {
    ...actual,
    createLspRouter(options: Parameters<typeof actual.createLspRouter>[0]) {
      probe.createLspRouter += 1
      return actual.createLspRouter(options)
    },
  }
})

vi.mock('@dsh-plugin-multi-root-workspace/features/files', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/features/src/files.ts')>()
  return {
    ...actual,
    normalizeRootRef(value: unknown) {
      probe.normalizeRootRef.push(value)
      return actual.normalizeRootRef(value)
    },
    deriveFilesCapabilitySurfaces(ports?: Parameters<typeof actual.deriveFilesCapabilitySurfaces>[0]) {
      probe.deriveFilesCapabilitySurfaces += 1
      return actual.deriveFilesCapabilitySurfaces(ports)
    },
  }
})

vi.mock('../src/workspace-routing.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/workspace-routing.ts')>()
  return {
    ...actual,
    async routeWorkspacePath(...args: Parameters<typeof actual.routeWorkspacePath>) {
      probe.routeWorkspacePath += 1
      return await actual.routeWorkspacePath(...args)
    },
  }
})

let fixture: FixtureWorkspace
const cleanups: Array<() => Promise<unknown>> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('production-registry-workspace-lsp')
  probe.parseRootLimit.length = 0
  probe.parseBackgroundRecovery.length = 0
  probe.normalizeRootAlias.length = 0
  probe.validateRootAliasId.length = 0
  probe.validateRootSkillsEnabled.length = 0
  probe.validateAccessValue.length = 0
  probe.createLspRouter = 0
  probe.normalizeRootRef.length = 0
  probe.deriveFilesCapabilitySurfaces = 0
  probe.routeWorkspacePath = 0
})

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  fixture.dispose()
})

function makeRoot(name: string): string {
  const path = join(fixture.base, name)
  mkdirSync(path, { recursive: true })
  return canonicalPath(path)
}

describe('production Registry application validators', () => {
  it('delegates config validation and preserves config-invalid fail-closed state', async () => {
    const badStore = join(fixture.base, 'store-bad')
    const bad = await mountRegistryStack(badStore, { maxAdditionalRoots: 0, backgroundRecovery: false })
    cleanups.push(bad.dispose)
    expect(probe.parseRootLimit).toContain(0)
    expect(probe.parseBackgroundRecovery).toContain(false)
    expect(bad.registry.authority).toMatchObject({ kind: 'config-invalid' })
    expect(bad.registry.unavailable).toContain('maxAdditionalRoots')
    expect(bad.registry.unavailable).toContain('0')
    await expect(bad.registry.add(canonicalPath(fixture.workspace), { path: makeRoot('config-extra') }))
      .rejects.toMatchObject({ code: 'config-invalid' })

    const goodStore = join(fixture.base, 'store-good')
    const good = await mountRegistryStack(goodStore, { maxAdditionalRoots: 2 })
    cleanups.push(good.dispose)
    expect(probe.parseRootLimit).toContain(2)
    expect(good.registry.limit).toBe(2)
  })

  it('delegates alias, access and Skills validation with the existing Registry errors', async () => {
    const stack = await mountRegistryStack(join(fixture.base, 'store-validators'))
    cleanups.push(stack.dispose)
    const primary = canonicalPath(fixture.workspace)
    const extra = makeRoot('extra')
    const added = await stack.registry.add(primary, { path: extra, alias: '  Docs  ', access: 'read-only' })
    expect(probe.validateAccessValue).toContain('read-only')
    expect(probe.normalizeRootAlias).toContain('  Docs  ')
    expect(added[0]).toMatchObject({ alias: 'Docs', access: 'read-only' })
    const ref = { kind: 'id' as const, id: added[0]!.id }

    await stack.registry.setAlias(primary, ref, '  Team  ')
    expect(stack.registry.list(primary)[0]?.alias).toBe('Team')
    await expect(stack.registry.setAlias(primary, ref, 'a\nb')).rejects.toMatchObject({
      code: 'invalid-alias',
      message: 'an alias must not contain control characters',
    })
    await expect(stack.registry.setAlias(primary, ref, 'x'.repeat(121))).rejects.toMatchObject({
      code: 'invalid-alias',
      message: 'an alias must be at most 120 characters',
    })
    expect(probe.normalizeRootAlias).toContain('a\nb')

    await stack.registry.setAccess(primary, ref, 'read-write')
    expect(probe.validateAccessValue).toContain('read-write')
    await expect(stack.registry.setAccess(primary, ref, 'bogus' as never)).rejects.toMatchObject({
      code: 'invalid-ref',
      message: 'access must be inherit, read-only, or read-write',
    })
    expect(probe.validateAccessValue).toContain('bogus')
    await expect(stack.registry.add(primary, { path: makeRoot('bad-access'), access: 'write' as never }))
      .rejects.toMatchObject({ code: 'invalid-ref' })

    await stack.registry.setSkillsEnabled(primary, ref, false)
    expect(probe.validateRootSkillsEnabled).toContain(false)
    await expect(stack.registry.setSkillsEnabled(primary, ref, 'true' as never)).rejects.toMatchObject({
      code: 'invalid-ref',
      message: 'skillsEnabled must be a boolean',
    })
    expect(probe.validateRootSkillsEnabled).toContain('true')

    await stack.registry.setAliasId(primary, ref, 'docs')
    expect(probe.validateRootAliasId.some(call => call.value === 'docs')).toBe(true)
    await expect(stack.registry.setAliasId(primary, ref, 'Bad Id')).rejects.toMatchObject({
      code: 'invalid-alias-id',
      message: 'aliasId must be unique kebab-case, between 1 and 48 characters',
    })
    const second = await stack.registry.add(primary, { path: makeRoot('second') })
    const secondRef = { kind: 'id' as const, id: second.at(-1)!.id }
    await stack.registry.setAliasId(primary, secondRef, 'other')
    await expect(stack.registry.setAliasId(primary, secondRef, 'docs')).rejects.toMatchObject({
      code: 'invalid-alias-id',
      message: 'aliasId must be unique kebab-case, between 1 and 48 characters',
    })
    expect(probe.validateRootAliasId.some(call => call.value === 'docs' && call.taken?.includes('docs') === true)).toBe(true)
  })
})

describe('workspace-files production package seam', () => {
  it('normalizes root refs through features/files and keeps upstream search routing/admission behavior', async () => {
    const stack = await mountRegistryStack(join(fixture.base, 'files-store'), {}, {
      beforeGate: async ctx => {
        await ctx.plugin(LocalFileSystem, { cwd: fixture.workspace })
      },
    })
    cleanups.push(stack.dispose)
    const raw = new WorkspaceFiles(stack.ctx, { maxBytes: 1024, maxFileBytes: 1024, maxLines: 5000, maxEntries: 1 })
    const seen: Array<{ readonly scope: unknown; readonly request: unknown }> = []
    Object.defineProperty(raw, 'search', {
      configurable: true,
      writable: true,
      value: async (scope: unknown, request: unknown) => {
        seen.push({ scope, request })
        return { matches: [{ path: 'same.ts', type: 'file' as const }], truncated: false, incomplete: false }
      },
    })
    await stack.ctx.plugin(FilesRouting)
    expect(probe.deriveFilesCapabilitySurfaces).toBeGreaterThan(0)

    const primary = canonicalPath(fixture.workspace)
    const [row] = await stack.registry.add(primary, { path: fixture.outside })
    const rootId = row!.id
    const call = {
      endpoint: 'search' as const,
      sessionId: 's',
      rootId,
      query: 'same',
      excludedPaths: ['dist'],
      includeHidden: false,
      respectGitignore: false,
    }
    const answer = await searchAdditionalRoot(stack.ctx, primary, call, new AbortController().signal)
    expect(probe.normalizeRootRef).toContainEqual({ kind: 'additional', rootId })
    expect(answer).toEqual({
      root: canonicalPath(fixture.outside),
      matches: [{ path: 'same.ts', type: 'file' }],
      truncated: false,
      incomplete: false,
    })
    expect(seen).toEqual([{
      scope: { sessionId: 's', workspaceRoot: canonicalPath(fixture.outside) },
      request: { query: 'same', excludedPaths: ['dist'], includeHidden: false, respectGitignore: false },
    }])

    await expect(searchAdditionalRoot(stack.ctx, primary, { ...call, rootId: '' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'invalid-ref', message: 'rootId is required' })
    await expect(searchAdditionalRoot(stack.ctx, primary, { ...call, query: '   ' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'invalid-ref', message: 'query is required' })
  })
})

async function mountBareLsp(): Promise<{ ctx: Context; routing: { dispose(): Promise<void> }; query: (filePath: string) => Promise<unknown> }> {
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LocalFileSystem, { cwd: fixture.workspace })
  await ctx.plugin(MultiRootScopeService)
  await mountCompat(ctx)
  await mountProviderGate(ctx)
  writeFileSync(join(fixture.workspace, 'same.ts'), 'primary')
  writeFileSync(join(fixture.outside, 'same.ts'), 'additional')
  ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [{
    id: 'extra',
    path: canonicalPath(fixture.outside),
    recordedPath: canonicalPath(fixture.outside),
    access: 'read-write',
  }])
  await ctx.plugin(Lsp)
  ctx.lsp.registerProvider({
    id: LspProviderId('production-registry-lsp'),
    extensionToLanguage: { '.ts': 'typescript' },
    query: async request => ({ kind: 'hover', hover: { contents: JSON.stringify(request) } }),
  })
  const routing = await ctx.plugin(LspRouting)
  return {
    ctx,
    routing,
    query: (filePath: string) => ctx.lsp.query({
      filePath,
      workspaceRoot: fixture.workspace,
      operation: 'hover',
      position: { line: 0, character: 0 },
    }),
  }
}

describe('production LSP package-router convergence', () => {
  it('routes a root-scope-only composition through createLspRouter without the legacy routing path', async () => {
    const { ctx, routing, query } = await mountBareLsp()
    const additional = await query('../out/same.ts')
    expect(probe.createLspRouter).toBeGreaterThan(0)
    expect(probe.routeWorkspacePath).toBe(0)
    expect(additional).toMatchObject({
      hover: { contents: expect.stringContaining(`"workspaceRoot":${JSON.stringify(canonicalPath(fixture.outside))}`) },
    })
    expect(additional).toMatchObject({
      hover: { contents: expect.stringContaining(`"filePath":${JSON.stringify(join(canonicalPath(fixture.outside), 'same.ts'))}`) },
    })
    const primary = await query('same.ts')
    expect(primary).toMatchObject({ hover: { contents: expect.stringContaining('"filePath":"same.ts"') } })
    await routing.dispose()
    expect(Object.getOwnPropertyDescriptor(ctx.lsp, 'query')).toBeUndefined()
    expect(await query('same.ts')).toMatchObject({ hover: { contents: expect.stringContaining('"filePath":"same.ts"') } })
  })

  it('fails closed with authority-unavailable when the shared registry authority is unavailable', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(LocalFileSystem, { cwd: fixture.workspace })
    await ctx.plugin(MultiRootScopeService)
    await mountCompat(ctx)
    await mountProviderGate(ctx)
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [{
      id: 'extra',
      path: canonicalPath(fixture.outside),
      recordedPath: canonicalPath(fixture.outside),
      access: 'read-write',
    }])
    ctx.provide('multiRootRegistry', {
      shared: true,
      available: true,
      list: () => [],
      withOperation: async (_policy: unknown, _kind: string, body: (operation: unknown) => Promise<unknown>) => body({
        identity: { revision: 3 },
        scope: {
          primaryRoot: canonicalPath(fixture.workspace),
          additionalRoots: [],
          roots: [],
          writableRoots: [],
          deniedRoots: [],
          authority: 'unavailable',
        },
      }),
    } as never)
    await ctx.plugin(Lsp)
    ctx.lsp.registerProvider({
      id: LspProviderId('production-registry-lsp-unavailable'),
      extensionToLanguage: { '.ts': 'typescript' },
      query: async () => ({ kind: 'hover', hover: { contents: 'must not run' } }),
    })
    await ctx.plugin(LspRouting)
    await expect(ctx.lsp.query({
      filePath: '../out/same.ts',
      workspaceRoot: fixture.workspace,
      operation: 'hover',
      position: { line: 0, character: 0 },
    })).rejects.toMatchObject({ code: 'authority-unavailable' })
    expect(probe.createLspRouter).toBeGreaterThan(0)
    expect(probe.routeWorkspacePath).toBe(0)
  })
})
