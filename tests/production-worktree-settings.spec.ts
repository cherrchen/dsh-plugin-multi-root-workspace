/**
 * S6-6 ACC-WORKTREE-001 production wiring: the root worktree row consults the
 * shared runtime's package WorktreesFeature gate, whose settings source is the
 * live root `multi-root-worktrees.enabled` switch. Missing settings and every
 * non-true value stay off with zero discovery, prompts, watchers or sidecar
 * writes; enabling preserves the existing discovery behavior.
 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import type { Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { MultiRootFileSystem } from '../src/fs.ts'
import { MultiRootSandboxProvider } from '../src/sandbox.ts'
import { primaryKey } from '../src/roots.ts'
import MultiRootWorktrees from '../src/worktrees.ts'
import { disposeProductionRuntime, getProductionRuntime, type ProductionRuntime } from '../src/production/runtime.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'
import { SessionStore as Sessions, createTestSession } from './support/session.ts'
import { readSidecarFile } from './support/worktrees-stack.ts'

const SESSION = 'production-worktree-session'
const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed in ' + cwd + ': ' + result.stderr)
  return result.stdout
}

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true })
  git(path, ['init', '-q', '-b', 'main'])
  git(path, ['config', 'user.email', 'fixture@example.invalid'])
  git(path, ['config', 'user.name', 'Fixture'])
  writeFileSync(join(path, 'README.md'), 'fixture\n')
  git(path, ['add', 'README.md'])
  git(path, ['commit', '-q', '-m', 'initial'])
}

interface SettingsHooks {
  onChange(): void
}

function installWorktreeSettingsFixture(ctx: Context): {
  hasHooks(): boolean
  setEnabled(value: unknown): void
} {
  let current: { enabled?: unknown } = { enabled: false }
  let hooks: SettingsHooks | undefined
  ctx.provide('settings', {
    installSection: (_owner: Context, _ns: string, _schema: unknown, initial: { enabled?: unknown }, installed: {
      setSource(source: () => { enabled?: unknown }): void
      onChange(): void
    }) => {
      hooks = installed
      current = { enabled: initial.enabled }
      installed.setSource(() => current)
    },
  } as never)
  return {
    hasHooks: () => hooks !== undefined,
    setEnabled(value: unknown) {
      current = { enabled: value }
      hooks?.onChange()
    },
  }
}

interface ProductionWorktreeWorld {
  readonly fixture: FixtureWorkspace
  readonly stack: RegistryStack
  readonly ctx: Context
  readonly runtime: ProductionRuntime
  readonly worktrees: MultiRootWorktrees
  readonly linked: string
  readonly sidecarRoot: string
  readonly settings: {
    hasHooks(): boolean
    setEnabled(value: unknown): void
  }
}

async function mountProductionWorktreeWorld(options: {
  readonly settingsService: boolean
}): Promise<ProductionWorktreeWorld> {
  const fixture = createFixtureWorkspace('production-worktree-settings')
  cleanup.push(() => fixture.dispose())
  initRepo(fixture.workspace)
  const linked = join(fixture.base, 'linked')
  git(fixture.workspace, ['worktree', 'add', '-q', linked, '-b', 'feature'])
  const storeRoot = join(fixture.base, 'store')
  const stack = await mountRegistryStack(storeRoot, {}, {
    beforeGate: async ctx => {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(Sessions)
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace })
      await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
      await ctx.plugin(MultiRootSandboxProvider, {})
    },
  })
  cleanup.push(() => stack.dispose())
  const ctx = stack.ctx
  ctx.provide('profileContext', {
    name: 'production-worktree-settings-test',
    dir: join(fixture.base, 'profile'),
    home: fixture.base,
    installAnchor: join(fixture.base, 'install-anchor/package.json'),
  } as never)
  const settings = options.settingsService
    ? installWorktreeSettingsFixture(ctx)
    : { hasHooks: () => false, setEnabled: () => undefined }
  createTestSession(ctx, SessionId(SESSION), { meta: { cwd: fixture.workspace } })
  await ctx.plugin(MultiRootWorktrees, {})
  const runtime = must(await getProductionRuntime(ctx))
  return {
    fixture,
    stack,
    ctx,
    runtime,
    worktrees: ctx.multiRootWorktrees,
    linked,
    sidecarRoot: join(storeRoot, 'worktree-prompts'),
    settings,
  }
}

describe('production worktree settings gate', () => {
  it('defaults off with missing settings: root paths consult the package feature and write nothing', async () => {
    const world = await mountProductionWorktreeWorld({ settingsService: false })
    const feature = world.runtime.composition.worktrees
    const main = world.fixture.workspace

    expect(feature.isEnabled()).toBe(false)
    const isEnabled = vi.spyOn(feature, 'isEnabled')
    expect(world.worktrees.compositionMounted).toBe(true)
    expect(world.worktrees.enabled).toBe(false)
    expect(isEnabled).toHaveBeenCalled()
    isEnabled.mockRestore()
    expect(world.worktrees.activationOf(main)).toEqual({
      activation: 'unactivated',
      candidates: 0,
      degraded: false,
      watching: false,
    })
    await expect(world.worktrees.wait(SESSION)).rejects.toMatchObject({ code: 'worktree/not-enabled' })
    await expect(world.worktrees.prompt(SESSION, { fresh: true })).rejects.toMatchObject({ code: 'worktree/not-enabled' })
    await expect(world.worktrees.resolve(SESSION, ['prompt-1'], 'dismiss')).rejects.toMatchObject({ code: 'worktree/not-enabled' })
    await expect(world.worktrees.reset(SESSION)).rejects.toMatchObject({ code: 'worktree/not-enabled' })
    await expect(world.worktrees.cleanup(SESSION, ['root-1'])).rejects.toMatchObject({ code: 'worktree/not-enabled' })
    expect(await world.worktrees.describeRoots(main)).toBeUndefined()
    expect(world.worktrees.activationOf(main)).toEqual({
      activation: 'unactivated',
      candidates: 0,
      degraded: false,
      watching: false,
    })
    expect(readSidecarFile(world.sidecarRoot, primaryKey(main))).toBeUndefined()
    await expect(world.stack.registry.worktreeSidecar(main, {
      op: 'snooze',
      snooze: { mode: '7d', keys: ['worktree\u0000/absent'], at: new Date(1).toISOString() },
    })).rejects.toMatchObject({ code: 'worktree/not-enabled' })
    expect(readSidecarFile(world.sidecarRoot, primaryKey(main))).toBeUndefined()
    await disposeProductionRuntime(world.ctx)
  })

  it('stays off for false and non-true values, then tracks true/false through the package settings subscription', async () => {
    const world = await mountProductionWorktreeWorld({ settingsService: true })
    const feature = world.runtime.composition.worktrees
    const main = world.fixture.workspace
    const realLinked = realpathSync.native(world.linked)
    expect(world.settings.hasHooks()).toBe(true)

    for (const value of [false, 'true', 1, null, undefined]) {
      world.settings.setEnabled(value)
      expect(feature.isEnabled()).toBe(false)
      expect(world.worktrees.enabled).toBe(false)
      await expect(world.worktrees.wait(SESSION)).rejects.toMatchObject({ code: 'worktree/not-enabled' })
      expect(world.worktrees.activationOf(main)).toEqual({
        activation: 'unactivated',
        candidates: 0,
        degraded: false,
        watching: false,
      })
      expect(readSidecarFile(world.sidecarRoot, primaryKey(main))).toBeUndefined()
    }

    world.settings.setEnabled(true)
    expect(feature.isEnabled()).toBe(true)
    expect(world.worktrees.enabled).toBe(true)
    const waited = await world.worktrees.wait(SESSION)
    expect(waited.status).toBe('prompt')
    if (waited.status === 'prompt') expect(waited.prompt.path).toBe(realLinked)
    expect(world.worktrees.activationOf(main).watching).toBe(true)
    const sidecarAfterEnable = JSON.stringify(readSidecarFile(world.sidecarRoot, primaryKey(main)) ?? null)

    world.settings.setEnabled(false)
    expect(feature.isEnabled()).toBe(false)
    expect(world.worktrees.enabled).toBe(false)
    expect(world.worktrees.activationOf(main)).toEqual({
      activation: 'unactivated',
      candidates: 0,
      degraded: false,
      watching: false,
    })
    await expect(world.worktrees.wait(SESSION)).rejects.toMatchObject({ code: 'worktree/not-enabled' })
    await expect(world.worktrees.prompt(SESSION, { fresh: true })).rejects.toMatchObject({ code: 'worktree/not-enabled' })
    expect(JSON.stringify(readSidecarFile(world.sidecarRoot, primaryKey(main)) ?? null)).toBe(sidecarAfterEnable)
    await disposeProductionRuntime(world.ctx)
  })
})
