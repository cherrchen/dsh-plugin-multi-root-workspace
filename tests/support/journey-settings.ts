import type { Context } from '@deepseek-ai/cordis'
import type { serveInheritedNative } from '../../src/production/launcher.ts'
import { mountDshNativeWorld } from './lifecycle-fixtures.ts'
import { mountCompat } from './compat.ts'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import Settings from '@deepseek-ai/dsh-settings'
import * as host from '@deepseek-ai/dsh-app-boot'

export type Descriptor = Parameters<Parameters<typeof serveInheritedNative>[0]>[0]

export async function mountJourney(base: string, primary: string, descriptor: Descriptor) {
  const ctx = await bootJourney(base, primary, descriptor)
  try {
    return await mountDshNativeWorld(primary, { context: ctx })
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

export async function bootJourney(base: string, primary: string, descriptor: Descriptor,
  variant: 'other-first' | 'preceding' | 'mismatch' | 'wrong-anchor' | 'ordinary' = 'ordinary') {
  const settingsRequire = createRequire(realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-settings/package.json')))
  let ConfigEditor: { apply?: unknown } | undefined
  try {
    ConfigEditor = (await import(pathToFileURL(settingsRequire.resolve('@deepseek-ai/dsh-config-editor')).href)).default
  } catch { /* Older Settings hosts expose no config-editor entry. */ }
  // The profile directory IS the plan's `dir` (the primary root): the inherited
  // authority keys the Profile identity on it and the loader resolves the
  // bundle's `include` under it, so the two cannot diverge.
  const bundle = join(primary, 'node_modules/wset-fixture')
  const preceding = variant === 'other-first' || variant === 'preceding'
  const startedBundles = preceding ? ['other-fixture', 'wset-fixture'] : ['wset-fixture']
  host.initProfile(primary, startedBundles)
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(base, 'package.json'), '{"name":"wset-test-home"}')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({
    name: 'wset-fixture', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  const insert: Array<{ id: string; name: string }> = []
  if (ConfigEditor) insert.push({ id: 'config-editor', name: 'cordis:editor' })
  insert.push({ id: 'settings', name: 'cordis:settings' }, descriptor.row)
  if (preceding) {
    const other = join(primary, 'node_modules/other-fixture')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'package.json'), JSON.stringify({
      name: 'other-fixture', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
    }))
    const rows = variant === 'other-first'
      ? [...insert.slice(0, -1), { ...descriptor.row, config: { enabled: true } }] : []
    writeFileSync(join(other, 'cordis.patch.yml'), JSON.stringify([{ insert: rows }]))
  }
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify(variant === 'other-first' ? [] : [{ insert }]))
  if (variant === 'mismatch') insert[0] = { ...insert[0]!, id: 'different' }
  writeFileSync(join(primary, 'cordis.yml'), '[]\n')
  const profile = {
    name: 'wset', dir: primary, home: base, startedBundles,
    patchPath: join(primary, 'cordis.patch.yml'), installAnchor: join(base, 'package.json'),
    cwd: base, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  return descriptor.boot(host, profile, {
    dir: primary, installAnchor: join(base, variant === 'wrong-anchor' ? 'other.json' : 'package.json'), packageName: 'wset-fixture',
    packageDir: bundle, patchPath: join(bundle, 'cordis.patch.yml'), insert,
  }, async ctx => {
    ctx.provide('profileContext', profile as never)
    ctx.provide('appReady', { onReady: (callback: () => void) => { callback(); return () => {} } } as never)
    Object.assign(ctx.loader.builtins, { settings: Settings, ...descriptor.builtins,
      ...(ConfigEditor !== undefined && { editor: ConfigEditor }) })
    await mountCompat(ctx)
  })
}

export async function setWorktrees(ctx: Context, enabled: boolean) {
  await ctx.settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: enabled }])
}
