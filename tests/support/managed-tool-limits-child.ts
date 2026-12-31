import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import * as host from '@deepseek-ai/dsh-app-boot'
import settings from '@deepseek-ai/dsh-settings'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import Commands from '@deepseek-ai/dsh-commands'
import { SessionStore, createTestSession } from './session.ts'
import { executeTool, installToolExecutor } from './tool-executor.ts'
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
const cwd = dir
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
const fromHost = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
const editor = (await import(pathToFileURL(fromBoot.resolve('@deepseek-ai/dsh-config-editor')).href)).default
const launcher: typeof Launcher = await import(new URL('../../lib/authority-launcher.js', import.meta.url).href)
let session: ReturnType<typeof createTestSession>
let active: object | undefined
const toolAccess = variant === 'invalid' || variant === 'lost' ? null : variant === 'none' ? {} : { [variant!]: 'read-only' }
await launcher.serveInstalledHost({
  host, settings, editor,
  approve(binding) {
    active = binding
    return {
      profile: { name: 'managed', dir, home: base, startedBundles, patchPath: join(dir, 'cordis.patch.yml'),
        installAnchor, cwd: base, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined },
      approved: { dir, installAnchor, packageName, packageDir, patchPath },
      legacyRoot: join(base, 'legacy'),
      toolAccess: toolAccess as Record<string, 'read-only'>,
    }
  },
  current(binding) { return active === binding },
  async confirmRoots({ plan, request }) { return { id: plan.id, digest: plan.digest, request } },
  async prepare(ctx) {
    ctx.provide('appReady', { onReady: (fn: () => void) => { fn(); return () => {} } } as never)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: dir })
    await ctx.plugin(SessionStore)
    session = createTestSession(ctx, 'live-session' as never, { meta: { cwd: dir } })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { get: () => cwd, ensure: async () => cwd } as never)
    await ctx.plugin(Commands)
    if (variant === 'changed') {
      Object.assign(toolAccess!, { write: 'read-only' })
      writeFileSync(join(base, 'changed'), 'yes')
    }
  },
  async start(ctx, binding) {
    const execute = async (name: string, args: unknown) => executeTool(ctx, {
      callId: randomUUID(), name, args, agent: { session } as never, signal: AbortSignal.timeout(20_000),
    })
    await ctx.plugin(await import(pathToFileURL(fromHost.resolve('@deepseek-ai/dsh-tool-fs')).href) as never, {
      write: true, read: false, readImage: false, edit: false, applyPatch: false,
    } as never)
    const command = async (input: string) => {
      const result = await ctx.commands.execute({ session } as never,
        '/workspace-folders ' + input, [], AbortSignal.timeout(20_000))
      if (result?.result?.kind !== 'success') throw new Error('grant not confirmed')
    }
    const extra = process.argv[4]!
    const { assertOutsideTempGrants } = await import('./temp-workspace.ts')
    assertOutsideTempGrants(extra)
    const mode = binding.mode
    const shell = process.platform === 'darwin' && host.getDshRuntimeVersion() === '0.2.3-alpha.4'
    if (shell) {
      await ctx.plugin(fromHost('@deepseek-ai/dsh-subprocess-local').default, {})
      await ctx.plugin(fromHost('@deepseek-ai/dsh-shell-env'), { dshHome: base })
      await ctx.plugin(fromHost('@deepseek-ai/dsh-bash-sandbox').default, {})
      await ctx.plugin(fromHost('@deepseek-ai/dsh-tool-bash'), { enableRunInBackground: false })
    }
    const bash = (path: string) => execute('bash', {
      command: "printf ok > '" + path.replaceAll("'", "'\\''") + "'", description: 'Isolated write',
    })
    if (shell && mode === 'native') await bash(join(dir, 'empty'))
    await command(mode === 'native' ? 'add "' + extra + '" --read-write' : 'restore 1')
    const second = join(base, 'second')
    if (mode === 'enhanced' && process.platform === 'darwin') {
      mkdirSync(second, { mode: 0o700 })
      await command('add "' + second + '" --read-write')
    }
    for (const root of [dir, extra]) {
      await execute('write', { file_path: join(root, mode + '-write'), content: mode })
    }
    if (!shell) return
    const checkDenied = async (target: string, expected: string) => {
      const result = await bash(target) as { isError?: boolean; error?: { message?: string } }
      if (!result.isError || result.error?.message !== expected) throw new Error('unexpected Bash denial')
    }
    if (variant === 'lost') {
      active = undefined
      await checkDenied(join(dir, 'withdrawn'), 'invalid-composition')
      writeFileSync(join(base, 'lost-checked'), 'yes')
      return
    }
    for (const root of [dir, extra]) {
      const target = join(root, mode + '-bash')
      if (mode === 'native') await checkDenied(target, 'native-contract-unsupported')
      else await bash(target)
    }
    if (mode === 'native') {
      await command('access 1 read-only')
      await checkDenied(join(extra, 'native-read-only'), 'native-contract-unsupported')
      await command('access 1 read-write')
    }
    await bash(join(base, 'outside'))
    if (mode === 'enhanced') {
      await bash(join(second, 'both'))
      await command('access 1 read-only')
      await bash(join(second, 'mixed'))
      await execute('write', { file_path: join(extra, 'downgraded'), content: mode })
      await execute('write', { file_path: join(second, 'mixed-write'), content: mode })
      await bash(join(extra, mode + '-downgraded'))
      await bash(join(dir, mode + '-after'))
    }
  },
})
