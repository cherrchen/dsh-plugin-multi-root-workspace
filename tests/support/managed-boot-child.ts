import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import * as host from '@deepseek-ai/dsh-app-boot'
import settings from '@deepseek-ai/dsh-settings'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import Commands from '@deepseek-ai/dsh-commands'
import { SessionStore, createTestSession } from './session.ts'
import { installToolExecutor } from './tool-executor.ts'
import { ensureWindowsUserOwner } from './windows.ts'
import type * as Launcher from '../../src/production/launcher.ts'

const variant = process.argv[3]
const base = process.argv[2]!
ensureWindowsUserOwner()
if (process.platform === 'darwin') {
  process.env.TMPDIR = join(base, 'scratch')
  mkdirSync(process.env.TMPDIR, { mode: 0o700, recursive: true })
}
const dir = join(base, 'primary')
const packageName = 'managed-settings'
const packageDir = join(dir, 'node_modules', packageName)
const installAnchor = join(base, 'package.json')
const patchPath = join(packageDir, 'cordis.patch.yml')
const startedBundles = [packageName]
host.initProfile(dir, startedBundles)
mkdirSync(packageDir, { recursive: true })
writeFileSync(installAnchor, '{"name":"isolated-home"}')
writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
  name: packageName, version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
}))
writeFileSync(patchPath, JSON.stringify([{ insert: [
  { id: 'config-editor', name: 'cordis:editor' },
  { id: 'settings', name: 'cordis:settings' },
  { id: 'multi-root-worktrees', name: 'cordis:managed-worktree-settings' },
] }]))
writeFileSync(join(dir, 'cordis.yml'), '[]')
const fromBoot = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-app-boot/package.json'))
const editor = (await import(pathToFileURL(fromBoot.resolve('@deepseek-ai/dsh-config-editor')).href)).default
const entry = new URL('../../lib/authority-launcher.js', import.meta.url)
const launcher: typeof Launcher = await import(entry.href)
let active: object | undefined
await launcher.serveInstalledHost({
  host, settings, editor,
  approve(binding) {
    if (variant === 'missing') return undefined
    active = binding
    return {
      profile: { name: 'managed', dir, home: base, startedBundles, patchPath: join(dir, 'cordis.patch.yml'),
        installAnchor, cwd: base, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined },
      approved: { dir, installAnchor, packageName, packageDir, patchPath: variant === 'foreign' ? installAnchor : patchPath },
      legacyRoot: join(base, 'legacy'),
    }
  },
  current: binding => binding === active,
  async prepare(ctx, binding) {
    void ctx.effect(function* () {
      yield () => { writeFileSync(join(base, 'released-' + binding.mode), 'yes', { flag: 'wx' }) }
    }, 'observe disposal')
    if (variant === 'swapped') this.current = () => true
    ctx.provide('appReady', { onReady: (fn: () => void) => { fn(); return () => {} } } as never)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: dir })
    await ctx.plugin(SessionStore)
    createTestSession(ctx, 'live-session' as never, { meta: { cwd: dir } })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { get: () => dir, ensure: async () => dir } as never)
    await ctx.plugin(Commands)
  },
  async start(ctx, binding, managed, originOf) {
    writeFileSync(join(base, 'entered-' + binding.mode), 'yes')
    if (variant === 'start-failure') throw new Error('start failed')
    if (variant === 'revoked') {
      active = undefined
      return
    }
    if (!originOf('live-session').ok) throw new Error('missing session')
    if (Boolean(managed.enhanced) !== (binding.mode === 'enhanced')) throw new Error('wrong mode')
    await ctx.settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: true }])
    writeFileSync(join(base, 'started-' + binding.mode), 'yes', { flag: 'wx' })
  },
})
