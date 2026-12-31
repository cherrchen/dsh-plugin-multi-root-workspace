/** Offline compatibility-provider control. This does not mount supervised
 * execution or claim a managed process grant. Opt in on a host with clangd. */
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { Lsp } from '@deepseek-ai/dsh-lsp'
import * as LspStdio from '@deepseek-ai/dsh-lsp-stdio'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import * as Routing from '../src/lsp.ts'
import { wrapMethod } from '../src/method-wrapper.ts'
import MultiRootScope from '../src/scope.ts'
import { mountCompat } from './support/compat.ts'
import { mountProviderGate } from './support/providers.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'

it.runIf(process.env.DSH_TEST_CLANGD === '1')('queries clangd through DSH and waits for both provider generations to exit', async () => {
  const fixture = createFixtureWorkspace('clangd')
  const ctx = new Context()
  try {
    const primary = canonicalPath(fixture.workspace)
    const extra = canonicalPath(fixture.outside)
    const source = (root: string, name: string) => writeFileSync(join(root, 'same.cpp'),
      'int ' + name + ' = 42;\nint main() { return ' + name + '; }\n')
    source(primary, 'primaryValue')
    source(extra, 'extraValue')
    await ctx.plugin(LocalFileSystem, { cwd: primary })
    await ctx.plugin(LocalSubprocess)
    await ctx.plugin(Lsp)
    await ctx.plugin(MultiRootScope)
    await mountCompat(ctx)
    await mountProviderGate(ctx)
    const routing = await ctx.plugin(Routing)
    const children: Array<ReturnType<typeof ctx.subprocess.spawn>> = []
    const roots: string[] = []
    const restore = wrapMethod(ctx.subprocess, 'spawn', original => function(this: typeof ctx.subprocess, spec) {
      const child = original.call(this, spec)
      children.push(child)
      roots.push(spec.cwd)
      return child
    })
    const provider = () => ctx.plugin(LspStdio, { servers: { local: {
      command: 'clangd', extensionToLanguage: { '.cpp': 'cpp' },
      args: ['--background-index=false', '--enable-config=false', '--clang-tidy=false', '--log=error', '--pch-storage=memory'],
      env: { HOME: fixture.base, XDG_CACHE_HOME: fixture.base, XDG_CONFIG_HOME: fixture.base, TMPDIR: fixture.base },
    } } })
    const register = (id: string) => ctx.multiRootScope.setAdditionalRoots(primary, [
      { id, path: extra, recordedPath: extra, access: 'read-only' },
    ])
    const query = (filePath: string, operation: 'hover' | 'goToDefinition' = 'hover') =>
      ctx.lsp.query({ filePath, workspaceRoot: primary, operation, position: { line: 1, character: 22 } }, AbortSignal.timeout(10_000))
    const drained = async () => Promise.all(children.map(child => child.waitForExit(AbortSignal.timeout(5000))))
    const first = await provider()
    register('one')
    expect(await query('same.cpp')).toMatchObject({ kind: 'hover', hover: { contents: expect.stringContaining('primaryValue') } })
    expect(await query('../out/same.cpp')).toMatchObject({ kind: 'hover', hover: { contents: expect.stringContaining('extraValue') } })
    expect(await query(join(extra, 'same.cpp'), 'goToDefinition')).toMatchObject({
      kind: 'locations', resolvedWorkspaceUri: pathToFileURL(extra).href,
      locations: [{ uri: pathToFileURL(join(extra, 'same.cpp')).href, range: { start: { line: 0 } } }],
    })
    expect(roots).toEqual([primary, extra])
    ctx.multiRootScope.setAdditionalRoots(primary, [])
    await expect(query('../out/same.cpp')).rejects.toMatchObject({ code: 'lsp-workspace-unproven' })
    expect(children).toHaveLength(2)
    await first.dispose()
    expect(await drained()).toEqual([true, true])
    await expect(query('same.cpp')).rejects.toMatchObject({ code: 'LSP_UNAVAILABLE' })
    source(extra, 'newValue')
    register('two')
    const second = await provider()
    expect(await query('../out/same.cpp')).toMatchObject({ kind: 'hover', hover: { contents: expect.stringContaining('newValue') } })
    expect(roots).toEqual([primary, extra, extra])
    await routing.dispose()
    expect(Object.getOwnPropertyDescriptor(ctx.lsp, 'query')).toBeUndefined()
    await second.dispose()
    expect(await drained()).toEqual([true, true, true])
    restore()
    console.info('clangd hover=3 definition=1 roots=2 revoked=denied generations=2 drained=3')
  } finally { await ctx.fiber.dispose(); fixture.dispose() }
}, 40_000)
