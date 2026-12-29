/** Trusted load callback consumes the private launch descriptor in a temporary Profile. */
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import Commands from '@deepseek-ai/dsh-commands'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import Settings from '@deepseek-ai/dsh-settings'
import * as host from '@deepseek-ai/dsh-app-boot'
import { SessionStore, createTestSession } from './session.ts'
import { mountCompat } from './compat.ts'
import { installToolExecutor } from './tool-executor.ts'
import { ensureWindowsUserOwner } from './windows.ts'
import Scope from '../../src/scope.ts'
import { installedAuthority } from '../../src/production/installed-authority.ts'
import { getProductionRuntime } from '../../src/production/runtime.ts'
import {
  installWorktreeSettings,
  productionWorktreeSettings,
  worktreeSettingsInstalled,
} from '../../src/compat/worktree-settings.ts'
import { serveInheritedHost, serveInheritedNative } from '../../src/production/launcher.ts'

const base = process.argv[2]!
const variant = process.argv[3] ?? 'wset-native'
const restarted = variant === 'wset-native' && existsSync(join(base, 'wset-released-native'))
const label = (mode: string) => restarted ? 'successor' : mode
const primary = join(base, 'primary')
const linked = existsSync(join(base, 'linked')) ? realpathSync(join(base, 'linked')) : ''
const wrongSource = variant.startsWith('wset-source-')
const withRow = variant !== 'wset-native-seam' && (!wrongSource || variant === 'wset-source-unbound')
const foreign = variant === 'wset-native-foreign'
const withSettings = !['wset-native-missing'].includes(variant)

ensureWindowsUserOwner()
if (process.platform === 'darwin') {
  process.env.TMPDIR = join(base, 'scratch')
  mkdirSync(process.env.TMPDIR, { mode: 0o700, recursive: true })
}

const settingsRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-app-boot/package.json'))
let ConfigEditor: { apply?: unknown } | undefined
try {
  ConfigEditor = (await import(pathToFileURL(settingsRequire.resolve('@deepseek-ai/dsh-config-editor')).href)).default
} catch { /* Older Settings hosts expose no config-editor entry. */ }
type Descriptor = Parameters<Parameters<typeof serveInheritedHost>[0]>[1]

const budget = () => ({ signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 })
const marker = (name: string, content = 'yes') => writeFileSync(join(base, name), content, { flag: 'wx' })

async function buildWorld(mode: 'native' | 'enhanced', descriptor: Descriptor) {
  const enhanced = mode === 'enhanced'
  // The profile directory IS the plan's `dir` (the primary root): the inherited
  // authority keys the Profile identity on it and the loader resolves the
  // bundle's `include` under it, so the two cannot diverge.
  const bundle = join(primary, 'node_modules/wset-fixture')
  host.initProfile(primary, variant === 'wset-source-bundle' ? ['wset-fixture', 'other-fixture'] : ['wset-fixture'])
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(base, 'package.json'), '{"name":"wset-test-home"}')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({
    name: 'wset-fixture', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  const insert: Array<{ id: string; name: string }> = []
  if (withSettings && ConfigEditor !== undefined) insert.push({ id: 'config-editor', name: 'cordis:editor' })
  if (withSettings) insert.push({ id: 'settings', name: 'cordis:settings' })
  if (withRow) insert.push(foreign || !withSettings
    ? Object.assign({}, descriptor.row, { config: { enabled: true } })
    : descriptor.row)
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert }]))
  const substitute = { ...descriptor.row, config: { enabled: true } }
  writeFileSync(join(primary, 'cordis.yml'), JSON.stringify(variant === 'wset-source-root' ? [substitute] : []))
  if (variant === 'wset-source-bundle') {
    const other = join(primary, 'node_modules/other-fixture')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'package.json'), JSON.stringify({
      name: 'other-fixture', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
    }))
    writeFileSync(join(other, 'cordis.patch.yml'), JSON.stringify([{ insert: [substitute] }]))
  }
  const profile = {
    name: 'wset', dir: primary, home: base, startedBundles: variant === 'wset-source-bundle' ? ['wset-fixture', 'other-fixture'] : ['wset-fixture'],
    patchPath: join(primary, 'cordis.patch.yml'), installAnchor: join(base, 'package.json'),
    cwd: base, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  let session: { id: string; header: { cwd: string } } = { id: 'session-live', header: { cwd: primary } }
  const ctx = await descriptor.boot(host, profile, variant === 'wset-source-unbound' ? undefined : {
    dir: primary, installAnchor: join(base, 'package.json'), packageName: 'wset-fixture',
    packageDir: bundle, patchPath: join(bundle, 'cordis.patch.yml'), insert: wrongSource ? [...insert, descriptor.row] : insert,
  }, async ctx => {
    ctx.provide('profileContext', profile as never)
    ctx.provide('appReady', { onReady: (callback: () => void) => { callback(); return () => {} } } as never)
    Object.assign(ctx.loader.builtins, { settings: Settings, ...descriptor.builtins,
      ...(ConfigEditor !== undefined && { editor: ConfigEditor }) })
    if (foreign) {
      const key = 'managed-worktree-settings'
      ctx.loader.builtins[key] = { ...descriptor.builtins[key], apply() {} }
    }
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: primary })
    if (!enhanced) {
      const { SandboxedFileSystem } = await import('@deepseek-ai/dsh-fs-sandbox')
      const { LocalSandboxProvider } = await import('@deepseek-ai/dsh-sandbox-local')
      await ctx.plugin(SandboxedFileSystem, { cwd: primary })
      await ctx.plugin(LocalSandboxProvider, {})
    }
    await ctx.plugin(SessionStore)
    session = createTestSession(ctx, 'session-live' as never, { meta: { cwd: primary } }) as never
    await mountCompat(ctx)
    await ctx.plugin(Scope)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { get: () => primary, ensure: async () => primary } as never)
    await ctx.plugin(Commands)
  })
  const conflict = variant === 'wset-native-before' ? installWorktreeSettings(ctx, () => true, () => {}) : undefined
  return {
    conflict,
    ctx,
    session,
    descriptor,
    async dispose() {
      await ctx.fiber.dispose()
    },
  }
}

function must<T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

type OriginResult = { ok: true; value: unknown } | { ok: false; error: { code: string } }

async function exercise(world: Awaited<ReturnType<typeof buildWorld>>, mode: 'native' | 'enhanced', originOf: (id: string) => OriginResult) {
  const { ctx } = world
  const mark = (name: string) => marker(`wset-${name}-${label(mode)}`)
  const settings = ctx.get('settings') as { mutate(ns: string, ops: readonly unknown[], rev?: number): Promise<void>; describe(): readonly { ns: string }[] } | undefined
  const origin = originOf(world.session.id)
  if (!origin.ok) throw new Error('missing supervised worktree origin')
  const discover = installedAuthority(ctx)!.management?.discoverWorktrees
  if (!discover) throw new Error('managed worktree discovery is not installed')
  if (wrongSource) {
    if (variant === 'wset-source-unbound') {
      await settings?.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: true }])
    }
    if (!settings?.describe().some(row => row.ns === 'multi-root-worktrees')) throw new Error('substitute missing')
    if (productionWorktreeSettings(ctx).enabled()) throw new Error('untrusted source enabled')
    const denied = await discover(origin.value as never, budget())
    if (denied.ok || denied.error.code !== 'worktree/not-enabled') throw new Error('untrusted discovery')
    mark('source-off')
    return
  }
  if (worktreeSettingsInstalled(ctx) !== (withRow && withSettings && !foreign)) throw new Error('unexpected switch binding')
  mark('installed')
  const hasLinked = (result: Awaited<ReturnType<typeof discover>>) =>
    result.ok && result.value.some(candidate => candidate.kind === 'B' &&
      candidate.canonical === linked && candidate.proof.length !== 0)
  const enabled = () => productionWorktreeSettings(ctx).enabled()

  if (world.conflict) {
    const result = await discover(origin.value as never, budget())
    if (hasLinked(result)) throw new Error('foreign true served real B despite default-off managed row')
    if (enabled() || result.ok || result.error.code !== 'worktree/not-enabled') throw new Error('conflict not closed')
    mark('conflict-off')
    return
  }
  if (variant === 'wset-native-missing') {
    if (settings !== undefined) throw new Error('a Settings service leaked into the missing-settings world')
    if (enabled() !== false) throw new Error('missing Settings service enabled the switch')
    const refused = await discover(origin.value as never, budget())
    if (refused.ok || refused.error.code !== 'worktree/not-enabled') throw new Error('missing-settings discovery was served')
    mark('missing-off')
    return
  }
  if (!settings) throw new Error('the Settings service is not mounted')

  if (foreign) {
    if (!settings.describe().some(row => row.ns === 'multi-root-worktrees')) throw new Error('foreign row missing')
    const refused = await discover(origin.value as never, budget())
    if (enabled() || refused.ok || refused.error.code !== 'worktree/not-enabled') throw new Error('foreign row accepted')
    mark('foreign-off')
    return
  }

  if (variant === 'wset-native-seam') {
    // Supplying a module without its include entry must leave discovery off.
    if (settings.describe().some(row => row.ns === 'multi-root-worktrees')) {
      throw new Error('a settings document appeared without a loader row')
    }
    let blocked = false
    try {
      await settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: true }])
    } catch { blocked = true }
    if (!blocked) throw new Error('a plugin mount exposed a writable settings document')
    mark('seam-blocked')
    if (enabled() !== false) throw new Error('the seam-only switch enabled itself')
    const refused = await discover(origin.value as never, budget())
    if (refused.ok || refused.error.code !== 'worktree/not-enabled') throw new Error('seam-only discovery was served')
    mark('seam-off')
    return
  }

  // Default off: loader row present, switch not yet persisted true. The
  // Enhanced successor instead inherits the Native child's persisted `true`,
  // which is the whole point of the cross-mode lifecycle check.
  const persistedOn = restarted || variant === 'wset-enhanced' && mode === 'enhanced'
  if (persistedOn) {
    if (enabled() !== true) throw new Error('the persisted switch did not carry into the Enhanced world')
    if (!hasLinked(await discover(origin.value as never, budget()))) {
      throw new Error('the Enhanced world did not inherit supervised worktree discovery')
    }
    mark('persisted')
    await settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: false }])
    const denied = await discover(origin.value as never, budget())
    if (denied.ok || denied.error.code !== 'worktree/not-enabled') throw new Error('a disabled switch still served discovery')
    mark('disabled')
    await settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: true }])
    if (!hasLinked(await discover(origin.value as never, budget()))) throw new Error('worktree discovery did not resume after rotation')
    mark('rotated')
    await (await ctx.plugin(world.descriptor.builtins['managed-worktree-settings'])).dispose()
    if (!worktreeSettingsInstalled(ctx)) throw new Error('a duplicate mount dropped the switch')
    if (!hasLinked(await discover(origin.value as never, budget()))) throw new Error('a duplicate mount clobbered the live switch')
    mark('duplicate')
    return
  }
  if (enabled() !== false) throw new Error('the managed switch defaulted on')
  const disabled = await discover(origin.value as never, budget())
  if (disabled.ok || disabled.error.code !== (variant === 'wset-native-nocap' ? 'capability-condition-unavailable' : 'worktree/not-enabled')) {
    throw new Error('disabled worktree discovery was served: ' + (disabled.ok ? 'ok' : disabled.error.code))
  }
  mark('default-off')

  // Persisted true -> live enable.
  await settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: true }])
  if (enabled() !== true) throw new Error('persisted true did not reach the switch')
  const runtime = must(await getProductionRuntime(ctx))
  if (runtime.composition.worktrees.isEnabled() !== true) throw new Error('persisted true did not reach the feature')
  if (variant === 'wset-native-nocap') {
    const refused = await discover(origin.value as never, budget())
    if (refused.ok || refused.error.code !== 'capability-condition-unavailable') {
      throw new Error('missing worktree capability was served by the enabled switch')
    }
    mark('nocap-denied')
    return
  }
  if (!hasLinked(await discover(origin.value as never, budget()))) {
    throw new Error('supervised worktree discovery did not return the real B proof')
  }
  mark('enabled')

  const held = discover.captureEnabled()
  if (!held?.()) throw new Error('no live switch epoch')
  if (variant === 'wset-native-after' || variant.startsWith('wset-drop-')) {
    const pending = discover(origin.value as never, budget())
    if (variant === 'wset-drop-silent') {
      const config = ctx.get('loader').resolve('include').options.config
      const saved = config.patches
      config.patches = []
      try {
        if ((await pending).ok || held() || enabled()) throw new Error('silent include loss admitted discovery')
      } finally { config.patches = saved }
    } else if (variant === 'wset-native-after') {
      world.conflict = installWorktreeSettings(ctx, () => true, () => {})
    } else {
      const id = variant.slice('wset-drop-'.length)
      const entry = ctx.get('configEditor').entries().find((row: { options: { id: string } }) => row.options.id === id)
      if (!entry?.fiber) throw new Error('missing disposable entry')
      await entry.fiber.dispose()
      if (id === 'settings') ctx.provide('settings', { configure: () => () => {} } as never)
      if (id === 'config-editor') ctx.provide('configEditor', { entries: () => [] } as never)
    }
    if (runtime.composition.worktrees.isEnabled()) throw new Error('withdrawal notification was not synchronous')
    if ((await pending).ok || held() || enabled()) {
      throw new Error('withdrawal did not invalidate in-flight discovery')
    }
    const refused = await discover(origin.value as never, budget())
    if (refused.ok) throw new Error('retired switch resumed')
    mark('invalidated')
    return
  }

  // Persisted false -> disable.
  await settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: false }])
  const denied = await discover(origin.value as never, budget())
  if (denied.ok || denied.error.code !== 'worktree/not-enabled') throw new Error('a disabled switch still served discovery')
  mark('disabled')

  // Rotate back -> enable again.
  await settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: true }])
  if (!hasLinked(await discover(origin.value as never, budget()))) throw new Error('worktree discovery did not resume after rotation')
  if (held()) throw new Error('a prior epoch revived')
  mark('rotated')

  // A duplicate mount must not clobber the loader row's live read.
  await (await ctx.plugin(world.descriptor.builtins['managed-worktree-settings'])).dispose()
  if (!worktreeSettingsInstalled(ctx)) throw new Error('a duplicate mount dropped the switch')
  if (!hasLinked(await discover(origin.value as never, budget()))) throw new Error('a duplicate mount clobbered the live switch')
  mark('duplicate')
}

const load: Parameters<typeof serveInheritedHost>[0] = async (mode, descriptor) => {
  try {
    const world = await buildWorld(mode, descriptor)
    writeFileSync(join(base, `wset-world-${label(mode)}`), 'yes', { flag: 'wx' })
    return {
      ctx: world.ctx,
      legacyRoot: join(base, 'legacy'),
      async start(host: unknown, originOf: (id: string) => OriginResult, _files: unknown, _skills: unknown) {
        void host
        try {
          await exercise(world, mode, originOf)
        } catch (error) {
          writeFileSync(join(base, `wset-ready-failure-${label(mode)}`), String((error as Error).stack ?? error), { flag: 'wx' })
          throw error
        }
        writeFileSync(join(primary, 'dispatch.txt'), 'isolated')
      },
      async release() {
        if (world.conflict) {
          if (!worktreeSettingsInstalled(world.ctx) || world.conflict.read() !== true) throw new Error('foreign binding removed')
          await world.conflict.release()
        }
        if (worktreeSettingsInstalled(world.ctx)) throw new Error('managed switch survived release')
        await world.dispose()
        marker('wset-released-' + label(mode))
      },
    }
  } catch (error) {
    writeFileSync(join(base, `wset-child-error-${mode}`), String((error as Error).stack ?? error))
    throw error
  }
}
if (variant === 'wset-native') await serveInheritedNative(descriptor => load('native', descriptor))
else await serveInheritedHost(load)
