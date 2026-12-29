/** Managed settings binding and private launch descriptor. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import type { Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { mountRegistryStack } from './support/registry-stack.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'
import { bootJourney, setWorktrees } from './support/journey-settings.ts'
import { mountCompat } from './support/compat.ts'
import { SessionStore as Sessions } from './support/session.ts'
import { MultiRootFileSystem } from '../src/fs.ts'
import { MultiRootSandboxProvider } from '../src/sandbox.ts'
import {
  excludesWorktreeFileSource,
  installWorktreeSettings,
  productionWorktreeSettings,
  worktreeSettingsInstalled,
} from '../src/compat/worktree-settings.ts'
import * as ManagedWorktreeSettings from '../src/production/managed-worktree-settings.ts'
import { disposeProductionRuntime, getProductionRuntime } from '../src/production/runtime.ts'

import { serveInheritedHost, serveInheritedNative } from '../src/production/launcher.ts'

vi.mock('@dsh-plugin-multi-root-workspace/distribution/launcher', async original => ({
  ...await original<object>(),
  serveManagedChild: (start: (input: object) => unknown) =>
    start({ mode: 'native', authorityAddress: 'test', evidencePin: 'test' }),
}))

for (const launch of [serveInheritedHost, serveInheritedNative]) {
  it(`releases the world on prepare failure through ${launch.name}`, async () => {
    const release = vi.fn()
    const ctx = { get() { throw new Error('prepare failed') } }
    await expect(launch(async () => ({ ctx, release }) as never)).rejects.toThrow('prepare failed')
    expect(release).toHaveBeenCalledTimes(1)
  })
}

it('rolls back the first listener when the second subscription fails', () => {
  const stop = vi.fn()
  const ctx = { get() {}, on: vi.fn().mockReturnValueOnce(stop).mockImplementation(() => { throw new Error('subscribe') }) }
  expect(() => ManagedWorktreeSettings.createManagedWorktreeLoad().prepare(ctx as never)).toThrow('subscribe')
  expect(stop).toHaveBeenCalledTimes(1)
})

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

interface LegacySettingsHooks {
  setSource(source: () => { enabled?: unknown }): void
  onChange(): void
  validate(value: { enabled?: unknown }): void
}

/** A legacy `installSection` Settings service that records the row hooks. */
function legacySettings(ctx: Context): {
  hooks(): LegacySettingsHooks | undefined
  setEnabled(value: unknown): void
} {
  let current: { enabled?: unknown } = {}
  let hooks: LegacySettingsHooks | undefined
  ctx.provide('settings', {
    installSection: (_owner: Context, ns: string, _schema: unknown, initial: { enabled?: unknown }, installed: LegacySettingsHooks) => {
      expect(ns).toBe('multi-root-worktrees')
      hooks = installed
      current = { enabled: initial.enabled }
      installed.setSource(() => current)
    },
  } as never)
  return {
    hooks: () => hooks,
    setEnabled(value: unknown) {
      current = { enabled: value }
      hooks?.onChange()
    },
  }
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve))

describe('managed worktree settings row', () => {
  it('installs off by default and detaches cleanly without any Settings service', async () => {
    const ctx = new Context()
    try {
      expect(worktreeSettingsInstalled(ctx)).toBe(false)
      expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
      const installed = installWorktreeSettings(ctx, () => false, () => {})
      expect(worktreeSettingsInstalled(ctx)).toBe(true)
      expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
      await installed.release()
      expect(worktreeSettingsInstalled(ctx)).toBe(false)
      expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
      await installed.release()
      expect(worktreeSettingsInstalled(ctx)).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps an explicit non-true initial value off', async () => {
    const ctx = new Context()
    try {
      for (const value of [undefined, false, 'true', 1, null]) {
        const installed = installWorktreeSettings(ctx, () => value, () => {})
        expect(worktreeSettingsInstalled(ctx)).toBe(true)
        expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
        await installed.release()
        expect(worktreeSettingsInstalled(ctx)).toBe(false)
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('reads the live source from a legacy Settings section and detaches on release', async () => {
    const ctx = new Context()
    try {
      const settings = legacySettings(ctx)
      const installed = installWorktreeSettings(ctx, () => true, () => {})
      await flush()
      expect(settings.hooks()).toBeDefined()
      expect(productionWorktreeSettings(ctx).enabled()).toBe(true)
      settings.setEnabled(false)
      expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
      settings.setEnabled(true)
      expect(productionWorktreeSettings(ctx).enabled()).toBe(true)
      settings.setEnabled('true')
      expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
      await installed.release()
      expect(worktreeSettingsInstalled(ctx)).toBe(false)
      expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('never falls back to a legacy source after duplicate preparation or release', async () => {
    const ctx = new Context()
    try {
      const settings = legacySettings(ctx)
      const foreign = installWorktreeSettings(ctx, () => true, () => {})
      await flush()
      const first = ManagedWorktreeSettings.createManagedWorktreeLoad().prepare(ctx)
      const second = ManagedWorktreeSettings.createManagedWorktreeLoad().prepare(ctx)
      first.activate()
      second.activate()
      settings.hooks()?.setSource(() => ({ enabled: true }))
      expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
      second.release()
      first.release()
      first.release()
      expect(productionWorktreeSettings(ctx).enabled()).toBe(false)
      expect(foreign.read()).toBe(true)
      await foreign.release()
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects a direct plugin mount without a managed include', async () => {
    const ctx = new Context()
    try {
      await mountCompat(ctx)
      const load = ManagedWorktreeSettings.createManagedWorktreeLoad()
      await ctx.plugin(load.descriptor.builtins['managed-worktree-settings'], { enabled: true })
      load.prepare(ctx).activate()
      expect(worktreeSettingsInstalled(ctx)).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('switches the shared runtime WorktreesFeature without a Registry service row', async () => {
    const fixture = createFixtureWorkspace('managed-worktree-settings')
    try {
      const stack = await mountRegistryStack(join(fixture.base, 'store'), {}, {
        beforeGate: async ctx => {
          await ctx.plugin(SessionProjectionRegistry)
          await ctx.plugin(Sessions)
          await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace })
          await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
          await ctx.plugin(MultiRootSandboxProvider, {})
        },
      })
      try {
        const ctx = stack.ctx
        ctx.provide('profileContext', {
          name: 'managed-worktree-settings-test',
          dir: join(fixture.base, 'profile'),
          home: fixture.base,
          installAnchor: join(fixture.base, 'install-anchor/package.json'),
        } as never)
        const runtime = must(await getProductionRuntime(ctx))
        const feature = runtime.composition.worktrees
        expect(feature.isEnabled()).toBe(false)
        const installed = installWorktreeSettings(ctx, () => true, () => {})
        expect(feature.isEnabled()).toBe(true)
        await installed.release()
        expect(feature.isEnabled()).toBe(false)
        await disposeProductionRuntime(ctx)
      } finally { await stack.dispose() }
    } finally { fixture.dispose() }
  })
})

describe('trusted Worktree boot', () => {
  it('requires source evidence from the active loader before excluding file rows', () => {
    const row = ManagedWorktreeSettings.createManagedWorktreeLoad().descriptor.row
    const legacy = (data: unknown[]) => ({ cache: { content: JSON.stringify(data), data } })
    const location = { getLocation: () => undefined }
    expect(excludesWorktreeFileSource({}, {}, row)).toBe(false)
    expect(excludesWorktreeFileSource({}, legacy([]), row)).toBe(true)
    expect(excludesWorktreeFileSource({}, legacy([{ ...row, name: 'other' }]), row)).toBe(false)
    expect(excludesWorktreeFileSource({}, legacy([{ id: 'group', name: 'group', group: true, config: [{ ...row, id: 'other' }] }]), row)).toBe(false)
    expect(excludesWorktreeFileSource({}, { ...legacy([]), ...location }, row)).toBe(false)
    expect(excludesWorktreeFileSource({ getLocation: () => ({ line: 1 }) }, location, row)).toBe(false)
    expect(excludesWorktreeFileSource(location, location, row)).toBe(true)
  })

  it.each(['other-first', 'preceding', 'mismatch', 'wrong-anchor', 'ordinary'] as const)(
    'checks the approved layer before flattening (%s)', async variant => {
      const fixture = createFixtureWorkspace('worktree-boot')
      try {
        const load = ManagedWorktreeSettings.createManagedWorktreeLoad()
        expect(load.descriptor).not.toHaveProperty('bind')
        const ctx = await bootJourney(fixture.base, fixture.workspace, {
          ...load.descriptor,
          boot(host, ...args) {
            const readProfilePatches = vi.fn(host.readProfilePatches)
            const boot = vi.fn(host.boot)
            return load.descriptor.boot({ ...host, readProfilePatches, boot }, ...args).then(root => {
              const input = readProfilePatches.mock.results[0]?.value
              expect(readProfilePatches).toHaveBeenCalledTimes(1)
              expect(boot.mock.calls[0]?.[2]).toBe(input)
              return root
            })
          },
        }, variant)
        try {
          const owner = load.prepare(ctx)
          try {
            owner.activate()
            const settings = productionWorktreeSettings(ctx)
            if (variant !== 'other-first') await setWorktrees(ctx, true)
            if (variant !== 'ordinary' && variant !== 'preceding') {
              expect(settings.enabled()).toBe(false)
              return
            }
            expect(settings.enabled()).toBe(true)
            const rows = ctx.loader.resolve('include').options.config.patches[0].insert
            rows[rows.length - 1] = { ...rows[rows.length - 1] }
            expect(settings.enabled()).toBe(true)
            const changed = vi.fn()
            const stop = settings.subscribe(changed)
            try {
              rows.reverse()
              expect(settings.enabled()).toBe(false)
              expect(changed).toHaveBeenCalledTimes(1)
              rows.reverse()
              expect(settings.enabled()).toBe(false)
            } finally { stop() }
          } finally { owner.release() }
        } finally { await ctx.fiber.dispose() }
      } finally { fixture.dispose() }
    })
})

describe('managed Worktree source offsets', () => {
  it.each(['tree', 'merged', 'duplicate', 'release'] as const)(
    'keeps unrelated root and surrounding bundle rows separate (%s)', async variant => {
      const fixture = createFixtureWorkspace('worktree-offsets')
      const load = ManagedWorktreeSettings.createManagedWorktreeLoad()
      try {
        const ctx = await bootJourney(fixture.base, fixture.workspace, {
          ...load.descriptor,
          boot(host, profile, approved, prepare) {
            const { dir, name } = profile
            const unrelated = (id: string) => ({ id, name: 'cordis:unrelated' })
            writeFileSync(join(dir, 'cordis.yml'), JSON.stringify([unrelated('root-only')]))
            const startedBundles = [...profile.startedBundles, 'after-fixture']
            host.writeProfileBundles(dir, host.readProfileManifest(name, dir), startedBundles)
            const after = join(dir, 'node_modules/after-fixture')
            mkdirSync(after, { recursive: true })
            writeFileSync(join(after, 'package.json'), JSON.stringify({
              name: 'after-fixture', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
            }))
            for (const [bundle, id] of [['other-fixture', 'before'], ['after-fixture', 'after']] as const) {
              writeFileSync(join(dir, 'node_modules', bundle, 'cordis.patch.yml'),
                JSON.stringify([{ insert: [unrelated(id)] }]))
            }
            Object.assign(profile, { startedBundles })
            return load.descriptor.boot(host, profile, approved, async root => {
              await prepare(root)
              root.loader.builtins.unrelated = { apply() {} }
            })
          },
        }, 'preceding')
        try {
          const owner = load.prepare(ctx)
          const settings = productionWorktreeSettings(ctx)
          try {
            owner.activate()
            expect(settings.enabled()).toBe(false)
            await setWorktrees(ctx, true)
            const include = ctx.loader.resolve('include')
            const config = include.options.config
            config.patches = structuredClone(config.patches)
            const merged = config.patches[0].insert
            const tree = include.subtree.root.data
            const ids = (rows: { id: string }[]) => rows.map(row => row.id)
            expect(ids(merged)).toEqual(['before', 'config-editor', 'settings', load.descriptor.row.id, 'after'])
            expect(ids(tree)).toEqual(['root-only', ...ids(merged)])
            expect(settings.enabled()).toBe(true)
            const changed = vi.fn()
            const stop = settings.subscribe(changed)
            try {
              const rows = variant === 'tree' ? tree : merged
              if (variant === 'release') owner.release()
              else if (variant === 'duplicate') rows.push({ ...load.descriptor.row })
              else rows.unshift({ id: 'shift', name: 'cordis:unrelated' })
              expect(settings.enabled()).toBe(false)
              expect(changed).toHaveBeenCalledTimes(1)
              if (variant === 'duplicate') rows.pop()
              else if (variant !== 'release') rows.shift()
              expect(settings.enabled()).toBe(false)
            } finally { stop() }
          } finally { owner.release() }
        } finally { await ctx.fiber.dispose() }
      } finally { fixture.dispose() }
    })
})
