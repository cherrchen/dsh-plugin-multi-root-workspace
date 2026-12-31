/** Isolated real DSH services. The supervised plugin owns all admission and dispatch. */
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import type { rootOriginOf } from '../../src/production/root-gate.ts'
import { readInstalledRoots } from '../../src/production/root-gate.ts'
import { changeInstalledRoot, type WorktreeRequest } from '../../src/production/managed-change.ts'
import type { GitWorktreeCandidate } from '@dsh-plugin-multi-root-workspace/adapters/git'
import type { OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import Commands from '@deepseek-ai/dsh-commands'
import { installedAuthority } from '../../src/production/installed-authority.ts'
import { fail, type Invocation } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { ConfirmRoots, ReceiptLookup, LookupApproved } from '../../src/production/managed-change.ts'
import { PANEL_CHANNEL, type RootsView } from '../../src/contract.ts'
import { worktreePromptAnswerSchema, worktreeResolveAnswerSchema } from '../../src/worktrees-contract.ts'
import { primaryKey } from '../../src/roots.ts'
import { readSidecar, SIDECAR_DIRECTORY, writeSidecar } from '../../src/worktrees/sidecar.ts'
import { assertOutsideTempGrants } from './temp-workspace.ts'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { loadRuntimeModule } from '../../scripts/lib/dsh-runtime.mjs'
import { authorityStorePaths, type ManagedHost, type supervisedFiles } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import Scope from '../../src/scope.ts'
import { mountCompat } from './compat.ts'
import { mountDshNativeWorld } from './lifecycle-fixtures.ts'
import { checkWriteParents, checkEdits, checkNativePatch } from './write-parents.ts'
import { exerciseSupervisedFiles } from './supervised-files.ts'
import type { Descriptor } from './journey-settings.ts'
import { executeTool, installToolExecutor } from './tool-executor.ts'

export async function inheritedNativeFixture(base: string, descriptor?: Descriptor) {
  const mode = process.env.DSH_WORKTREE_TRACE
  const trace = process.argv[5] === 'native-worktree' && (mode === 'time' || mode === 'counts' || mode === 'sites')
    ? await import('./native-worktree-trace.ts').then(m => m.startWorktreeTrace(mode)).catch(() => undefined)
    : undefined
  // The supervisor inherits stderr. Emit each checkpoint before the next await,
  // even when the child never reaches Ready. Child time includes module loading.
  const markWorktree = (step: string) => {
    if (process.argv[5] === 'native-worktree') {
      try {
        trace?.(step)
        writeSync(2, 'native-worktree ' + JSON.stringify({ step, childMs: Math.round(performance.now()) }) + '\n')
      } catch { /* A closed diagnostic stream must not change the journey result. */ }
    }
  }
  markWorktree('init')
  if (process.platform === 'darwin') {
    process.env.TMPDIR = join(base, 'scratch')
    mkdirSync(process.env.TMPDIR, { mode: 0o700, recursive: true })
  }
  const primary = join(base, 'primary')
  const managed = descriptor && await import('./journey-settings.ts')
  const world = managed && descriptor
    ? await managed.mountJourney(base, primary, descriptor)
    : await mountDshNativeWorld(primary)
  const setWorktrees = async (enabled: boolean) => {
    if (!managed) throw new Error('missing journey descriptor')
    await managed.setWorktrees(world.ctx, enabled)
  }
  const { ctx } = world
  const takeover = process.argv[5] === 'shared-follower-loss' && existsSync(join(base, 'loss-fenced'))
  const recoveringReceipt = takeover || (process.argv[5] === 'index-fault' && existsSync(join(base, 'approved-lookup.json')))
  let phase = 'load-services'
  const originals = ['patchText', 'deleteFile', 'moveFile'].map(key => [key, Reflect.get(world.fs!, key)] as const)
  const originalEdit = (world.fs as typeof ctx.fs).editText
  const originalWrite = (world.fs as typeof ctx.fs).writeText
  const release = async () => {
    if (['native-fixture', 'native-files', 'native-files-revocation', 'native-worktree', 'native-skills', 'native-context', 'native-context-home', 'index-fault', 'installed'].includes(process.argv[5]!) && phase !== 'complete') {
      writeFileSync(join(base, 'native-phase'), phase, { flag: 'wx' })
    }
    if (world.fs && originals.some(([key, method]) => Reflect.get(world.fs!, key) !== method)) throw new Error('patch delegate was not restored')
    if (world.fs && ((world.fs as typeof ctx.fs).writeText !== originalWrite || (world.fs as typeof ctx.fs).editText !== originalEdit)) throw new Error('delegate was not restored')
    const marker = process.argv[5] === 'shared-follower-loss' ? 'released-' + process.pid : process.argv[5]?.endsWith('-mode') ? 'restored-' + process.pid
      : process.argv[5]?.startsWith('shared-follower') ? 'peer-restored' : recoveringReceipt ? 'lookup-restored' : 'delegate-restored'
    writeFileSync(join(base, marker), 'yes', { flag: 'wx' })
    await world.dispose()
    await ctx.fiber.dispose()
    markWorktree('released')
    if (process.argv[5] === 'shared-follower-delayed' || process.argv[5] === 'shared-follower-failed') {
      writeFileSync(join(base, 'exit-prepared'), 'yes', { flag: 'wx' })
      const until = Date.now() + 12_000
      while (!existsSync(join(base, 'release-exit'))) {
        if (Date.now() >= until) throw new Error('release-timeout')
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      if (process.argv[5] === 'shared-follower-failed') throw new Error('cleanup-failed')
    }
  }
  try {
    if (!managed) await mountCompat(ctx)
    const contextHome = process.argv[5] === 'native-context-home'
    const contextTest = contextHome || process.argv[5] === 'native-context'
    if (contextHome) mkdirSync(join(base, 'context-home'), { mode: 0o700 })
    await ctx.plugin(Scope, contextHome ? { dshHome: join(base, 'context-home'), toolAccess: { bash: 'read-only' } } : {})
    if (!managed) ctx.provide('profileContext', { dir: primary } as never)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { get: () => primary, ensure: async () => primary } as never)
    await ctx.plugin(await loadRuntimeModule('@deepseek-ai/dsh-tool-fs') as never, {
      write: true, read: true, readImage: false, edit: true, applyPatch: true,
    } as never)
    const fs = world.fs as typeof ctx.fs
    const original = fs.writeText
    const prototype = Object.getPrototypeOf(fs)
    if (contextTest) await ctx.plugin((await import('@deepseek-ai/dsh-agent')).default)
    const exerciseSkills = process.argv[5] === 'native-skills'
      ? await (await import('./inherited-skills.ts')).mountSkills(ctx, false) : undefined
    await ctx.plugin(Commands)
    type Panel = (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<{ ok: true; value: RootsView } | { ok: false; error: { code: string; details?: { committed?: boolean; correlation?: string } } }>
    const panels = new Map<string, Panel>()
    ctx.provide('webServer', {} as never)
    ctx.provide('connection', { rpc: { handle(key: string, handler: Panel) {
      panels.set(key, handler)
      return () => panels.delete(key)
    } } } as never)
    const command = async (rawInput: string) => {
      const response = await ctx.commands.execute({ session: world.session } as never,
        '/workspace-folders ' + rawInput, [], AbortSignal.timeout(20_000))
      if (!response) throw new Error('managed command is not registered')
      return response.result
    }
    const reviewed: string[] = []
    const linked = process.argv[5] === 'native-worktree' ? realpathSync(join(base, 'linked')) : ''
    let worktreeAddReviews = 0
    let worktreeCleanupReviews = 0
    const approvedFile = join(base, 'approved-lookup.json')
    let mismatch: Partial<ReceiptLookup> = {}
    let swapApproval = false
    const lookupApproved: LookupApproved = async () => ({ ...JSON.parse(readFileSync(approvedFile, 'utf8')), ...mismatch })
    const confirmRoots: ConfirmRoots = async ({ plan, request, intent, origin, view, limitations, lookup }, signal) => {
      if (origin.session !== String(world.session.id) || view.key.primarySpelling !== primary ||
        !limitations.length || !plan.summary.length || plan.version.rev !== view.version.rev) throw new Error('review mismatch')
      if (swapApproval) {
        swapApproval = false
        const startup = installedAuthority(ctx)!
        if (Reflect.set(startup, 'management', { ...startup.management })) throw new Error('replaced controller')
        startup.host!.facade.approve = async () => { throw new Error('replacement called') }
        return { id: plan.id, digest: plan.digest, request }
      }
      if (process.argv[5] === 'native-worktree' && intent.kind === 'add' && intent.path === linked) {
        worktreeAddReviews += 1
        const attempt = worktreeAddReviews
        if (view.rows.length !== 0 || intent.access !== (attempt >= 4 ? 'read-only' : 'read-write') ||
          !limitations.some(line => line.includes('Git metadata')) ||
          !limitations.some(line => line.includes('linked checkout'))) {
          throw new Error('worktree review scope changed')
        }
        reviewed.push(intent.kind)
        if (attempt === 1) {
          const cancelled = await command('cancel ' + plan.id)
          if (cancelled.kind !== 'success' || !signal.aborted) throw new Error('worktree cancel did not interrupt review')
          return null
        }
        if (attempt === 2) appendFileSync(join(primary, '.git', 'config'), '# fixture mutation\n')
        return { id: plan.id, digest: plan.digest, request }
      }
      if (process.argv[5] === 'native-worktree' && intent.kind === 'remove' &&
        limitations.some(line => line.includes('may inherit its authorization'))) {
        worktreeCleanupReviews += 1
        if (!limitations.includes('This worktree is missing. Until cleanup, a new directory at the same path may inherit its authorization. Cleanup removes only the workspace registration.')) {
          throw new Error('the worktree cleanup risk text changed')
        }
        reviewed.push(intent.kind)
        // The first cleanup approval restores the checkout while the plan is
        // in flight: the guarded submit must then refuse and commit nothing.
        if (worktreeCleanupReviews === 1) renameSync(linked + '-away', linked)
        // The second drifts the durable mapping mid-approval: the submit-time
        // recheck must see it no longer deep-equals the captured mapping.
        if (worktreeCleanupReviews === 2) {
          const dir = join(base, 'legacy', SIDECAR_DIRECTORY)
          const stored = readSidecar(dir, primaryKey(primary), primary)
          if (!stored.ok) throw new Error('cleanup drift sidecar unreadable')
          writeSidecar(dir, primaryKey(primary), {
            ...stored.document,
            worktreeRoots: stored.document.worktreeRoots.map(entry => ({ ...entry, adminId: entry.adminId + '-drift' })),
          })
        }
        return { id: plan.id, digest: plan.digest, request }
      }
      reviewed.push(intent.kind)
      if (process.argv[5] === 'native-skills' && intent.kind === 'skills' && !intent.skillsEnabled) return null
      if ((process.argv[5] === 'index-fault' && reviewed.length === 4) || process.argv[5] === 'shared-owner-crash') {
        writeFileSync(approvedFile, JSON.stringify(lookup), { flag: 'wx', mode: 0o600 })
      }
      if (process.argv[5] === 'cold-restore') {
        if (intent.kind === 'restore' && (view.rows.filter(row => row.restoreRequired).length !== 2 ||
          view.rows[0]?.member.id !== intent.member)) throw new Error('restore selection changed')
        if (intent.kind === 'restore' && reviewed.length === 1) return null
        return { id: plan.id, digest: plan.digest, request }
      }
      if (process.argv[5] === 'continuity-mode' || process.argv[5]?.startsWith('shared-')) return { id: plan.id, digest: plan.digest, request }
      if (reviewed.length === 1) {
        const cancelled = await command('cancel ' + plan.id)
        if (cancelled.kind !== 'success' || !signal.aborted) throw new Error('cancel did not interrupt review')
        return null
      }
      return { id: plan.id, digest: plan.digest, request: reviewed.length === 2 ? randomUUID() as typeof request : request }
    }
    markWorktree('attach')
    phase = 'attach-authority'
    type Files = Omit<NonNullable<ReturnType<typeof supervisedFiles>>, 'skills'>
    type Skills = NonNullable<ReturnType<typeof supervisedFiles>>['skills']
    const fileBudget = () => ({ signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 })
    async function start(host: ManagedHost, originOf: (id: string) => ReturnType<typeof rootOriginOf>, files: Files, skills: Skills) {
      const readFile = files.read
      const fault = process.argv[5]
      if (recoveringReceipt) {
        const { request } = JSON.parse(readFileSync(approvedFile, 'utf8'))
        const api = installedAuthority(ctx)!.host!.facade
        const { submit, propose } = api
        let replayed = false
        api.submit = api.propose = async () => { replayed = true; throw new Error('unexpected replay') }
        try {
          const query = () => command('receipt ' + request)
          for (const diff of [{ scope: '0'.repeat(64) }, { rev: '1' }, { digest: '0'.repeat(64) },
            { request: randomUUID() }]) {
            mismatch = diff as Partial<ReceiptLookup>
            const result = await query()
            if (result.kind !== 'error' || !result.text.includes('outcome-unknown')) throw new Error('wrong receipt accepted')
          }
          mismatch = {}
          const result = await query()
          if (result.kind !== 'success' || !result.text.includes(request + ' committed at revision 1.') ||
            reviewed.length || replayed) throw new Error('receipt reconciliation failed')
          if (takeover) {
            const file = join(process.argv[4]!, 'shared.txt')
            const origin = originOf(world.session.id)
            if (!origin.ok || installedAuthority(ctx)?.host?.role !== 'owner' || host.hostKind !== 'web') throw new Error('no takeover')
            const denied = await executeTool(ctx, {
              callId: randomUUID(), name: 'write', agent: { session: world.session } as never,
              args: { file_path: file, content: 'implicit restore' }, signal: AbortSignal.timeout(20_000),
            }) as { isError?: boolean }
            if (!denied.isError || readFileSync(file, 'utf8') !== 'peer') throw new Error('grant automatically restored')
          }
          phase = 'complete'
          return
        } finally { api.submit = submit; api.propose = propose }
      }
      if (fault === 'activation-loss' || (fault?.endsWith('-mode') && fault !== 'continuity-mode')) return
      if (fault === 'journal-loss') {
        const timer = setInterval(() => {
          if (!existsSync(join(base, 'check-journal'))) return
          clearInterval(timer)
          if (!host.precheck().ok && !host.currentState().ready && !installedAuthority(ctx)!.host!.connected) {
            writeFileSync(join(base, 'fenced'), 'yes', { flag: 'wx' })
          }
        }, 25)
        host.ownDispatch(() => clearInterval(timer))
        return
      }
      if (fault === 'retire-disconnect') {
        await installedAuthority(ctx)!.host!.facade.disconnect()
        return
      }
      if (fault === 'retire-refused' || fault === 'retire-lost' || fault === 'retire-version') {
        const api = installedAuthority(ctx)!.host!.facade
        const retire = api.retire.bind(api)
        api.retire = async (...args) => {
          if (fault === 'retire-refused') return fail('closing-required', 'fixture held barrier')
          const result = await retire(...args)
          if (fault === 'retire-lost') throw new Error('fixture dropped acknowledgment')
          return result.ok ? { ok: true, value: args[0].version } : result
        }
        return
      }
      if (process.argv[5] === 'cleanup-error') {
        host.ownDispatch(() => { throw new Error('fixture cleanup failure') })
        return
      }
      phase = 'check-providers'
      const targetPath = join(primary, 'dispatch.txt')
      const wrong = host.precheck({ need: { operation: 'write', contract: 'TGT-CAPABILITY', all: [], extra: [], denialScope: 'operation' } })
      if (wrong.ok || wrong.error.code !== 'capability-condition-unavailable') throw new Error('requirement substitution')
      if (host.providers.fs !== world.fs || host.providers.sandbox !== world.sandbox ||
        original === fs.writeText || Object.getPrototypeOf(fs) !== prototype) throw new Error('provider mismatch')
      const write = async (file_path: string, content: string, signal = AbortSignal.timeout(20_000)) => await executeTool(ctx, {
        callId: randomUUID(), name: 'write', agent: { session: world.session } as never,
        args: { file_path, content }, signal,
      }) as { isError?: boolean }
      if (fault?.startsWith('opening-')) {
        const authority = installedAuthority(ctx)!.host!
        if (!host.currentState().ready || !authority.businessReady) throw new Error('not live before stop')
        const stopped = Promise.withResolvers<void>()
        if (fault === 'opening-stop') process.once('message', () => stopped.resolve())
        else process.once('disconnect', () => stopped.resolve())
        writeFileSync(join(base, 'opening'), 'yes', { flag: 'wx' })
        if (fault === 'opening-loss') process.disconnect()
        await stopped.promise
        const result = await write(targetPath, 'late')
        if (host.currentState().ready || host.precheck().ok || authority.businessReady ||
          !authority.connected || !result.isError || existsSync(targetPath) || (await command('list')).kind !== 'error') {
          throw new Error('supervision lost during startup')
        }
        writeFileSync(join(base, 'opening-fenced'), 'yes', { flag: 'wx' })
        return
      }
      if (fault === 'no-delete' || fault === 'no-patch') {
        const target = join(primary, 'retain.txt')
        writeFileSync(target, 'preserved', { flag: 'wx' })
        let entered = false
        const remove = ctx.on('fs/delete-intent', () => { entered = true; return undefined })
        try {
          const result = await executeTool(ctx, {
            callId: randomUUID(), name: 'apply_patch', agent: { session: world.session } as never,
            args: { input: ['*** Begin Patch', '*** Delete File: ' + target, '*** End Patch'].join('\n') },
            signal: AbortSignal.timeout(20_000),
          }) as { isError?: boolean }
          const code = ctx.multiRootCompat.release === '0.2.3-alpha.4' ? 'capability-condition-unavailable' : 'native-contract-unsupported'
          if (!result.isError || !JSON.stringify(result).includes(code) || entered ||
            readFileSync(target, 'utf8') !== 'preserved') throw new Error('unverified delete')
        } finally { remove() }
        return
      }
      if (['no-staging', 'no-residue', 'no-exclusive'].includes(fault!)) {
        if (ctx.multiRootCompat.release === '0.2.3-alpha.4') {
          const target = join(primary, 'effect.txt')
          const patch = async (line: string) => await executeTool(ctx, {
            callId: randomUUID(), name: 'apply_patch', agent: { session: world.session } as never,
            args: { input: ['*** Begin Patch', line, '*** End Patch'].join('\n') },
            signal: AbortSignal.timeout(20_000),
          }) as { isError?: boolean }
          const exclusive = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const }))
          try {
            const result = await patch('*** Add File: ' + target + '\n+not-approved')
            if (!result.isError || existsSync(target)) throw new Error('patch publication lacked effect evidence')
          } finally { exclusive() }
          writeFileSync(target, 'preserved', { flag: 'wx' })
          const deleted = await patch('*** Delete File: ' + target)
          if (fault === 'no-residue') {
            if (!deleted.isError || readFileSync(target, 'utf8') !== 'preserved') throw new Error('unverified cleanup')
          } else if (deleted.isError || existsSync(target)) throw new Error('pure delete refused')
        }
        let entered = false
        const remove = ctx.on('fs/write-intent', () => { entered = true; return { kind: 'createIfAbsent' as const } })
        try {
          const result = await write(targetPath, 'unverified')
          if (!result.isError || !JSON.stringify(result).includes('capability-condition-unavailable') ||
            entered !== (fault === 'no-exclusive') || existsSync(targetPath)) throw new Error('missing effect gate')
        } finally { remove() }
        return
      }
      if (fault === 'continuity-mode') {
        const extra = process.argv[4]!
        assertOutsideTempGrants(extra)
        const ref = originOf(world.session.id)
        if (!ref.ok) throw new Error('missing Native session')
        if (existsSync(join(base, 'enhanced-member'))) {
          const empty = await readInstalledRoots(ctx, ref.value, fileBudget(), 'management')
          if (!empty.ok || empty.value.rows.length || !(await write(join(extra, 'enhanced.txt'), 'restart')).isError) {
            throw new Error('grant revived')
          }
          const old = JSON.parse(readFileSync(join(base, 'enhanced-member'), 'utf8'))
          const denied = await readFile(ref.value, { kind: 'additional', rootId: old.id }, ['native.txt'], fileBudget())
          const target = join(extra, 'native-restart.txt')
          if (denied.ok || 'value' in denied || !(await write(target, 'restart')).isError || existsSync(target) ||
            readFileSync(join(extra, 'enhanced.txt'), 'utf8') !== 'enhanced' ||
            readFileSync(join(extra, 'native.txt'), 'utf8') !== 'native' ||
            readFileSync(join(extra, 'projection.txt'), 'utf8') !== 'verified') throw new Error('restart effects')
          const { hostRun: run, gen } = empty.value.version
          const mode = host.currentState().effective
          writeFileSync(join(base, 'restart-member'), JSON.stringify({ run, gen, mode }), { flag: 'wx' })
          return
        }
        if ((await command('add "' + extra + '" --read-write')).kind !== 'success') throw new Error('Native add')
        const view = await readInstalledRoots(ctx, ref.value, fileBudget(), 'management')
        const row = view.ok && view.value.rows[0]
        if (!view.ok || !row || view.value.rows.length !== 1 || row.restoreRequired || row.path !== extra ||
          row.member.access !== 'read-write' || row.member.state !== 'available' ||
          (await write(join(extra, 'native.txt'), 'native')).isError) throw new Error('Native grant')
        const { hostRun: run, gen } = view.value.version
        writeFileSync(join(base, 'native-origin'), JSON.stringify(ref.value), { flag: 'wx', mode: 0o600 })
        writeFileSync(join(base, 'native-member'), JSON.stringify({
          run, gen, id: row.member.id, incarnation: row.incarnation,
        }), { flag: 'wx' })
        return
      }
      if (fault === 'cold-restore') {
        const extra = process.argv[4]!
        const first = join(extra, 'first')
        const second = join(extra, 'second')
        assertOutsideTempGrants(extra)
        if (!existsSync(join(base, 'first-retired'))) {
          for (const folder of [first, second]) {
            mkdirSync(folder, { mode: 0o700 })
            const add = await command('add "' + folder + '" --read-write')
            if (add.kind !== 'success') throw new Error('cold restore setup failed')
          }
          return
        }
        const panel = panels.get(PANEL_CHANNEL)!
        const list = () => panel('list', { sessionId: world.session.id }, AbortSignal.timeout(10_000))
        const locked = await list()
        const path = join(first, 'test.txt')
        const other = join(second, 'test.txt')
        if (!locked.ok || locked.value.count !== 2 || locked.value.roots.some(row => row.effectiveAccess !== 'unavailable') ||
          !(await write(path, 'blocked')).isError || existsSync(path)) throw new Error('restoration was bypassed')
        if ((await command('restore 1')).kind !== 'error' || !(await write(path, 'cancelled')).isError ||
          existsSync(path)) throw new Error('cancelled restoration was effective')
        if ((await command('restore 1')).kind !== 'success') throw new Error('restore failed')
        const restored = await list()
        if (!restored.ok || restored.value.roots[0]?.effectiveAccess !== 'read-write' ||
          restored.value.roots[1]?.effectiveAccess !== 'unavailable' || (await write(path, 'restored')).isError ||
          !(await write(other, 'blocked')).isError || existsSync(other)) throw new Error('selective recovery failed')
        if ((await command('restore 1')).kind !== 'error' || reviewed.length !== 2) throw new Error('restore replay')
        return
      }
      if (fault?.startsWith('shared-owner') || fault?.startsWith('shared-follower')) {
        const owner = fault?.startsWith('shared-owner')
        if (installedAuthority(ctx)?.host?.role !== (owner ? 'owner' : 'follower') ||
          host.hostKind !== (owner ? 'cli' : 'web') || !host.currentState().ready) throw new Error('incorrect shared attachment')
        const result = await command('list')
        if (result.kind !== 'success') throw new Error('shared list failed')
        const extra = process.argv[4]!
        const file = join(extra, 'shared.txt')
        assertOutsideTempGrants(extra)
        const panel = panels.get(PANEL_CHANNEL)!
        const sessionId = world.session.id
        const list = () => panel('list', { sessionId }, AbortSignal.timeout(10_000))
        if (owner) {
          const add = await command('add "' + extra + '" --read-write')
          if (add.kind !== 'success') throw new Error('shared grant refused')
          if (fault === 'shared-owner-crash') {
            const timer = setInterval(() => {
              if (existsSync(join(base, 'terminate-owner'))) process.exit(47)
            }, 25)
            host.ownDispatch(() => clearInterval(timer))
            return
          }
          const closing = setInterval(() => {
            if (!existsSync(join(base, 'check-closing'))) return
            clearInterval(closing)
            void (async () => {
              const view = await list()
              if (!view.ok && view.error.code === 'authority-unavailable' && !host.currentState().ready &&
                !host.precheck().ok && installedAuthority(ctx)?.host?.connected) {
                writeFileSync(join(base, 'closing-fenced'), 'yes', { flag: 'wx' })
              }
            })().catch(() => { process.exitCode = 1 })
          }, 25)
          host.ownDispatch(() => clearInterval(closing))
          // A foreign manager cannot acknowledge startup to this parent.
          // Keep its original notification from the follower itself.
          const trigger = fault === 'shared-owner-foreign' ? 'removed-by-follower' : 'peer-published'
          const timer = setInterval(() => {
            if (!existsSync(join(base, trigger))) return
            clearInterval(timer)
            void (async () => {
              const view = await list()
              const refused = await write(file, 'revoked')
              const result = !view.ok ? 'list-failed-' + view.error.code : view.value.count ? 'member-visible'
                : !refused.isError ? 'write-accepted' : readFileSync(file, 'utf8') !== 'peer' ? 'content-changed'
                  : !JSON.stringify(refused).includes('admission-denied') ? 'wrong-refusal' : 'revoked'
              writeFileSync(join(base, 'owner-rechecked'), result, { flag: 'wx' })
            })().catch(() => {
              process.exitCode = 1
              writeFileSync(join(base, 'owner-rechecked'), 'unexpected-error', { flag: 'wx' })
            })
          }, 25)
          host.ownDispatch(() => clearInterval(timer))
        } else {
          const view = await list()
          if (!view.ok || view.value.roots[0]?.path !== extra || view.value.roots[0].effectiveAccess !== 'read-write' ||
            (await write(file, 'peer')).isError || readFileSync(file, 'utf8') !== 'peer') throw new Error('shared grant unavailable')
          if (fault === 'shared-follower-loss') {
            const connection = installedAuthority(ctx)!.host!
            const current = connection.captureConnection()
            let checkpoint = 'loss-fenced'
            const timer = setInterval(() => {
              if (connection.connected || (checkpoint !== 'loss-fenced' && !existsSync(join(base, 'check-old')))) return
              if (checkpoint === 'pending') return
              const name = checkpoint
              checkpoint = 'pending'
              void (async () => {
                const refused = await write(file, 'disconnected')
                const observed = await list()
                if (current() || host.currentState().ready || host.precheck().ok || observed.ok || !refused.isError ||
                  readFileSync(file, 'utf8') !== 'peer') throw new Error('old dispatch became live')
                writeFileSync(join(base, name), 'fenced', { flag: 'wx' })
                if (name === 'loss-fenced') checkpoint = 'rechecked-old'
                else clearInterval(timer)
              })().catch(() => { process.exitCode = 1 })
            }, 25)
            host.ownDispatch(() => clearInterval(timer))
            return
          }
          const removed = await panel('remove', { sessionId, id: view.value.roots[0].id }, AbortSignal.timeout(10_000))
          if (!removed.ok || removed.value.count || !(await write(file, 'revoked')).isError) throw new Error('peer revocation failed')
          writeFileSync(join(base, 'removed-by-follower'), 'yes', { flag: 'wx' })
        }
        return
      }
      markWorktree('primary')
      phase = 'primary-write'
      const primaryWrite = await write(targetPath, 'isolated')
      if (primaryWrite.isError || readFileSync(targetPath, 'utf8') !== 'isolated') throw new Error('primary write failed')
      phase = 'primary-read'
      const read = await executeTool(ctx, { callId: randomUUID(), name: 'read', agent: { session: world.session } as never,
        args: { file_path: targetPath }, signal: AbortSignal.timeout(20_000) }) as { isError?: boolean }
      if (read.isError || !JSON.stringify(read).includes('isolated')) throw new Error('native read failed')
      // Each external request owns one signal. Never renew it within a change or its refresh.
      const started = performance.now()
      const requestSignal = () => AbortSignal.timeout(20_000)
      const panel = panels.get(PANEL_CHANNEL)!
      const list = (signal = requestSignal()) => panel('list', { sessionId: world.session.id }, signal)
      const worktreePrompt = async (signal?: AbortSignal) => {
        const reply = await panel('worktreePrompt', { sessionId: world.session.id }, signal ?? requestSignal())
        if (!reply.ok) throw new Error(`worktreePrompt refused: ${reply.error.code}`)
        return worktreePromptAnswerSchema.parse(reply.value)
      }
      if (!originOf(world.session.id).ok || !panel) throw new Error('missing management Host')
      if (process.argv[5] === 'installed') {
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing supervised file origin')
        const refused = await readFile(origin.value, 'primary', ['dispatch.txt'], fileBudget())
        if (refused.ok || refused.error.code !== 'capability-condition-unavailable') {
          throw new Error('uninstalled files requirement was not refused')
        }
        const refusedSearch = await files.search(origin.value, 'primary', [], fileBudget(), 'dispatch')
        if (refusedSearch.ok || refusedSearch.error.code !== 'capability-condition-unavailable') {
          throw new Error('uninstalled search requirement was not refused')
        }
        const refusedSkills = await skills.listCatalog(origin.value, fileBudget())
        if (refusedSkills.ok || refusedSkills.error.code !== 'capability-condition-unavailable') {
          throw new Error('uninstalled skills requirement was not refused')
        }
        const refusedWorktree = await installedAuthority(ctx)!.management?.discoverWorktrees?.(origin.value, fileBudget())
        if (!refusedWorktree || refusedWorktree.ok || refusedWorktree.error.code !== 'capability-condition-unavailable') {
          throw new Error('uninstalled worktree requirement was not refused')
        }
      }
      if (fault === 'native-worktree') {
        markWorktree('git-discovery')
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing supervised worktree origin')
        const discover = installedAuthority(ctx)!.management!.discoverWorktrees!
        const disabled = await discover(origin.value, fileBudget())
        if (disabled.ok || disabled.error.code !== 'worktree/not-enabled') {
          throw new Error('disabled worktree discovery was served')
        }
        await setWorktrees(true)
        const hasLinked = (result: Awaited<ReturnType<typeof discover>>) =>
          result.ok && result.value.some(candidate => candidate.kind === 'B' &&
            candidate.canonical === linked && candidate.proof.length !== 0)
        if (!hasLinked(await discover(origin.value, fileBudget()))) {
          throw new Error('supervised worktree discovery did not return the real B proof')
        }
        const copied = await discover({ ...origin.value }, fileBudget())
        if (copied.ok) throw new Error('a copied origin discovered worktrees')
        const aborted = await discover(origin.value, {
          signal: AbortSignal.abort(), deadlineMonoMs: performance.now() + 20_000 })
        if (aborted.ok) throw new Error('an aborted budget discovered worktrees')
        const api = installedAuthority(ctx)!.host!.facade
        const admitWorktree = api.admitExecution!
        const worktreeAdmissions: Invocation[] = []
        let flip = false
        api.admitExecution = (async (invocation, budget) => {
          const admitted = await admitWorktree(invocation, budget)
          if (invocation.tool === 'worktree') {
            worktreeAdmissions.push(invocation)
            if (flip) await setWorktrees(false)
          }
          return admitted
        }) as typeof api.admitExecution
        try {
          if (!hasLinked(await discover(origin.value, fileBudget())) ||
            worktreeAdmissions.length !== 1 || worktreeAdmissions[0]!.kind !== 'read' ||
            worktreeAdmissions[0]!.targets.length !== 0) {
            throw new Error('supervised worktree admission shape changed')
          }
          flip = true
          const denied = await discover(origin.value, fileBudget())
          if (denied.ok || worktreeAdmissions.length !== 2) {
            throw new Error('disabled worktree discovery delivered candidates')
          }
        } finally {
          api.admitExecution = admitWorktree
        }
        await setWorktrees(true)
        if (!hasLinked(await discover(origin.value, fileBudget()))) {
          throw new Error('worktree discovery did not resume after silent reopen')
        }
        let rotate = false
        api.admitExecution = (async (invocation, budget) => {
          const admitted = await admitWorktree(invocation, budget)
          if (invocation.tool === 'worktree' && rotate) {
            await setWorktrees(false)
            await setWorktrees(true)
          }
          return admitted
        }) as typeof api.admitExecution
        try {
          rotate = true
          if ((await discover(origin.value, fileBudget())).ok) {
            throw new Error('disable-reopen during admission delivered')
          }
          rotate = false
          if (!hasLinked(await discover(origin.value, fileBudget()))) {
            throw new Error('fresh worktree discovery failed after reopen')
          }
        } finally {
          api.admitExecution = admitWorktree
        }
        markWorktree('prompt')
        const promptView = worktreePrompt
        const firstPrompt = await promptView()
        if (firstPrompt.prompts.length !== 1 || firstPrompt.viewRevision.length === 0) {
          throw new Error('worktreePrompt did not list exactly the linked checkout')
        }
        const offer = firstPrompt.prompts[0]!
        const offerKeys = ['access', 'branch', 'effectiveAccess', 'id', 'key', 'kind', 'path', 'primaryRoot', 'remaining', 'viewRevision']
        if (!isDeepStrictEqual(Object.keys(offer).sort(), offerKeys.slice().sort()) ||
          offer.key.length === 0 || offer.id === offer.key || offer.kind !== 'worktree' ||
          offer.path !== linked || offer.primaryRoot !== realpathSync(primary) ||
          offer.access !== 'inherit' || offer.effectiveAccess !== 'read-write' ||
          offer.branch !== 'linked' || offer.remaining !== 1 ||
          offer.viewRevision !== firstPrompt.viewRevision) {
          throw new Error('worktreePrompt leaked private data or lost the offer shape')
        }
        const secondPrompt = await promptView()
        if (secondPrompt.prompts.length !== 1 || secondPrompt.prompts[0]!.id !== offer.id ||
          secondPrompt.viewRevision !== firstPrompt.viewRevision) {
          throw new Error('a repeated worktreePrompt renewed a live offer id')
        }
        const stalePrompt = await panel('worktreePrompt', { sessionId: 'bogus' }, requestSignal())
        if (stalePrompt.ok || stalePrompt.error.code !== 'worktree/session-stale') {
          throw new Error('a stale session received worktree offers')
        }
        const abortedPrompt = await panel('worktreePrompt', { sessionId: world.session.id }, AbortSignal.abort())
        if (abortedPrompt.ok) throw new Error('an aborted request received worktree offers')
        const injectedPath = await panel('worktreePrompt',
          { sessionId: world.session.id, path: linked }, requestSignal())
        if (injectedPath.ok || injectedPath.error.code !== 'panel/bad-request') {
          throw new Error('an injected path reached worktreePrompt')
        }
        const freshPrompt = await panel('worktreePrompt', { sessionId: world.session.id, fresh: true }, requestSignal())
        if (!freshPrompt.ok || !isDeepStrictEqual(worktreePromptAnswerSchema.parse(freshPrompt.value), firstPrompt)) {
          throw new Error('a passive worktree probe changed the live offer')
        }
        const unseen = await panel('worktreePromptSeen',
          { sessionId: world.session.id, promptIds: [offer.id] }, requestSignal())
        if (!unseen.ok || !isDeepStrictEqual(unseen.value, { seen: 1 }) ||
          (await panel('worktreePromptSeen', { sessionId: world.session.id, promptIds: [offer.id] }, AbortSignal.abort())).ok) {
          throw new Error('an active offer was not claimed or a cancelled claim was accepted')
        }
        await setWorktrees(false)
        await setWorktrees(true)
        const rotatedPrompt = await promptView()
        if (rotatedPrompt.prompts.length !== 1 || rotatedPrompt.prompts[0]!.id === offer.id ||
          rotatedPrompt.viewRevision === firstPrompt.viewRevision) {
          throw new Error('a settings rotation kept a stale offer id')
        }
        // Ordinary member checks below need no Git inventory or sidecar reconciliation.
        await setWorktrees(false)
      }
      if (process.argv[5] === 'peer-release-loss') {
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing supervised file origin')
        const direct = await readFile(origin.value, 'primary', ['dispatch.txt'], fileBudget())
        if (!direct.ok || direct.value.text !== 'isolated') throw new Error('supervised primary read failed')
        const refusedSearch = await files.search(origin.value, 'primary', [], fileBudget(), 'dispatch')
        if (refusedSearch.ok || refusedSearch.error.code !== 'capability-condition-unavailable') {
          throw new Error('uninstalled search requirement was not refused')
        }
        writeFileSync(join(base, 'search-refused'), 'yes', { flag: 'wx' })
      }
      markWorktree('management')
      phase = 'management-contract'
      const sessionId = world.session.id
      const errors = [
        ['list', { sessionId: '' }, 'invalid-arguments'],
        ['list', { sessionId, storePath: primary }, 'invalid-arguments'],
        ['list', {}, 'panel/bad-request'],
        ['list', { sessionId, unexpected: true }, 'panel/bad-request'],
        ['add', { sessionId, path: primary, access: 'invalid' }, 'panel/bad-request'],
        ['unknown', { sessionId }, 'panel/bad-request'],
      ] as const
      for (const [endpoint, payload, expected] of errors) {
        const rejected = await panel(endpoint, payload, requestSignal())
        if (rejected.ok || rejected.error.code !== expected) throw new Error('management error code changed')
      }
      if ((await command('help')).kind !== 'success' || reviewed.length) throw new Error('unexpected help or review')
      phase = 'independent-denial'
      const extra = process.argv[4]!
      assertOutsideTempGrants(extra)
      const file = join(extra, 'once.txt')
      const policy = ctx.sandboxPolicy.resolve({ session: world.session as never })
      const target = await fs.resolve(file)
      const independent = async (fn: typeof original) => {
        try { await fn.call(fs, target, 'direct', undefined, requestSignal(), policy) }
        catch (error) { if ((error as { code?: string }).code === 'FS_SANDBOX_DENIED') return }
        throw new Error('direct write was not denied by the native sandbox')
      }
      await independent(original)
      phase = 'add-member'
      const add = () => command('add "' + extra + '" --read-write')
      for (const step of [1, 2]) {
        const refused = await add()
        const view = await list()
        if (process.argv[5] === 'installed' && (!view.ok || view.value.limit !== 2)) throw new Error('incorrect managed limit')
        if (refused.kind !== 'error' || !refused.text.includes('cancelled') ||
          reviewed.length !== step || !view.ok || view.value.count !== 0) throw new Error('unexpected confirmation')
      }
      if (process.argv[5] === 'installed') {
        phase = 'approval-swapped'
        const startup = installedAuthority(ctx)!
        const originalManagement = startup.management
        if (!Object.isFrozen(originalManagement)) throw new Error('management controller is mutable')
        const slot = Object.getOwnPropertyDescriptor(startup, 'management')
        if (!slot || slot.writable !== false || slot.configurable !== false) throw new Error('management slot is not sealed')
        const api = startup.host!.facade
        const { approve } = api
        swapApproval = true
        try {
          const rejected = await add()
          const stillEmpty = await list()
          if (rejected.kind !== 'error' || !rejected.text.includes('cancelled') ||
            !stillEmpty.ok || stillEmpty.value.count !== 0 || reviewed.length !== 2) {
            throw new Error('swapped approval was not refused')
          }
        } finally {
          swapApproval = false
          api.approve = approve
        }
      }
      phase = 'submission-before-commit'
      const api = installedAuthority(ctx)!.host!.facade
      const { submit, cancel, receipt, management } = api
      let cancellations = 0
      api.cancel = async (...args) => { cancellations++; return cancel(...args) }
      api.submit = async () => fail('timeout', 'fixture before commit')
      try {
        const noCommit = await add()
        const unchanged = await list()
        if (noCommit.kind !== 'error' || !noCommit.text.includes('outcome-unknown') ||
          !unchanged.ok || unchanged.value.count !== 0 || cancellations !== 1) throw new Error('submission cleanup missing')
      } finally { api.submit = submit; api.cancel = cancel }
      phase = 'submission-after-commit'
      if (process.argv[5] === 'index-fault') {
        const index = new DatabaseSync(authorityStorePaths(join(base, 'store'), host.profile.store).identityDatabase)
        try {
          index.exec("CREATE TRIGGER fail_anchor BEFORE UPDATE ON high_water WHEN NEW.rev=1 BEGIN SELECT RAISE(ABORT, 'index offline'); END")
        } finally { index.close() }
      }
      let confirmedReceipts = 0
      api.receipt = async (...args) => {
        const row = await receipt(...args)
        if (row.ok && row.value?.request === args[1]) confirmedReceipts++
        return row
      }
      let attempts = 0
      api.submit = async (...args) => {
        attempts++
        const result = await submit(...args)
        if (result.ok) throw new Error('fixture lost response')
        return result
      }
      const addedRoot = await add().finally(() => { api.submit = submit; api.receipt = receipt })
      if (attempts !== 1) throw new Error('submission replayed')
      const view = await list()
      if (process.argv[5] === 'index-fault') {
        phase = 'unanchored-' + addedRoot.kind + '-' + (view.ok ? 'view' : view.error.code)
        const readBack = await command('list')
        if (readBack.kind !== 'error' || !readBack.text.includes('authority-unavailable')) throw new Error('CLI list first refusal wrong')
        if (host.precheck().ok || host.currentState().ready || confirmedReceipts !== 1 ||
          !installedAuthority(ctx)!.host!.connected) throw new Error('incorrect receipt or readiness after Index failure')
        if (addedRoot.kind !== 'error' || !addedRoot.text.includes('outcome-unknown ' + JSON.parse(readFileSync(approvedFile, 'utf8')).request) ||
          view.ok || view.error.code !== 'authority-unavailable' || !(await write(file, 'unanchored')).isError) {
          throw new Error('unanchored commit became available')
        }
        phase = 'complete'
        return
      }
      if (addedRoot.kind !== 'success' || !view.ok || view.value.count !== 1 ||
        view.value.roots[0]?.path !== extra || view.value.roots[0]?.effectiveAccess !== 'read-write' ||
        !addedRoot.text.includes('Native write available')) throw new Error('command and panel disagree')
      const member = view.value.roots[0].id
      markWorktree('member-tools')
      phase = 'extra-write'
      const exclusive = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const }))
      const added = await write(file, 'one-shot')
      try {
        if (!(await write(file, 'clobbered')).isError) throw new Error('exclusive publication was downgraded')
      } finally { exclusive() }
      if (added.isError || readFileSync(file, 'utf8') !== 'one-shot') throw new Error('additional root write failed')
      if (policy.additionalWritableRoots?.length) throw new Error('policy escaped')
      let checkContext: (() => Promise<void>) | undefined
      if (contextTest || fault === 'native-skills') {
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing context origin')
        phase = 'context-start'
        try {
          checkContext = await (await import('./inherited-context.ts')).exerciseContext(ctx, world.session, origin.value, extra, contextTest, contextHome ? join(base, 'context-home') : undefined)
        } catch (error) {
          if (error instanceof Error && /^context-[a-z-]+$/.test(error.message)) phase = error.message
          throw error
        }
      }
      if (fault === 'native-files') {
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing supervised file origin')
        const primaryRead = await readFile(origin.value, 'primary', ['dispatch.txt'], fileBudget())
        if (!primaryRead.ok || primaryRead.value.text !== 'isolated') throw new Error('supervised primary read failed')
        const memberRead = await readFile(origin.value, { kind: 'additional', rootId: member }, ['once.txt'], fileBudget())
        if (!memberRead.ok || memberRead.value.text !== 'one-shot') throw new Error('supervised member read failed')
        writeFileSync(join(primary, 'blob.bin'), Buffer.from([0xff, 0xfe, 0xff]))
        mkdirSync(join(primary, 'sub'))
        mkdirSync(join(extra, 'sub'))
        writeFileSync(join(primary, 'sub', 'shown.marker'), 'shown')
        writeFileSync(join(primary, 'sub', 'hidden.marker'), 'hidden')
        writeFileSync(join(primary, 'sub', '.gitignore'), 'hidden.marker\n')
        const binaryRead = await readFile(origin.value, 'primary', ['blob.bin'], fileBudget())
        if (binaryRead.ok || 'value' in binaryRead) throw new Error('invalid UTF-8 text was accepted')
        const binarySlice = await files.readBytes(origin.value, 'primary', ['blob.bin'], fileBudget(), 0, 2)
        if (!binarySlice.ok || binarySlice.value.bytes.length !== 2 ||
          binarySlice.value.bytes[0] !== 0xff || binarySlice.value.bytes[1] !== 0xfe) {
          throw new Error('supervised readBytes of binary file failed')
        }
        await exerciseSupervisedFiles(files, origin.value, 'primary', { file: 'dispatch.txt', text: 'isolated', dir: ['sub'] }, fileBudget)
        await exerciseSupervisedFiles(files, origin.value, { kind: 'additional', rootId: member }, { file: 'once.txt', text: 'one-shot', dir: ['sub'] }, fileBudget)
        const scoped = await files.search(origin.value, 'primary', ['sub'], fileBudget(), 'marker')
        if (!scoped.ok || scoped.value.matches.length !== 1 ||
          scoped.value.matches[0]!.path !== 'shown.marker' || scoped.value.matches[0]!.type !== 'file' ||
          scoped.value.truncated || scoped.value.incomplete) {
          throw new Error('supervised subdirectory search missed or exposed entries')
        }
      }
      if (fault === 'native-files-revocation') {
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing supervised file origin')
        const admitExecution = api.admitExecution!
        let calls = 0
        const seen: Invocation[] = []
        api.admitExecution = (async (invocation, budget) => {
          if (invocation.tool === 'files') {
            calls += 1
            seen.push(invocation)
            if (calls === 4) return fail('admission-denied', 'fixture refused the second member admission')
          }
          return await admitExecution(invocation, budget)
        }) as typeof api.admitExecution
        try {
          const again = await readFile(origin.value, 'primary', ['dispatch.txt'], fileBudget())
          if (!again.ok || again.value.text !== 'isolated') throw new Error('supervised re-read failed')
          const refused = await readFile(origin.value, { kind: 'additional', rootId: member }, ['once.txt'], fileBudget())
          if (refused.ok || 'value' in refused || refused.error.code !== 'admission-denied') {
            throw new Error('refused read returned a value')
          }
          const cloned = await readFile(structuredClone(origin.value), 'primary', ['dispatch.txt'], fileBudget())
          const aborted = await readFile(origin.value, 'primary', ['dispatch.txt'], {
            signal: AbortSignal.abort(), deadlineMonoMs: performance.now() + 20_000,
          })
          const missing = await readFile(undefined as never, 'primary', ['dispatch.txt'], fileBudget())
          const forged = await readFile({ ...origin.value }, 'primary', ['dispatch.txt'], fileBudget())
          const expired = await readFile(origin.value, 'primary', ['dispatch.txt'], {
            signal: new AbortController().signal, deadlineMonoMs: performance.now() - 1,
          })
          if (cloned.ok || aborted.ok || missing.ok || forged.ok || expired.ok || calls !== 4) {
            throw new Error('unbound origin reached admission')
          }
          const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
          const memberTarget = JSON.stringify([{ member, components: ['once.txt'] }])
          if (seen.length !== 4 || seen.some(entry => !uuid.test(entry.call)) ||
            new Set(seen.map(entry => entry.call)).size !== 4 ||
            seen[0]!.targets.length !== 0 || seen[1]!.targets.length !== 0 ||
            JSON.stringify(seen[2]!.targets) !== memberTarget ||
            JSON.stringify(seen[3]!.targets) !== memberTarget) {
            throw new Error('missing fresh dispatch calls or wrong targets')
          }
          const mutable = fileBudget()
          const driftedRead = readFile(origin.value, 'primary', ['dispatch.txt'], mutable)
          mutable.deadlineMonoMs = performance.now() - 1
          if ((await driftedRead).ok) throw new Error('mutated budget delivered')
        } finally { api.admitExecution = admitExecution }
      }
      if (fault === 'native-fixture') {
        await checkWriteParents(ctx, extra, write)
        phase = 'target-drift'
        const intended = join(extra, 'intended.txt')
        const redirected = join(extra, 'redirected.txt')
        const admit = api.admitExecution!
        for (const key of ['targetKey', 'displayPath']) {
          let observed: object | undefined
          let changed = false
          const remove = ctx.on('fs/write-intent', (target, _agent, next) => {
            observed = target
            return next()
          })
          api.admitExecution = async (invocation, budget) => {
            const admitted = await admit(invocation, budget)
            if (admitted.ok && invocation.parent && observed) changed = Reflect.set(observed, key, redirected)
            return admitted
          }
          try {
            const refused = await write(intended, 'unconfirmed')
            if (!changed || !refused.isError || !JSON.stringify(refused).includes('stale-authorization') ||
              existsSync(intended) || existsSync(redirected)) throw new Error('target drift accepted')
          } finally { api.admitExecution = admit; remove() }
        }
      }
      phase = 'literal-edit'
      const checkRevoked = fault === 'native-fixture' ? await checkEdits(ctx, extra, world.session, write).catch(error => {
        if (['edit setup', 'unsupported edit', 'ambiguous edit', 'stale edit', 'replace-all'].includes(error.message)) phase = error.message
        throw error
      }) : undefined
      const patchRevoked = fault === 'native-fixture' ? await checkNativePatch(ctx, extra, world.session, step => { phase = step }) : undefined
      phase = 'independent-after-edit'
      const retained = fs.writeText
      await independent(original)
      await independent(retained)
      phase = 'committed-refresh-failure'
      const elapsed = () => Math.round(performance.now() - started)
      const observation: Record<string, number | boolean | string> = {}
      type Step = 'access' | 'list' | 'write'
      const uninterrupted = (step: Step) => observation[step + 'AbortedBefore'] === false && observation[step + 'AbortedAfter'] === false
      async function measured<T>(step: Step, run: (signal: AbortSignal) => Promise<T>) {
        const signal = requestSignal()
        observation.step = step
        observation[step + 'StartMs'] = elapsed()
        observation[step + 'AbortedBefore'] = signal.aborted
        try { return await run(signal) }
        finally {
          observation[step + 'EndMs'] = elapsed()
          observation[step + 'AbortedAfter'] = signal.aborted
        }
      }
      let submissions = 0
      let submitted: string | undefined
      let committed: string | undefined
      let injections = 0
      api.submit = (...args) => {
        submissions++
        submitted = args[2]
        return submit(...args)
      }
      api.receipt = async (...args) => {
        const result = await receipt(...args)
        if (result.ok && result.value) {
          committed = result.value.request
          observation.receiptMatches = committed === args[1] && committed === submitted
          api.management = async () => {
            injections++
            return fail('authority-unavailable', 'fixture refresh failure')
          }
        }
        return result
      }
      try {
        try {
          const access = await measured('access', signal => panel('setAccess', { sessionId, id: member, access: 'read-only' }, signal))
          const code = access.ok ? 'ok' : access.error.code
          observation.code = ['ok', 'storage-unavailable', 'authority-unavailable', 'outcome-unknown', 'cancelled', 'timeout'].includes(code) ? code : 'other'
          observation.committed = !access.ok && access.error.details?.committed === true
          observation.correlated = !access.ok && !!committed && access.error.details?.correlation === committed
          if (access.ok || access.error.code !== 'storage-unavailable' || !uninterrupted('access') ||
            !observation.committed || !observation.correlated || !observation.receiptMatches || submissions !== 1 || injections !== 1) {
            throw new Error('committed request or failed refresh was not observed')
          }
        } finally {
          api.submit = submit
          api.receipt = receipt
          api.management = management
          observation.singleSubmit = submissions === 1
          observation.receipt = !!committed
          observation.injections = injections === 0 ? 'none' : injections === 1 ? 'once' : 'multiple'
        }
        const current = await measured('list', list)
        observation.readBack = current.ok && current.value.roots[0]?.id === member &&
          current.value.roots[0].access === 'read-only' && current.value.roots[0].effectiveAccess === 'unavailable'
        if (!observation.readBack || !uninterrupted('list')) throw new Error('access change missed')
        observation.denied = (await measured('write', signal => write(file, 'refused', signal))).isError === true
        if (!observation.denied || !uninterrupted('write')) throw new Error('write was not denied')
        observation.step = 'content'
        observation.unchanged = readFileSync(file, 'utf8') === 'one-shot'
        observation.contentMs = elapsed()
        if (!observation.unchanged) throw new Error('refused write changed content')
        observation.step = 'complete'
      } finally {
        if (fault === 'native-fixture') {
          writeFileSync(join(base, 'native-refresh'), JSON.stringify(observation), { flag: 'wx', mode: 0o600 })
        }
      }
      markWorktree('member-remove')
      phase = 'remove-member'
      let removed: Awaited<ReturnType<typeof panel>>
      let panelGeneration = 0
      type SkillsReply = { ok: boolean; value?: unknown; error?: { code?: string } }
      const skillsPanel = async (endpoint: string, payload: Record<string, unknown>, signal = requestSignal()): Promise<SkillsReply> =>
        (await panel(endpoint, payload, signal)) as SkillsReply
      if (fault === 'native-skills') {
        const named = await command('alias-id 1 docs-root')
        if (named?.kind !== 'success' || !named.text.includes('docs-root')) throw new Error('alias-id change failed')
        const enabled = await panel('setSkillsEnabled', { sessionId: world.session.id, id: member, skillsEnabled: true }, requestSignal())
        const namedRow = enabled.ok ? enabled.value.roots[0] : undefined
        if (!enabled.ok || namedRow?.id !== member || namedRow.aliasId !== 'docs-root' || namedRow.skillsEnabled !== true ||
          namedRow.access !== 'read-only' || namedRow.effectiveAccess !== 'unavailable') throw new Error('skills enablement failed')
        if (!(await write(file, 'refused')).isError) throw new Error('read-only member accepted a write')
        const disabled = await command('skills 1 off')
        if (disabled?.kind !== 'error' || !disabled.text.includes('cancelled')) throw new Error('cancelled skills change did not fail')
        const unchanged = await list()
        if (!unchanged.ok || unchanged.value.roots[0]?.skillsEnabled !== true || unchanged.value.roots[0]?.aliasId !== 'docs-root') {
          throw new Error('cancelled skills change was committed')
        }
        const skillsDir = join(extra, '.dsh', 'skills', 'review')
        mkdirSync(skillsDir, { recursive: true })
        const skillFile = join(skillsDir, 'SKILL.md')
        writeFileSync(skillFile, '---\nname: review\ndescription: review changes\n---\nbody v1\n')
        const skillsOrigin = originOf(world.session.id)
        if (!skillsOrigin.ok) throw new Error('missing supervised file origin')
        const admitSkills = api.admitExecution!
        const skillAdmissions: Invocation[] = []
        api.admitExecution = (async (invocation, budget) => {
          if (invocation.tool === 'skills') skillAdmissions.push(invocation)
          return await admitSkills(invocation, budget)
        }) as typeof api.admitExecution
        try {
          const catalog = await skills.listCatalog(skillsOrigin.value, fileBudget())
          if (!catalog.ok || catalog.value.skills.length !== 1 || catalog.value.skills[0]!.aliasId !== 'docs-root' ||
            catalog.value.skills[0]!.skillName !== 'review' || catalog.value.skills[0]!.rootId !== member ||
            catalog.value.skills[0]!.description !== 'review changes' || 'content' in catalog.value.skills[0]!) {
            throw new Error('supervised skills catalog failed')
          }
          writeFileSync(skillFile, '---\nname: review\ndescription: review changes\n---\nbody v2\n')
          const invoked = await skills.getInvocation(skillsOrigin.value, fileBudget(), '/docs-root:review')
          if (!invoked.ok || invoked.value.content !== 'body v2\n' || invoked.value.rootId !== member) {
            throw new Error('supervised skills invocation failed')
          }
          if (skillAdmissions.length !== 4 || new Set(skillAdmissions.map(row => row.call)).size !== 4 ||
            skillAdmissions.some(row => row.kind !== 'read' ||
              row.targets.length !== 1 || row.targets[0]?.member !== member)) {
            throw new Error('supervised skills admission shape changed')
          }
          const cloned = await skills.listCatalog({ ...skillsOrigin.value }, fileBudget())
          if (cloned.ok) throw new Error('cloned origin listed the skills catalog')
          const aborted = await skills.listCatalog(skillsOrigin.value,
            { signal: AbortSignal.abort(), deadlineMonoMs: performance.now() + 20_000 })
          if (aborted.ok || aborted.error.code !== 'cancelled') {
            throw new Error('aborted budget listed the skills catalog')
          }
          if (skillAdmissions.length !== 4) throw new Error('refused skills requests consumed admissions')
          const wrong = await skills.getInvocation(skillsOrigin.value, fileBudget(), '/other-root:review')
          if (wrong.ok) throw new Error('a wrong alias invocation was served')
          const origin = skillsOrigin.value
          await exerciseSkills!(world.session, skills, origin, fileBudget, join(skillsDir, '..', 'second.md'), panel)
          const ordinary = fileBudget()
          const ordinaryCatalog = await skills.listCatalog(origin, ordinary)
          if (!ordinaryCatalog.ok || (await skills.getInvocation(origin, ordinary, 'docs-root:missing')).ok ||
            !(await skills.getInvocation(origin, ordinary, 'docs-root:review')).ok ||
            !(await skills.listCatalog(origin, ordinary)).ok ||
            !(await skills.getInvocation(origin, ordinary, 'docs-root:review')).ok) throw new Error('ordinary retry failed')
          if ((await skills.listCatalog(origin, Object.freeze(ordinary))).ok) throw new Error('ordinary budget upgraded')
          const second = join(skillsDir, '..', 'second.md')
          const body = '---\nname: second\ndescription: second\n---\nsecond body\n'
          writeFileSync(second, body)
          const load = async (budget = Object.freeze(fileBudget())) => {
            const catalog = await skills.listCatalog(origin, budget)
            if (!catalog.ok || catalog.value.skills.length !== 2) throw new Error('batch catalog failed')
            const a = await skills.getInvocation(origin, budget, 'docs-root:review')
            const b = await skills.getInvocation(origin, budget, 'docs-root:second', 'user')
            if (!a.ok || !b.ok || !Object.isFrozen(a.value)) throw new Error('batch receipts missing')
            return { budget, rows: Object.freeze([a.value, b.value] as const) }
          }
          let count = 0
          const publish = (claim: () => boolean) => {
            if (!claim()) return false
            count++
            return true
          }
          const first = await load()
          const before = skillAdmissions.length
          const delivered = await skills.consumeBatch(origin, first.budget, first.rows, claim => {
            if (!publish(claim) || claim()) throw new Error('claim was not single use')
            void skills.consumeBatch(origin, first.budget, first.rows, publish)
            return true
          })
          if (!delivered.ok || count !== 1 || skillAdmissions.length !== before + 1 ||
            (await skills.consumeBatch(origin, first.budget, first.rows, publish)).ok) throw new Error('batch dispatch failed')
          const late = await load()
          let retained: (() => boolean) | undefined
          const unclaimed = await skills.consumeBatch(origin, late.budget, late.rows, claim => {
            retained = claim
            return true
          })
          if (unclaimed.ok || !retained || retained()) throw new Error('escaped claim')
          const old = await load()
          if ((await skills.consumeBatch(origin, old.budget, old.rows, () => true)).ok) throw new Error('old publish signature')
          const paused = new AbortController()
          const expired = await load(Object.freeze({ ...fileBudget(), signal: paused.signal }))
          if ((await skills.consumeBatch(origin, expired.budget, expired.rows, claim => {
            paused.abort()
            return publish(claim)
          })).ok) throw new Error('aborted claim succeeded')
          const reentrant = await load()
          if ((await skills.consumeBatch(origin, reentrant.budget, reentrant.rows, claim => {
            void skills.consumeBatch(origin, reentrant.budget, reentrant.rows, publish)
            return publish(claim)
          })).ok) throw new Error('reentrant claim succeeded')
          const after = await load()
          const failed = await skills.consumeBatch(origin, after.budget, after.rows, claim => {
            if (!claim()) return false
            throw new Error('after claim')
          })
          if (failed.ok || failed.error.code !== 'skills-post-claim-failure' ||
            (await skills.consumeBatch(origin, after.budget, after.rows, publish)).ok) throw new Error('post-claim failure lost')
          const flipped = await load()
          if ((await skills.consumeBatch(origin, flipped.budget, Object.freeze([...flipped.rows].reverse()), publish)).ok ||
            (await skills.consumeBatch(origin, flipped.budget, flipped.rows, publish)).ok) throw new Error('order was reusable')
          const left = await load()
          const right = await load()
          if ((await skills.consumeBatch(origin, left.budget, Object.freeze([left.rows[0], right.rows[1]]), publish)).ok ||
            (await skills.consumeBatch(origin, right.budget, Object.freeze([{ ...right.rows[0] }, right.rows[1]]), publish)).ok) {
            throw new Error('mixed or forged receipts')
          }
          const cancelled = new AbortController()
          const abortedBatch = await load(Object.freeze({ ...fileBudget(), signal: cancelled.signal }))
          cancelled.abort()
          if ((await skills.consumeBatch(origin, abortedBatch.budget, abortedBatch.rows, publish)).ok) throw new Error('cancelled batch')
          const displaced = await load()
          if ((await skills.consumeBatch({ ...origin }, displaced.budget, displaced.rows, publish)).ok ||
            (await skills.consumeBatch(origin, displaced.budget, displaced.rows, publish)).ok) throw new Error('origin replay')
          const racing = await load()
          const committing = skills.consumeBatch(origin, racing.budget, racing.rows, publish)
          if ((await skills.consumeBatch(origin, racing.budget, racing.rows, publish)).ok || (await committing).ok) {
            throw new Error('concurrent consumption')
          }
          const previewBudget = Object.freeze(fileBudget())
          const previewOnly = await skills.getInvocation(origin, previewBudget, 'docs-root:review')
          if (!previewOnly.ok || (await skills.consumeBatch(origin, previewBudget, Object.freeze([previewOnly.value]), publish)).ok) {
            throw new Error('standalone preview entered a batch')
          }
          const drift = await load()
          renameSync(second, second + '.old')
          writeFileSync(second, body)
          if ((await skills.consumeBatch(origin, drift.budget, drift.rows, publish)).ok) throw new Error('replacement consumed')
          const disabledBatch = await load()
          writeFileSync(second, body.replace('name: second', 'name: second\nuser-invocable: false'))
          if ((await skills.consumeBatch(origin, disabledBatch.budget, disabledBatch.rows, publish)).ok ||
            (await skills.getInvocation(origin, fileBudget(), 'docs-root:second')).ok) throw new Error('model-only alias consumed')
          const single = Object.freeze(fileBudget())
          const model = await skills.getInvocation(origin, single, 'docs-root:second', 'model')
          if (!model.ok || (await skills.consumeBatch(origin, single, Object.freeze([model.value]), publish)).ok) {
            throw new Error('model single invocation failed')
          }
          writeFileSync(second, body.replace('name: second', 'name: second\ndisable-model-invocation: true'))
          if ((await skills.getInvocation(origin, fileBudget(), 'docs-root:second', 'model')).ok ||
            !(await skills.getInvocation(origin, fileBudget(), 'docs-root:second')).ok) throw new Error('user-only policy failed')
          const busy = Object.freeze(fileBudget())
          const pending = skills.listCatalog(origin, busy)
          if ((await skills.getInvocation(origin, busy, 'docs-root:review')).ok || (await pending).ok ||
            count !== 1) throw new Error('concurrent request survived')
          rmSync(second)
          rmSync(second + '.old')
        } finally {
          api.admitExecution = admitSkills
        }
        const managementApi = api.management!
        let managementReads = 0
        api.management = (async (...args: Parameters<typeof managementApi>) => {
          const response = await managementApi(...args)
          if (!response.ok) return response
          managementReads += 1
          if (managementReads !== 3) return response
          const drifted = structuredClone(response.value)
          return {
            ...response,
            value: {
              ...drifted,
              rows: drifted.rows.map(row => row.member.id === member ? { ...row, skillsEnabled: false } : row),
            },
          }
        }) as typeof api.management
        try {
          const changed = await skills.getInvocation(skillsOrigin.value, fileBudget(), '/docs-root:review')
          if (managementReads !== 3 || changed.ok || 'value' in changed || changed.error.code !== 'stale-authorization') {
            throw new Error('same-version skills metadata drift was delivered')
          }
        } finally {
          api.management = managementApi
        }
        const listed = await skillsPanel('skillsList', { sessionId: world.session.id })
        const catalog = listed.value as Record<string, unknown> | undefined
        if (!listed.ok || catalog === undefined || !Number.isInteger(catalog.generation) || (catalog.generation as number) <= 0 ||
          !isDeepStrictEqual({ ...catalog, generation: 0 },
            { sessionId: world.session.id, generation: 0, enabled: true,
              skills: [{ name: 'docs-root:review', description: 'review changes', modelInvocable: true }] })) {
          throw new Error('supervised skillsList changed')
        }
        panelGeneration = catalog.generation as number
        const preview = await skillsPanel('skillsPreview', { sessionId: world.session.id, name: 'docs-root:review' })
        if (!preview.ok || !isDeepStrictEqual(preview.value,
            { sessionId: world.session.id, generation: panelGeneration, enabled: true,
              name: 'docs-root:review', content: 'body v2\n' })) {
          throw new Error('supervised skillsPreview changed')
        }
        writeFileSync(skillFile, '---\nname: review\ndescription: updated review description\n---\nbody v2\n')
        const changed = await skillsPanel('skillsChanges', { sessionId: world.session.id, generation: panelGeneration })
        if (!changed.ok || !isDeepStrictEqual(Object.keys(changed.value as object).sort(), ['enabled', 'generation', 'sessionId']) ||
          !isDeepStrictEqual({ ...(changed.value as Record<string, unknown>), generation: 0 },
            { sessionId: world.session.id, generation: 0, enabled: true }) ||
          !Number.isInteger((changed.value as Record<string, unknown>).generation) ||
          ((changed.value as Record<string, unknown>).generation as number) <= panelGeneration) {
          throw new Error('skillsChanges did not report the catalog change')
        }
        panelGeneration = (changed.value as Record<string, unknown>).generation as number
        const relisted = await skillsPanel('skillsList', { sessionId: world.session.id })
        const refreshed = relisted.value as Record<string, unknown> | undefined
        if (!relisted.ok || !isDeepStrictEqual(refreshed,
            { sessionId: world.session.id, generation: panelGeneration, enabled: true,
              skills: [{ name: 'docs-root:review', description: 'updated review description', modelInvocable: true }] })) {
          throw new Error('supervised skillsList missed the description change')
        }
        const injected = await skillsPanel('skillsList', { sessionId: world.session.id, primaryRoot: 'injected' })
        const abortedChanges = await skillsPanel('skillsChanges', { sessionId: world.session.id, generation: panelGeneration }, AbortSignal.abort())
        if (injected.ok || abortedChanges.ok) throw new Error('skills panel accepted an injected or aborted request')
      }
      if (fault === 'native-files-revocation') {
        const searching = originOf(world.session.id)
        if (!searching.ok) throw new Error('missing supervised file origin')
        const admitSearch = api.admitExecution!
        const searchAdmissions: Invocation[] = []
        api.admitExecution = (async (invocation, budget) => {
          if (invocation.tool === 'search') searchAdmissions.push(invocation)
          return await admitSearch(invocation, budget)
        }) as typeof api.admitExecution
        try {
          const memberSearch = await files.search(searching.value, { kind: 'additional', rootId: member }, [], fileBudget(), 'once.txt')
          if (!memberSearch.ok || memberSearch.value.matches.length !== 1 ||
            memberSearch.value.matches[0]!.path !== 'once.txt') {
            throw new Error('supervised member search failed')
          }
          if (searchAdmissions.length !== 2 ||
            searchAdmissions.some(inv => inv.kind !== 'read' || inv.targets.length !== 1 || inv.targets[0]?.member !== member)) {
            throw new Error('supervised member search admission shape changed')
          }
        } finally {
          api.admitExecution = admitSearch
        }
        const racing = originOf(world.session.id)
        if (!racing.ok) throw new Error('missing supervised file origin')
        const admit = api.admitExecution!
        const reached = Promise.withResolvers<void>()
        const releaseAdmission = Promise.withResolvers<void>()
        let filesAdmissions = 0
        api.admitExecution = (async (invocation, budget) => {
          if (invocation.tool === 'files') {
            filesAdmissions += 1
            if (filesAdmissions === 2) {
              reached.resolve()
              await releaseAdmission.promise
            }
          }
          return await admit(invocation, budget)
        }) as typeof api.admitExecution
        const lateRead = readFile(racing.value, { kind: 'additional', rootId: member }, ['once.txt'], fileBudget())
        try {
          const first = await Promise.race([lateRead.then(() => 'read', () => 'read'), reached.promise.then(() => 'reached')])
          if (first !== 'reached' || filesAdmissions !== 2) {
            throw new Error('missing delivery admission before removal')
          }
          removed = await panel('remove', { sessionId: world.session.id, id: member }, requestSignal())
        } finally {
          releaseAdmission.resolve()
          api.admitExecution = admit
        }
        const late = await lateRead
        if (late.ok || 'value' in late || late.error.code !== 'admission-denied') {
          throw new Error('late member read delivered after removal')
        }
      } else if (contextHome) {
        phase = 'context-delivery'
        let receipt: Awaited<ReturnType<typeof panel>> | undefined
        await (await import('./inherited-request.ts')).revokeAtDelivery(ctx, primary, extra, async input => {
          if (input !== 'remove 1' || receipt) throw new Error('unexpected mutation')
          receipt = await panel('remove', { sessionId: world.session.id, id: member }, requestSignal())
          return receipt.ok
        }, ['adapter'])
        if (!receipt) throw new Error('missing removal')
        removed = receipt
      } else {
        removed = await panel('remove', { sessionId: world.session.id, id: member }, requestSignal())
      }
      const expectedReviewed = fault === 'native-skills' ? 'add,add,add,add,access,alias-id,skills,skills,remove' : 'add,add,add,add,access,remove'
      if (!removed.ok || removed.value.count || reviewed.join() !== expectedReviewed) throw new Error('remove failed')
      await independent(retained)
      if (checkContext) {
        phase = 'context-revoked'
        await checkContext()
      }
      await checkRevoked?.()
      await patchRevoked?.()
      const revoked = await write(file, 'revoked')
      phase = 'verify-revocation'
      if (!revoked.isError || readFileSync(file, 'utf8') !== 'one-shot') throw new Error('revocation failed')
      if (fault === 'native-files' || fault === 'native-files-revocation') {
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing supervised file origin')
        const removedRead = await readFile(origin.value, { kind: 'additional', rootId: member }, ['once.txt'], fileBudget())
        if (removedRead.ok) throw new Error('removed member read was not refused')
        const removedList = await files.list(origin.value, { kind: 'additional', rootId: member }, [], fileBudget())
        const removedStat = await files.stat(origin.value, { kind: 'additional', rootId: member }, ['once.txt'], fileBudget())
        const removedBytes = await files.readBytes(origin.value, { kind: 'additional', rootId: member }, ['once.txt'], fileBudget(), 0, 2)
        const removedSearch = await files.search(origin.value, { kind: 'additional', rootId: member }, [], fileBudget(), 'once.txt')
        if (removedList.ok || 'value' in removedList || removedStat.ok || 'value' in removedStat ||
          removedBytes.ok || 'value' in removedBytes || removedSearch.ok || 'value' in removedSearch) {
          throw new Error('removed member operation delivered a value')
        }
      }
      if (fault === 'native-skills') {
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing supervised file origin')
        const removedCatalog = await skills.listCatalog(origin.value, fileBudget())
        const removedInvoke = await skills.getInvocation(origin.value, fileBudget(), '/docs-root:review')
        if (removedInvoke.ok || 'value' in removedInvoke ||
          (removedCatalog.ok && removedCatalog.value.skills.length !== 0)) {
          throw new Error('removed member operation delivered a value')
        }
        const statusReply = await skillsPanel('skillsChanges', { sessionId: world.session.id, generation: panelGeneration })
        const status = statusReply.value as Record<string, unknown> | undefined
        if (!statusReply.ok || status === undefined ||
          !isDeepStrictEqual(Object.keys(status).sort(), ['enabled', 'generation', 'sessionId']) ||
          status.sessionId !== world.session.id ||
          !Number.isInteger(status.generation) || (status.generation as number) <= panelGeneration ||
          status.enabled !== true) {
          throw new Error('skillsChanges did not return fresh status')
        }
        const removedPreview = await skillsPanel('skillsPreview', { sessionId: world.session.id, name: 'docs-root:review' })
        if (removedPreview.ok || removedPreview.value !== undefined) throw new Error('skillsPreview delivered a removed skill')
      }
      if (fault === 'native-worktree') {
        markWorktree('review')
        phase = 'worktree-add'
        await setWorktrees(true)
        const origin = originOf(world.session.id)
        if (!origin.ok) throw new Error('missing supervised worktree origin')
        const discover = installedAuthority(ctx)!.management!.discoverWorktrees!
        if ('trackWorktree' in installedAuthority(ctx)!.management!) {
          throw new Error('the durable worktree tracker is reachable through the controller')
        }
        const promptNow = worktreePrompt
        const additions: Array<Parameters<WorktreeRequest['committed']>[0]> = []
        const freshView = async () => {
          const view = await readInstalledRoots(ctx, origin.value, fileBudget(), 'management')
          if (!view.ok) throw new Error('management view unavailable')
          return view.value
        }
        // All rejected attempts must leave the same Owner revision. Each proposal
        // still checks that version and acquires its own candidate guard.
        const emptyView = await freshView()
        const addLinked = async (ref: OriginRef, candidate: GitWorktreeCandidate) =>
          changeInstalledRoot(ctx, host, ref, emptyView,
            { kind: 'add', path: linked, access: 'read-write' }, confirmRoots,
            AbortSignal.timeout(30_000), { candidate, committed: addition => additions.push(addition) })
        const findLinked = (result: Awaited<ReturnType<typeof discover>>) =>
          result.ok ? result.value.find(entry => entry.kind === 'B' && entry.canonical === linked) : undefined
        let leaked = false
        const directDiscovery = await Reflect.apply(discover, undefined,
          [origin.value, fileBudget(), () => { leaked = true }])
        if (leaked || !directDiscovery.ok || findLinked(directDiscovery) === undefined) {
          throw new Error('an extra argument reached the discovery port')
        }
        const first = findLinked(directDiscovery)
        if (!first) throw new Error('no fresh linked checkout proof')
        if ((await addLinked(origin.value, { ...first })).ok) throw new Error('a cloned candidate reached the Owner')
        if ((await addLinked({ ...origin.value }, first)).ok) throw new Error('a cloned origin reached the Owner')
        const cancelled = await addLinked(origin.value, first)
        const afterCancel = await list()
        if (cancelled.ok || cancelled.error.code !== 'cancelled' || additions.length !== 0 ||
          !afterCancel.ok || afterCancel.value.count !== 0) {
          throw new Error('a cancelled worktree add left a member')
        }
        if (existsSync(join(base, 'legacy', SIDECAR_DIRECTORY))) {
          throw new Error('a cancelled worktree add wrote a tracking sidecar')
        }
        const second = findLinked(await discover(origin.value, fileBudget()))
        if (!second) throw new Error('no second linked checkout proof')
        const drifted = await addLinked(origin.value, second)
        const afterDrift = await list()
        if (drifted.ok || drifted.error.code !== 'plan-mismatch' ||
          !afterDrift.ok || afterDrift.value.count !== 0) {
          throw new Error('mutated Git metadata did not refuse the worktree add')
        }
        if (existsSync(join(base, 'legacy', SIDECAR_DIRECTORY))) {
          throw new Error('a drifted worktree add wrote a tracking sidecar')
        }
        markWorktree('index-drift')
        const third = findLinked(await discover(origin.value, fileBudget()))
        if (!third) throw new Error('no third linked checkout proof')
        const indexFile = join(primary, '.git', 'index')
        const originalIndex = existsSync(indexFile) ? readFileSync(indexFile) : undefined
        let driftedIndex: Awaited<ReturnType<typeof addLinked>>
        const beforeDriftPrompt = await promptNow()
        try {
          const header = Buffer.alloc(12)
          header.write('DIRC', 0, 'ascii')
          header.writeUInt32BE(originalIndex?.readUInt32BE(4) === 3 ? 2 : 3, 4)
          header.writeUInt32BE(0, 8)
          writeFileSync(indexFile, Buffer.concat([header, createHash('sha1').update(header).digest()]))
          const sameDuring = findLinked(await discover(origin.value, fileBudget()))
          if (!sameDuring || sameDuring.proof !== third.proof) {
            throw new Error('candidate proof changed with primary index')
          }
          const duringDriftPrompt = await promptNow()
          if (duringDriftPrompt.prompts.length !== 1 || beforeDriftPrompt.prompts.length !== 1 ||
            duringDriftPrompt.prompts[0]!.id === beforeDriftPrompt.prompts[0]!.id ||
            duringDriftPrompt.viewRevision === beforeDriftPrompt.viewRevision) {
            throw new Error('primary index drift kept a stale offer id')
          }
          driftedIndex = await addLinked(origin.value, third)
        } finally {
          if (originalIndex === undefined) rmSync(indexFile, { force: true })
          else writeFileSync(indexFile, originalIndex)
        }
        const sameProof = findLinked(await discover(origin.value, fileBudget()))
        const afterIndex = await list()
        if (driftedIndex.ok || driftedIndex.error.code !== 'plan-mismatch' || !afterIndex.ok ||
          afterIndex.value.count !== 0 || !sameProof || sameProof.proof !== third.proof) {
          throw new Error('primary index drift did not refuse the worktree add')
        }
        if (existsSync(join(base, 'legacy', SIDECAR_DIRECTORY))) {
          throw new Error('an index-drifted worktree add wrote a tracking sidecar')
        }
        if (discover.current(origin.value, sameProof) !== true ||
          discover.current({ ...origin.value }, sameProof) !== false ||
          discover.current(origin.value, { ...sameProof }) !== false) {
          throw new Error('worktree guard current check mismatched')
        }
        const intent = { kind: 'add' as const, path: linked, access: 'read-write' as 'read-write' | 'read-only' }
        const request = {
          candidate: sameProof,
          committed: (addition: Parameters<WorktreeRequest['committed']>[0]) => { additions.push(addition) },
        }
        markWorktree('register')
        const pendingAdd = changeInstalledRoot(ctx, host, origin.value, emptyView, intent, confirmRoots,
          AbortSignal.timeout(30_000), request)
        intent.access = 'read-only'
        request.committed = () => { additions.push('swapped' as never) }
        const added = await pendingAdd
        if (!added.ok || additions.length !== 1) throw new Error('the worktree add was not committed')
        if (discover.current(origin.value, sameProof) !== false) throw new Error('a consumed guard stayed current')
        const addition = additions[0]!
        const managedView = await freshView()
        const listed = await list()
        const row = managedView.rows[0]
        if (managedView.rows.length !== 1 || row?.member.id !== addition.memberId || row.path !== addition.path ||
          row.incarnation !== addition.incarnation || row.addedAt !== addition.addedAt ||
          row.member.access !== addition.access || addition.path !== linked || addition.access !== 'read-write' ||
          !listed.ok || listed.value.count !== 1 || listed.value.roots[0]?.id !== addition.memberId) {
          throw new Error('committed worktree addition does not match the management view')
        }
        const tracked = readSidecar(join(base, 'legacy', SIDECAR_DIRECTORY), primaryKey(primary), primary)
        const mapping = tracked.ok ? tracked.document.worktreeRoots[0] : undefined
        if (!tracked.ok || !tracked.exists || tracked.document.worktreeRoots.length !== 1 ||
          tracked.document.revision !== 1 || mapping?.rootId !== addition.memberId ||
          mapping.adminId !== sameProof.adminId || mapping.common !== sameProof.commonDir ||
          mapping.path !== addition.path || mapping.rootAddedAt !== addition.addedAt ||
          mapping.mapRevision !== tracked.document.revision ||
          mapping.registryRevision !== Number(added.value.rev) ||
          mapping.registryEpoch !== installedAuthority(ctx)!.host!.generation ||
          primaryKey(tracked.document.primaryRoot) !== primaryKey(primary)) {
          throw new Error('the committed worktree addition was not tracked durably')
        }
        if (discover.guard(origin.value, sameProof).ok) throw new Error('a consumed worktree guard was reissued')
        const whileRegistered = await promptNow()
        if (whileRegistered.prompts.length !== 0) {
          throw new Error('a registered checkout stayed visible as an offer')
        }
        const removedLinked = await panel('remove', { sessionId: world.session.id, id: addition.memberId }, requestSignal())
        const emptied = await list()
        if (!removedLinked.ok || removedLinked.value.count !== 0 || !emptied.ok || emptied.value.count !== 0 ||
          reviewed.join(',') !== 'add,add,add,add,access,remove,add,add,add,remove') {
          throw new Error('linked worktree removal failed')
        }
        const sidecarDir = join(base, 'legacy', SIDECAR_DIRECTORY)
        const prunedAfterRemove = readSidecar(sidecarDir, primaryKey(primary), primary)
        if (!prunedAfterRemove.ok || !prunedAfterRemove.exists || prunedAfterRemove.document.revision !== 2 ||
          prunedAfterRemove.document.worktreeRoots.length !== 0) {
          throw new Error('the removed worktree mapping was not pruned by the list')
        }
        const unchangedList = await list()
        const stillPruned = readSidecar(sidecarDir, primaryKey(primary), primary)
        if (!unchangedList.ok || !stillPruned.ok || stillPruned.document.revision !== 2 ||
          stillPruned.document.worktreeRoots.length !== 0) {
          throw new Error('a repeated list rewrote an already-pruned sidecar')
        }
        markWorktree('reoffer')
        const reOffered = await promptNow()
        if (reOffered.prompts.length !== 1 || reOffered.prompts[0]!.path !== linked) {
          throw new Error('a removed checkout was not re-offered')
        }
        const reOffer = reOffered.prompts[0]!
        const injectedResolve = await panel('worktreePromptResolve',
          { sessionId: world.session.id, promptIds: [reOffer.id], action: 'add', path: linked }, requestSignal())
        if (injectedResolve.ok || injectedResolve.error.code !== 'panel/bad-request') {
          throw new Error('an injected path reached worktreePromptResolve')
        }
        const unknownResolve = await panel('worktreePromptResolve',
          { sessionId: world.session.id, promptIds: ['bogus'], action: 'add' }, requestSignal())
        if (!unknownResolve.ok) throw new Error('an unknown prompt id refused the whole batch')
        const unknownAnswer = worktreeResolveAnswerSchema.parse(unknownResolve.value)
        if (unknownAnswer.resolved.length !== 0 || unknownAnswer.skipped.length !== 1 ||
          unknownAnswer.skipped[0]!.id !== 'bogus' || unknownAnswer.skipped[0]!.code !== 'worktree/prompt-stale' ||
          worktreeAddReviews !== 3) {
          throw new Error('an unknown prompt id was not skipped without a review')
        }
        const resolveAdd = await panel('worktreePromptResolve',
          { sessionId: world.session.id, promptIds: ['missing', reOffer.id], action: 'add',
            accesses: [{ id: reOffer.id, access: 'read-only' }] }, requestSignal())
        if (!resolveAdd.ok) throw new Error(`worktreePromptResolve add refused: ${resolveAdd.error.code}`)
        const resolvedAnswer = worktreeResolveAnswerSchema.parse(resolveAdd.value)
        if (resolvedAnswer.resolved.length !== 1 || resolvedAnswer.skipped.length !== 1 ||
          resolvedAnswer.skipped[0]!.id !== 'missing' ||
          resolvedAnswer.skipped[0]!.code !== 'worktree/prompt-stale' ||
          resolvedAnswer.prompts.length !== 0 || resolvedAnswer.resolved[0]!.id !== reOffer.id ||
          resolvedAnswer.resolved[0]!.path !== linked || typeof resolvedAnswer.resolved[0]!.rootId !== 'string') {
          throw new Error('worktreePromptResolve did not resolve the offered checkout')
        }
        const resolveMember = resolvedAnswer.resolved[0]!.rootId!
        const resolvedView = await freshView()
        const resolvedList = await list()
        if (resolvedView.rows.length !== 1 || resolvedView.rows[0]!.member.id !== resolveMember ||
          resolvedView.rows[0]!.path !== linked || resolvedView.rows[0]!.member.access !== 'read-only' ||
          !resolvedList.ok || resolvedList.value.count !== 1 || resolvedList.value.roots[0]?.id !== resolveMember) {
          throw new Error('the panel worktree add does not match the management view')
        }
        const retracked = readSidecar(sidecarDir, primaryKey(primary), primary)
        const reMapping = retracked.ok ? retracked.document.worktreeRoots[0] : undefined
        if (!retracked.ok || !retracked.exists || retracked.document.revision !== 3 ||
          retracked.document.worktreeRoots.length !== 1 || reMapping?.rootId !== resolveMember ||
          reMapping.path !== linked || reMapping.mapRevision !== retracked.document.revision ||
          !Number.isSafeInteger(reMapping.registryRevision) ||
          reMapping.registryEpoch !== installedAuthority(ctx)!.host!.generation) {
          throw new Error('the panel worktree add was not tracked durably')
        }
        const replayResolve = await panel('worktreePromptResolve',
          { sessionId: world.session.id, promptIds: [reOffer.id], action: 'add' }, requestSignal())
        if (!replayResolve.ok) throw new Error('a replayed prompt id refused the batch')
        const replayAnswer = worktreeResolveAnswerSchema.parse(replayResolve.value)
        const replayList = await list()
        if (replayAnswer.resolved.length !== 0 || replayAnswer.skipped.length !== 1 ||
          replayAnswer.skipped[0]!.id !== reOffer.id || replayAnswer.skipped[0]!.code !== 'worktree/prompt-stale' ||
          worktreeAddReviews !== 4 || !replayList.ok || replayList.value.count !== 1) {
          throw new Error('a consumed prompt id was resolved again')
        }
        await setWorktrees(false)
        markWorktree('unregister')
        const removedResolved = await panel('remove', { sessionId: world.session.id, id: resolveMember }, requestSignal())
        const disabledList = await list()
        const preserved = readSidecar(sidecarDir, primaryKey(primary), primary)
        if (!removedResolved.ok || removedResolved.value.count !== 0 || !disabledList.ok || disabledList.value.count !== 0 ||
          !preserved.ok || !preserved.exists || preserved.document.revision !== 3 ||
          preserved.document.worktreeRoots.length !== 1 || preserved.document.worktreeRoots[0]!.rootId !== resolveMember) {
          throw new Error('a disabled reconciliation pruned the sidecar')
        }
        await setWorktrees(true)
        const gitConfig = join(primary, '.git', 'config')
        const originalConfig = readFileSync(gitConfig)
        let inactiveList: Awaited<ReturnType<typeof list>> | undefined
        try {
          appendFileSync(gitConfig, '[include]\n\tpath = inactive.conf\n')
          inactiveList = await list()
        } finally {
          writeFileSync(gitConfig, originalConfig)
        }
        const retained = readSidecar(sidecarDir, primaryKey(primary), primary)
        if (!inactiveList?.ok || inactiveList.value.count !== 0 ||
          !retained.ok || retained.document.revision !== 3 || retained.document.worktreeRoots.length !== 1) {
          throw new Error('an inactive primary checkout pruned the sidecar')
        }
        const finalList = await list()
        const pruned = readSidecar(sidecarDir, primaryKey(primary), primary)
        if (!finalList.ok || finalList.value.count !== 0 || !existsSync(linked) ||
          !pruned.ok || pruned.document.revision !== 4 || pruned.document.worktreeRoots.length !== 0 ||
          reviewed.join(',') !== 'add,add,add,add,access,remove,add,add,add,remove,add,remove') {
          throw new Error('the panel worktree root was not removed or pruned')
        }
        const capturedEnabled = discover.captureEnabled()
        if (typeof capturedEnabled !== 'function' || capturedEnabled() !== true) {
          throw new Error('an enabled worktree switch was not captured')
        }
        await setWorktrees(false)
        if (capturedEnabled() !== false || discover.captureEnabled() !== undefined) {
          throw new Error('a disabled worktree switch stayed captured')
        }
        await setWorktrees(true)
        const recapturedEnabled = discover.captureEnabled()
        if (capturedEnabled() !== false || typeof recapturedEnabled !== 'function' || recapturedEnabled() !== true) {
          throw new Error('a captured worktree switch check outlived its epoch')
        }
        // Explicit supervised cleanup: re-add the checkout, refuse while it
        // is present, refuse a path restored mid-approval, then remove only
        // the registration — the checkout on disk is never touched.
        markWorktree('cleanup-register')
        const cleanupPrompt = await promptNow()
        if (cleanupPrompt.prompts.length !== 1 || cleanupPrompt.prompts[0]!.path !== linked) {
          throw new Error('a pruned checkout was not re-offered for cleanup')
        }
        const cleanupOffer = cleanupPrompt.prompts[0]!
        const injectedCleanup = await panel('worktreeRootsCleanup',
          { sessionId: world.session.id, rootIds: [cleanupOffer.id], path: linked }, requestSignal())
        if (injectedCleanup.ok || injectedCleanup.error.code !== 'panel/bad-request') {
          throw new Error('an injected path reached worktreeRootsCleanup')
        }
        const cleanupAdd = await panel('worktreePromptResolve',
          { sessionId: world.session.id, promptIds: [cleanupOffer.id], action: 'add',
            accesses: [{ id: cleanupOffer.id, access: 'read-only' }] }, requestSignal())
        if (!cleanupAdd.ok) throw new Error(`worktreePromptResolve re-add refused: ${cleanupAdd.error.code}`)
        const cleanupAnswer = worktreeResolveAnswerSchema.parse(cleanupAdd.value)
        if (cleanupAnswer.resolved.length !== 1 || cleanupAnswer.skipped.length !== 0 ||
          cleanupAnswer.prompts.length !== 0 || cleanupAnswer.resolved[0]!.path !== linked ||
          typeof cleanupAnswer.resolved[0]!.rootId !== 'string') {
          throw new Error('the worktree re-add for cleanup did not resolve')
        }
        const cleanupMember = cleanupAnswer.resolved[0]!.rootId!
        const retrackedSidecar = readSidecar(sidecarDir, primaryKey(primary), primary)
        if (!retrackedSidecar.ok || retrackedSidecar.document.revision !== 5 ||
          retrackedSidecar.document.worktreeRoots.length !== 1 ||
          retrackedSidecar.document.worktreeRoots[0]!.rootId !== cleanupMember) {
          throw new Error('the re-added worktree was not tracked for cleanup')
        }
        markWorktree('cleanup-present')
        const presentCleanup = await panel('worktreeRootsCleanup',
          { sessionId: world.session.id, rootIds: [cleanupMember] }, requestSignal())
        if (!presentCleanup.ok || presentCleanup.value.removed.length !== 0 ||
          presentCleanup.value.skipped.length !== 1 ||
          presentCleanup.value.skipped[0]!.id !== cleanupMember ||
          presentCleanup.value.skipped[0]!.code !== 'worktree/not-eligible' ||
          presentCleanup.value.roots.count !== 1 || worktreeCleanupReviews !== 0 || worktreeAddReviews !== 5) {
          throw new Error('a present checkout was cleaned up')
        }
        const presentList = await list()
        if (!presentList.ok || (presentList.value.worktreeCleanupCount ?? 0) !== 0 ||
          presentList.value.roots[0]!.worktree !== undefined) {
          throw new Error('a present checkout was badged for cleanup')
        }
        const cleanupAway = linked + '-away'
        renameSync(linked, cleanupAway)
        try {
          // A disabled switch refuses the cleanup outright against the
          // missing row — no review, no re-admission on reopen.
          await setWorktrees(false)
          const disabledCleanup = await panel('worktreeRootsCleanup',
            { sessionId: world.session.id, rootIds: [cleanupMember] }, requestSignal())
          const disabledList = await list()
          await setWorktrees(true)
          if (disabledCleanup.ok || disabledCleanup.error.code !== 'worktree/not-enabled' ||
            worktreeCleanupReviews !== 0 || !disabledList.ok ||
            (disabledList.value.worktreeCleanupCount ?? 0) !== 0 ||
            disabledList.value.roots[0]!.worktree !== undefined) {
            throw new Error('a disabled worktree switch allowed cleanup')
          }
          // Re-enabled and still missing: the list badges exactly the one
          // tracked row as confirmed-missing and cleanup-eligible.
          const missingList = await list()
          const missingBadge = missingList.ok ? missingList.value.roots[0]!.worktree : undefined
          if (!missingList.ok || missingList.value.count !== 1 ||
            missingList.value.worktreeCleanupCount !== 1 ||
            missingList.value.roots[0]!.id !== cleanupMember ||
            missingBadge?.state !== 'directory-missing' || missingBadge.cleanupEligible !== true ||
            missingBadge.adminId !== retrackedSidecar.document.worktreeRoots[0]!.adminId ||
            missingBadge.path !== linked) {
            throw new Error('the missing checkout was not badged for cleanup')
          }
          // The first approval restores the checkout inside confirmRoots:
          // the submission must fail revision-conflict and commit nothing.
          markWorktree('cleanup-stale')
          const staleCleanup = await panel('worktreeRootsCleanup',
            { sessionId: world.session.id, rootIds: [cleanupMember] }, requestSignal())
          if (staleCleanup.ok || staleCleanup.error.code !== 'revision-conflict' ||
            worktreeCleanupReviews !== 1) {
            throw new Error('a restored checkout was cleaned up')
          }
          const stillListed = await list()
          const kept = readSidecar(sidecarDir, primaryKey(primary), primary)
          if (!stillListed.ok || stillListed.value.count !== 1 || !existsSync(linked) ||
            (stillListed.value.worktreeCleanupCount ?? 0) !== 0 ||
            stillListed.value.roots[0]!.worktree !== undefined ||
            !kept.ok || kept.document.revision !== 5 || kept.document.worktreeRoots.length !== 1) {
            throw new Error('the refused cleanup still committed')
          }
          renameSync(linked, cleanupAway)
          // The second approval drifts the mapping's adminId mid-flight:
          // the guard recheck maps it to a not-eligible skip, not a removal.
          const driftOriginal = readSidecar(sidecarDir, primaryKey(primary), primary)
          try {
            const driftedCleanup = await panel('worktreeRootsCleanup',
              { sessionId: world.session.id, rootIds: [cleanupMember] }, requestSignal())
            const driftedRow = await list()
            if (!driftedCleanup.ok || driftedCleanup.value.removed.length !== 0 ||
              driftedCleanup.value.skipped.length !== 1 ||
              driftedCleanup.value.skipped[0]!.id !== cleanupMember ||
              driftedCleanup.value.skipped[0]!.code !== 'worktree/not-eligible' ||
              driftedCleanup.value.roots.count !== 1 || worktreeCleanupReviews !== 2 ||
              !driftedRow.ok || driftedRow.value.count !== 1) {
              throw new Error('a drifted cleanup mapping still removed the member')
            }
          } finally {
            if (driftOriginal.ok) writeSidecar(sidecarDir, primaryKey(primary), driftOriginal.document)
          }
          markWorktree('cleanup-final')
          const finalCleanup = await panel('worktreeRootsCleanup',
            { sessionId: world.session.id, rootIds: [cleanupMember] }, requestSignal())
          const cleaned = readSidecar(sidecarDir, primaryKey(primary), primary)
          if (!finalCleanup.ok || finalCleanup.value.removed.length !== 1 ||
            finalCleanup.value.removed[0] !== cleanupMember || finalCleanup.value.skipped.length !== 0 ||
            finalCleanup.value.roots.count !== 0 ||
            (finalCleanup.value.roots.worktreeCleanupCount ?? 0) !== 0 ||
            Reflect.get(finalCleanup.value, 'correlation') !== undefined ||
            Reflect.get(finalCleanup.value, 'current') !== undefined ||
            Reflect.get(finalCleanup.value, 'signal') !== undefined ||
            worktreeCleanupReviews !== 3 ||
            !cleaned.ok || cleaned.document.worktreeRoots.length !== 0) {
            throw new Error('the missing worktree was not cleaned up')
          }
        } finally {
          if (existsSync(cleanupAway)) renameSync(cleanupAway, linked)
        }
        const afterCleanup = await list()
        const emptiedSidecar = readSidecar(sidecarDir, primaryKey(primary), primary)
        if (!afterCleanup.ok || afterCleanup.value.count !== 0 || !existsSync(linked) ||
          !emptiedSidecar.ok || emptiedSidecar.document.revision !== 6 ||
          emptiedSidecar.document.worktreeRoots.length !== 0 ||
          reviewed.join(',') !== 'add,add,add,add,access,remove,add,add,add,remove,add,remove,add,remove,remove,remove') {
          throw new Error('the worktree cleanup did not leave an empty registration')
        }
        markWorktree('verified')
      }
      phase = 'complete'
    }
    return { ctx, legacyRoot: join(base, 'legacy'), start, release, confirmRoots,
      ...((process.argv[5] === 'index-fault' || takeover) && { lookupApproved }) }
  } catch (error) {
    await release()
    throw error
  }
}
