import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire, registerHooks } from 'node:module'
import { createHash } from 'node:crypto'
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
import type { ReceiptLookup } from '../../src/production/managed-change.ts'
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
const packed = process.argv[4]
const expected = process.argv[5]
const entry = packed ? new URL(packed) : new URL('../../lib/authority-launcher.js', import.meta.url)
let loaded: string | undefined
const hooks = packed && registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (url.endsWith('/authority-launcher.js')) {
      if (url !== entry.href || loaded || !result.source) throw new Error('unexpected private launcher')
      loaded = createHash('sha256').update(result.source instanceof ArrayBuffer ? new Uint8Array(result.source) : result.source).digest('hex')
      if (loaded !== expected) throw new Error('unexpected private launcher bytes')
    }
    return result
  },
})
const launcher: typeof Launcher = await import(entry.href)
if (hooks) {
  hooks.deregister()
  if (!loaded) throw new Error('packed launcher was not loaded')
}
let active: object | undefined
let session: ReturnType<typeof createTestSession>
let record: ReceiptLookup | undefined
const deployment: Parameters<typeof launcher.serveInstalledHost>[0] = {
  host, settings, editor,
  approve(binding) {
    if (loaded) writeFileSync(join(base, 'loaded-' + binding.mode), loaded, { flag: 'wx' })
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
    session = createTestSession(ctx, 'live-session' as never, { meta: { cwd: dir } })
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
    if (variant?.startsWith('port-')) {
      const command = async (input: string) => (await ctx.commands.execute({ session } as never,
        '/workspace-folders ' + input, [], AbortSignal.timeout(20_000)))?.result
      const extra = join(base, 'extra')
      mkdirSync(extra)
      const result = await command('add "' + extra + '" --read-only')
      if (['port-approved', 'port-lookup-late', 'port-revision'].includes(variant)) {
        if (result?.kind !== 'success' || !record) throw new Error('missing approval')
        const receipt = await command('receipt ' + record.request)
        if (variant === 'port-lookup-late' || variant === 'port-revision') {
          if (receipt?.kind !== 'error' || !receipt.text.includes('outcome-unknown')) throw new Error('unexpected receipt')
        } else if (receipt?.kind !== 'success' || !receipt.text.includes(record.request + ' committed at revision 1.')) {
          throw new Error('missing receipt')
        }
      } else {
        const code = variant === 'port-absent' ? 'confirmation-required'
          : variant === 'port-swap' || variant === 'port-lost' || variant === 'port-error' ? 'authority-unavailable' : 'cancelled'
        if (result?.kind !== 'error' || !result.text.includes(code)) throw new Error('unexpected decision')
      }
      writeFileSync(join(base, 'checked'), 'yes')
    }
    await ctx.settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: true }])
    writeFileSync(join(base, 'started-' + binding.mode), 'yes', { flag: 'wx' })
  },
}
if (variant?.startsWith('port-') && variant !== 'port-absent') {
  deployment.confirmRoots = async function ({ plan, request, lookup }, signal) {
    if (this !== deployment || signal.aborted) throw new Error('wrong source')
    writeFileSync(join(base, 'reviewed'), 'yes', { flag: 'wx' })
    if (variant === 'port-cancel') return null
    if (variant === 'port-error') throw new Error('interrupted')
    if (variant === 'port-lost') active = undefined
    if (variant === 'port-swap') deployment.confirmRoots = async () => null
    // Invalidate in the microtask between the cloned answer and its consumer.
    if (variant === 'port-late') return {
      get id() { queueMicrotask(() => { active = undefined }); return plan.id },
      digest: plan.digest, request,
    }
    record = lookup
    return { id: plan.id, digest: plan.digest, request: variant === 'port-mismatch' ? plan.id : request }
  }
  deployment.lookupApproved = async function (request, signal) {
    if (this !== deployment || signal.aborted || request !== record?.request) return undefined
    writeFileSync(join(base, 'queried'), 'yes', { flag: 'wx' })
    if (variant === 'port-lookup-late' && record) return {
      ...record, get request() { queueMicrotask(() => { active = undefined }); return request },
    }
    // Same mathematical revision, invalid representation from the index.
    if (variant === 'port-revision') return { ...record, rev: 0 } as unknown as ReceiptLookup
    return record
  }
}
await launcher.serveInstalledHost(deployment)
