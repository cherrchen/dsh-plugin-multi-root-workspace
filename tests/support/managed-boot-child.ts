import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire, registerHooks } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { symbols } from '@deepseek-ai/cordis'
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
let cwd = dir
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
const [packed, expected] = process.argv.slice(variant === 'grant-restart' ? 5 : 4)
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
type Panel = (endpoint: string, payload: unknown, signal: AbortSignal) =>
  Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string } }>
const panels = new Map<string, Panel>()
let active: object | undefined
const [, targetMode, stage, field] = /^approval-(native|enhanced)-(prepare|live|current)-(patch|home|append|content)$/.exec(variant ?? '') ?? []
let changeApproval: (() => () => void) | undefined
let duringCurrent = false
let restoreApproval: (() => void) | undefined
let session: ReturnType<typeof createTestSession>
let record: ReceiptLookup | undefined
const deployment: Parameters<typeof launcher.serveInstalledHost>[0] = {
  host, settings, editor,
  approve(binding) {
    if (loaded) writeFileSync(join(base, 'loaded-' + binding.mode), loaded, { flag: 'wx' })
    if (variant === 'missing') return undefined
    active = binding
    const targeted = binding.mode === targetMode
    const overlays: ReturnType<typeof host.readProfilePatches> = []
    const overlayPaths: string[] = []
    const parsed = host.getDshRuntimeVersion() === '0.2.2-rc.5'
    const emptyPath = join(base, 'empty.yml')
    if (targeted && (field === 'append' || field === 'content')) {
      writeFileSync(emptyPath, '[]')
      if (field === 'content') {
        if (parsed) overlays.push({ insert: [] })
        else overlayPaths.push(emptyPath)
      }
    }
    const approval = {
      profile: { name: 'managed', dir, home: base, startedBundles, patchPath: join(dir, 'cordis.patch.yml'),
        installAnchor, cwd: base, overlays, overlayPaths, telemetryDisabledEnv: undefined },
      approved: { dir, installAnchor, packageName, packageDir, patchPath: variant === 'foreign' ? installAnchor : patchPath },
      legacyRoot: join(base, 'legacy'),
    }
    if (targeted) changeApproval = () => {
      const { profile, approved } = approval
      writeFileSync(join(base, 'approval-changed'), host.getDshRuntimeVersion(), { flag: 'wx' })
      if (field === 'patch') {
        approved.patchPath = installAnchor
        return () => { approved.patchPath = patchPath }
      }
      if (field === 'home') {
        profile.home = dir
        return () => { profile.home = base }
      }
      if (field === 'append') {
        if (parsed) overlays.push({ insert: [] })
        else overlayPaths.push(emptyPath)
        return () => { overlays.length = overlayPaths.length = 0 }
      }
      if (parsed) {
        const insert = overlays[0]!.insert!
        insert.push({ id: 'changed', name: 'cordis:settings' })
        return () => { insert.pop() }
      }
      overlayPaths[0] = patchPath
      return () => { overlayPaths[0] = emptyPath }
    }
    return approval
  },
  current(binding) {
    if (duringCurrent) {
      duringCurrent = false
      restoreApproval = changeApproval!()
    } else if (changeApproval && existsSync(join(base, 'approval-changed'))) {
      writeFileSync(join(base, 'rechecked-changed'), 'yes')
    }
    return binding === active
  },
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
    ctx.provide('workingDirectory', { get: () => cwd, ensure: async () => cwd } as never)
    await ctx.plugin(Commands)
    if (stage === 'prepare') changeApproval?.()
    if (variant === 'grant-restart') {
      // Capture the installed handler without starting a Web server.
      ctx.provide('webServer', {} as never)
      ctx.provide('connection', { rpc: { handle(key: string, handler: Panel) {
        panels.set(key, handler)
        return () => panels.delete(key)
      } } } as never)
    }
  },
  async start(ctx, binding, managed, originOf) {
    writeFileSync(join(base, 'entered-' + binding.mode), 'yes')
    if (variant === 'start-failure') throw new Error('start failed')
    const execute = async (name: string, args: unknown) => await executeTool(ctx, {
      callId: randomUUID(), name, args, agent: { session } as never, signal: AbortSignal.timeout(20_000),
    }) as { isError?: boolean; error?: { message?: string } }
    if (variant?.startsWith('file-')) {
      const { checkManagedFileDispatch } = await import('./managed-file-dispatch.ts')
      await checkManagedFileDispatch(ctx, session, base, binding.mode, variant, execute)
    }
    const withdraw = variant === 'revoked' || (changeApproval && stage !== 'prepare')
    if (withdraw || variant === 'success' || variant === 'grant-restart') {
      await ctx.plugin(await import(pathToFileURL(fromHost.resolve('@deepseek-ai/dsh-tool-fs')).href) as never, {
        write: true, read: false, readImage: false, edit: false, applyPatch: false,
      } as never)
      if (variant === 'grant-restart') {
        const command = async (input: string) => (await ctx.commands.execute({ session } as never,
          '/workspace-folders ' + input, [], AbortSignal.timeout(20_000)))?.result
        const extra = process.argv[4]!
        const { assertOutsideTempGrants } = await import('./temp-workspace.ts')
        assertOutsideTempGrants(extra)
        const write = (root: string, name: string) => execute('write', { file_path: join(root, name), content: binding.mode })
        const mark = (step: string) => writeFileSync(join(base, 'grant-step'), step)
        const { PANEL_CHANNEL, parseRootsView, parseRevealedView } = await import('../../src/contract.ts')
        const list = (fields: object) => panels.get(PANEL_CHANNEL)!('list', fields, AbortSignal.timeout(20_000))
        const sessionId = session.id
        mark('list arguments')
        for (const fields of [{ sessionId: '' }, { sessionId, primaryRoot: extra },
          { sessionId, store: extra }, { sessionId, storePath: extra }, { sessionId, effectiveCwd: extra },
          { sessionId, hostRun: extra }, { sessionId, origin: extra }]) {
          const result = await list(fields)
          if (result.ok || result.error.code !== 'invalid-arguments' || JSON.stringify(result).includes(extra)) {
            throw new Error('unexpected list result')
          }
        }
        const memberFile = join(base, 'grant-member')
        let member = binding.mode === 'enhanced' ? readFileSync(memberFile, 'utf8') : undefined
        const projection = async (access: 'read-write' | 'read-only' | 'empty', writable: boolean,
          state: 'available' | 'missing' | 'redirected' | 'invalid' = 'available') => {
          mark('panel ' + access + ' ' + state + ' ' + writable)
          // Exercise each entry as the first reader after a physical change.
          const commandFirst = state === 'redirected'
          const first = commandFirst ? await command('list') : undefined
          const answer = await list({ sessionId })
          if (!answer.ok || parseRevealedView(answer.value).ok) throw new Error('wrong panel response')
          const view = parseRootsView(answer.value)
          if (!view.ok || view.value.primaryRoot !== dir || view.value.effectiveCwd !== cwd) throw new Error('wrong primary')
          const { count, roots } = view.value
          mark('command ' + access + ' ' + state + ' ' + writable)
          const cli = commandFirst ? first : await command('list')
          if (cli?.kind !== 'success' || typeof cli.text !== 'string' || !cli.text.startsWith('Workspace root: ' + dir + '\n')) {
            throw new Error('wrong list')
          }
          if (access === 'empty') {
            if (count || roots.length || !cli.text.includes('No additional roots. Use /workspace-folders add <absolute path>.')) {
              throw new Error('wrong empty state')
            }
            return
          }
          const row = roots[0]
          mark('panel grant ' + access + ' ' + state + ' observed ' + row?.state)
          if (count !== 1 || roots.length !== 1 || row?.ordinal !== 1 || row.path !== extra ||
            row.state !== state || row.access !== access ||
            row.effectiveAccess !== (writable ? 'read-write' : 'unavailable')) throw new Error('wrong panel grant')
          if (member === undefined) {
            member = row.id
            writeFileSync(memberFile, member, { flag: 'wx', mode: 0o600 })
          }
          mark('member ' + access + ' ' + state)
          if (row.id !== member) throw new Error('member changed')
          const mode = binding.mode === 'native' ? 'Native' : 'Enhanced'
          mark('command grant ' + access + ' ' + state)
          if (!cli.text.includes(`1 ${extra} (${access}, ${state}) — ${mode} write ${writable ? 'available' : 'unavailable'};`)) {
            throw new Error('wrong command grant')
          }
        }
        const refused = async (name: string, reason: string) => {
          mark(name)
          const result = await write(extra, name)
          if (!result.isError || result.error?.message !== reason || existsSync(join(extra, name))) {
            throw new Error('unexpected write result')
          }
        }
        if (binding.mode === 'native') {
          await projection('empty', false)
          mark('add')
          if ((await command('add "' + extra + '" --read-write'))?.kind !== 'success') throw new Error('add failed')
        } else {
          await projection('read-write', false)
          await refused('before', 'restore-required')
          mark('cancel')
          if ((await command('restore 1'))?.kind !== 'error') throw new Error('expected cancellation')
          await projection('read-write', false)
          await refused('cancelled', 'restore-required')
          mark('restore')
          if ((await command('restore 1'))?.kind !== 'success') throw new Error('restore failed')
        }
        // Moving the execution base preserves the session key and stored grant,
        // but this managed tool contract requires the original cwd for writes.
        cwd = join(dir, 'child-' + binding.mode)
        mkdirSync(cwd, { mode: 0o700 })
        await projection('read-write', false)
        await refused('moved-' + binding.mode, 'native-contract-unsupported')
        cwd = dir
        await projection('read-write', true)
        mark('write-' + binding.mode)
        if ((await write(extra, binding.mode)).isError) throw new Error('granted write failed')
        if (binding.mode === 'enhanced') {
          mark('downgrade')
          if ((await command('access 1 read-only'))?.kind !== 'success') throw new Error('downgrade failed')
          await projection('read-only', false)
          await refused('withdrawn', 'admission-denied')
          // A list is itself a refresh. Moving the original away and placing
          // a different directory at its spelling must not rebind the row.
          const away = extra + '-away'
          renameSync(extra, away)
          try {
            await projection('read-only', false, 'missing')
            mkdirSync(extra, { mode: 0o700 })
            try { await projection('read-only', false, 'redirected') } finally { rmdirSync(extra) }
          } finally { renameSync(away, extra) }
          // NTFS rename changes the USN even for the original FileId. The
          // managed view projects withheld identity evidence as invalid.
          await projection('read-only', false, process.platform === 'win32' ? 'invalid' : 'available')
          await refused('restored-read-only', 'admission-denied')
          mark('control')
          if ((await write(dir, 'control')).isError) throw new Error('primary write failed')
        }
        mark('done-' + binding.mode)
      }
    }
    if (variant === 'revoked' || variant === 'success') {
      const target = join(dir, 'write-' + binding.mode)
      const result = await execute('write', { file_path: target, content: binding.mode })
      if (result.isError || readFileSync(target, 'utf8') !== binding.mode) throw new Error('write control failed')
      // Real DSH dispatch, fixture tool bodies. A matching name alone must never reach a process.
      for (const name of ['bash', 'pwsh', 'terminal_open', 'terminal_send']) {
        let entered = false
        const unregister = ctx.tools.register({
          name, description: 'Observe dispatch', parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'object', properties: {} }, render: () => name },
          async execute() { entered = true; return {} },
        } as never)
        try {
          const denied = await execute(name, {})
          if (entered || !denied.isError || !JSON.stringify(denied).includes('native-contract-unsupported')) {
            throw new Error('unverified process dispatch')
          }
        } finally { unregister() }
      }
    }
    if ((variant === 'success' || variant === 'revoked') && process.platform === 'darwin' &&
      fromHost('@deepseek-ai/dsh/package.json').version === '0.2.3-alpha.4') {
      await ctx.plugin(fromHost('@deepseek-ai/dsh-subprocess-local').default, {})
      await ctx.plugin(fromHost('@deepseek-ai/dsh-shell-env'), { dshHome: base })
      await ctx.plugin(fromHost('@deepseek-ai/dsh-bash-sandbox').default, {})
      await ctx.plugin(fromHost('@deepseek-ai/dsh-tool-bash'), { enableRunInBackground: false })
      const command = 'printf ' + binding.mode + ' > bash-' + binding.mode
      const run = await execute('bash', { command, description: 'Check the workspace' })
      if (variant === 'revoked') {
        if (!run.isError || existsSync(join(dir, 'bash-' + binding.mode))) throw new Error('missing process proof')
      } else {
        if (run.isError || readFileSync(join(dir, 'bash-' + binding.mode), 'utf8') !== binding.mode) {
          throw new Error('foreground launch failed')
        }
        const outside = await execute('bash', { command: 'printf denied > ../denied-' + binding.mode + ' || printf confined',
          description: 'Check the sandbox' })
        if (outside.isError || !JSON.stringify(outside).includes('confined') ||
          existsSync(join(base, 'denied-' + binding.mode))) throw new Error('sandbox failed')
        const invalid = 'printf invalid > blocked'
        const blocked = await execute('bash', { command: invalid, description: 'No background jobs', run_in_background: true })
        if (!blocked.isError || existsSync(join(dir, 'blocked'))) throw new Error('background launch')
        // Hold only delivery, after the real foreground effect. The timer
        // cannot keep the process alive on its own. Teardown must join DSH.
        const waiting = Promise.withResolvers<void>()
        let settled = false
        ctx.on('tools/execute', async (exec, next) => {
          const result = await next()
          if (exec.name === 'bash') {
            waiting.resolve()
            await new Promise<void>(resolve => {
              const timer = setInterval(() => {
                if (managed.currentState().ready) return
                clearInterval(timer)
                resolve()
              }, 25)
              timer.unref()
            })
          }
          return result
        }, { global: true })
        const delivery = execute('bash', {
          command: 'printf ' + binding.mode + ' > pending-' + binding.mode, description: 'Wait for retirement',
        }).then(() => { settled = true })
        await Promise.race([waiting.promise, delivery])
        if (settled || readFileSync(join(dir, 'pending-' + binding.mode), 'utf8') !== binding.mode) {
          throw new Error('expected a pending foreground result')
        }
        const runtime = ctx.get('subprocess') as object
        const service = Reflect.get(runtime, symbols.original) ?? runtime
        let entered = false
        const replacement = () => { entered = true; throw new Error('foreign spawn') }
        const previous = service.spawn
        Object.defineProperty(service, 'spawn', { configurable: true, value: replacement })
        let refused = false
        try { previous.call(service, {}) } catch (error) {
          refused = error instanceof Error && error.message === 'stale-authorization'
        }
        if (!refused) throw new Error('detached process wrapper')
        const replaced = await execute('bash', { command: invalid, description: 'Reject a changed service' })
        if (entered || !replaced.isError || existsSync(join(dir, 'blocked'))) throw new Error('changed process service')
        void ctx.effect(function* () {
          yield () => {
            if (settled) writeFileSync(join(base, 'drained-' + binding.mode), 'yes', { flag: 'wx' })
            if (service.spawn === replacement) writeFileSync(join(base, 'preserved-' + binding.mode), 'yes', { flag: 'wx' })
          }
        }, 'verify process method ownership after Host cleanup')
      }
    }
    if (withdraw) {
      if (!managed.currentState().ready) throw new Error('missing deployment control')
      if (stage === 'current') duringCurrent = true
      else restoreApproval = changeApproval?.()
      if (variant === 'revoked') active = undefined
      if (managed.currentState().ready) throw new Error('deployment withdrawal ignored')
      restoreApproval?.()
      active = binding
      if (managed.currentState().ready) throw new Error('retired deployment revived')
      const target = join(dir, 'after-withdrawal')
      const denied = await execute('write', { file_path: target, content: 'unexpected' })
      if (!denied.isError || existsSync(target)) throw new Error('retired deployment dispatched')
      writeFileSync(join(base, 'withdrawn'), 'yes', { flag: 'wx' })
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
if (variant === 'grant-restart') {
  let cancelled = false
  deployment.confirmRoots = async ({ intent, plan, request }) => {
    if (intent.kind === 'restore' && !cancelled) {
      cancelled = true
      writeFileSync(join(base, 'cancelled-restore'), 'yes', { flag: 'wx' })
      return null
    }
    return { id: plan.id, digest: plan.digest, request }
  }
}
if (variant?.startsWith('file-')) {
  deployment.confirmRoots = async ({ plan, request }) => ({ id: plan.id, digest: plan.digest, request })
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
