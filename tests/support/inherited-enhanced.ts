/** Real idle DSH context without either Native row. */
import { Context, symbols } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import Commands from '@deepseek-ai/dsh-commands'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { SessionStore, createTestSession } from './session.ts'
import { mountCompat } from './compat.ts'
import { checkWriteParents, checkEdits } from './write-parents.ts'
import { executeTool, installToolExecutor } from './tool-executor.ts'
import { loadRuntimeModule } from '../../scripts/lib/dsh-runtime.mjs'
import Scope from '../../src/scope.ts'
import type { ManagedHost, supervisedFiles } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { exerciseSupervisedFiles } from './supervised-files.ts'
import { installedAuthority } from '../../src/production/installed-authority.ts'
import { readInstalledRoots, type rootOriginOf } from '../../src/production/root-gate.ts'
import type { ConfirmRoots } from '../../src/production/managed-change.ts'
import { validateEnhancedPair } from '@dsh-plugin-multi-root-workspace/execution/enhanced'

export async function inheritedEnhancedFixture(base: string) {
  const primary = join(base, 'primary')
  const ctx = new Context()
  const release = async () => { await ctx.fiber.dispose() }
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: primary })
    await ctx.plugin(SessionStore)
    const continuity = process.argv[5] === 'continuity-mode'
    const session = createTestSession(ctx, (continuity ? randomUUID() : 'session-live') as never, { meta: { cwd: primary } })
    await mountCompat(ctx)
    const activity = process.argv[5] === 'context-activity-mode'
    const joint = activity || process.argv[5] === 'context-joint-mode'
    const contextHome = process.argv[5] === 'context-home-mode'
    const contextTest = joint || contextHome || process.argv[5] === 'context-mode'
    if (contextHome) mkdirSync(join(base, 'context-home'), { mode: 0o700 })
    await ctx.plugin(Scope, contextHome ? { dshHome: join(base, 'context-home'), toolAccess: { bash: 'read-only' } } : {})
    ctx.provide('profileContext', { dir: primary } as never)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { get: () => primary, ensure: async () => primary, ...(joint ? { environment: () => undefined } : {}) } as never)
    if (contextTest) await ctx.plugin((await import('@deepseek-ai/dsh-agent')).default)
    if (joint) await ctx.plugin((await import('@deepseek-ai/dsh-skill')).default)
    const exerciseSkills = process.argv[5] === 'skills-mode'
      ? await (await import('./inherited-skills.ts')).mountSkills(ctx, true) : undefined
    await ctx.plugin(Commands)
    const confirmRoots: ConfirmRoots = async ({ plan, request }) => ({ id: plan.id, digest: plan.digest, request })
    type Files = Omit<NonNullable<ReturnType<typeof supervisedFiles>>, 'skills'>
    type Skills = NonNullable<ReturnType<typeof supervisedFiles>>['skills']
    const fileBudget = () => ({ signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 })
    async function exercise(host: ManagedHost, originOf: (id: string) => ReturnType<typeof rootOriginOf>, files: Files, skills: Skills) {
      const readFile = files.read
      const raw = (o: object) => Reflect.get(o, symbols.original) ?? o
      const fs = raw(ctx.fs)
      const sandbox = raw(ctx.sandbox)
      const pair = validateEnhancedPair(fs, sandbox)
      if (!pair.ok || !ctx.get('multiRootProviders') || host.enhanced?.pair.boot !== pair.value.boot ||
        host.nativePlanA || host.currentState().effective !== 'enhanced' || !host.currentState().ready) throw new Error('pair')
      await ctx.plugin(await loadRuntimeModule('@deepseek-ai/dsh-tool-fs') as never, {
        write: true, read: false, readImage: false, edit: true, applyPatch: false,
      } as never)
      const extra = process.argv[4]!
      const path = join(extra, 'enhanced.txt')
      const command = async (input: string) => (await ctx.commands.execute({ session } as never,
        '/workspace-folders ' + input, [], AbortSignal.timeout(20_000)))?.result
      const write = async (content: string, target = path) => await executeTool(ctx, {
        callId: randomUUID(), name: 'write', agent: { session } as never,
        args: { file_path: target, content }, signal: AbortSignal.timeout(20_000),
      }) as { isError?: boolean }
      if (continuity && existsSync(join(base, 'enhanced-member'))) {
        const current = originOf(session.id)
        if (!current.ok) throw new Error('restart origin')
        const empty = await readInstalledRoots(ctx, current.value, fileBudget(), 'management')
        if (!empty.ok || empty.value.rows.length || !(await write('restart')).isError) throw new Error('grant revived')
        const old = JSON.parse(readFileSync(join(base, 'enhanced-member'), 'utf8'))
        const denied = await readFile(current.value, { kind: 'additional', rootId: old.id }, ['native.txt'], fileBudget())
        const target = join(extra, 'enhanced-restart.txt')
        if (denied.ok || 'value' in denied || !(await write('restart', target)).isError || existsSync(target) ||
          readFileSync(join(extra, 'enhanced.txt'), 'utf8') !== 'enhanced' ||
          readFileSync(join(extra, 'native.txt'), 'utf8') !== 'native' ||
          readFileSync(join(extra, 'projection.txt'), 'utf8') !== 'verified') throw new Error('restart effects')
        const { hostRun: run, gen } = empty.value.version
        const mode = host.currentState().effective
        writeFileSync(join(base, 'enhanced-restart-member'), JSON.stringify({ run, gen, mode }), { flag: 'wx' })
        return
      }
      if (!(await write('before')).isError || existsSync(path)) throw new Error('before')
      let unverified = false
      try { await sandbox.confine(['true'], ctx.sandboxPolicy.resolve({ session })) }
      catch (error) { unverified = error instanceof Error && 'code' in error && error.code === 'not-admitted' }
      if (!unverified) throw new Error('unexpected sandbox capability')
      if (continuity) {
        const current = originOf(session.id)
        if (!current.ok || originOf('session-live').ok) throw new Error('session reuse')
        const previous = JSON.parse(readFileSync(join(base, 'native-origin'), 'utf8'))
        const stale = await readInstalledRoots(ctx, previous, fileBudget(), 'management')
        if (stale.ok || stale.error.code !== 'session-stale' || previous.hostRun === current.value.hostRun ||
          previous.session === current.value.session) throw new Error('session reuse')
        const locked = await readInstalledRoots(ctx, current.value, fileBudget(), 'management')
        const row = locked.ok && locked.value.rows[0]
        if (!locked.ok || !row || locked.value.rows.length !== 1 || !row.restoreRequired ||
          row.member.access !== 'read-write' || row.path !== extra || row.member.state !== 'available' ||
          locked.value.version.rev !== '1') throw new Error('locked grant')
        const memberRoot = { kind: 'additional' as const, rootId: row.member.id }
        const rejectOldRead = async () => {
          const result = await readFile(previous, memberRoot, ['native.txt'], fileBudget())
          if (result.ok || 'value' in result) throw new Error('stale Files delivery')
        }
        await rejectOldRead()
        const { hostRun: run, gen } = locked.value.version
        writeFileSync(join(base, 'enhanced-member'), JSON.stringify({
          run, gen, id: row.member.id, incarnation: row.incarnation,
        }), { flag: 'wx' })
        if ((await command('restore 1'))?.kind !== 'success') throw new Error('restore')
        const active = await readInstalledRoots(ctx, current.value, fileBudget(), 'management')
        const restored = active.ok && active.value.rows[0]
        if (!active.ok || !restored || restored.restoreRequired || restored.member.id !== row.member.id ||
          restored.incarnation === row.incarnation || active.value.version.rev !== '2') throw new Error('restored grant')
        await rejectOldRead()
        // Observe the original admission without changing its inputs or result.
        const api = installedAuthority(ctx)!.host!.facade
        const admit = api.admitExecution!
        let projected = false
        api.admitExecution = async (invocation, budget) => {
          const result = await admit(invocation, budget)
          if (result.ok) {
            const frame = result.value
            projected ||= frame.mode === 'enhanced' && frame.origin.hostRun === run &&
              frame.admission.stamps.some(stamp => stamp.hostRun === run && stamp.gen === gen && stamp.rev === '2') &&
              frame.admission.rights.some(right => right.target.member === restored.member.id && right.access === 'write') &&
              frame.rows.some(item => item.member === restored.member.id && item.incarnation === restored.incarnation &&
                item.state === 'available' && item.access === 'read-write' && item.canonical === extra)
          }
          return result
        }
        try {
          const target = join(extra, 'projection.txt')
          if ((await write('verified', target)).isError || !projected ||
            readFileSync(target, 'utf8') !== 'verified') throw new Error('execution projection')
        } finally { api.admitExecution = admit }
        const native = await readFile(current.value, { kind: 'additional', rootId: row.member.id }, ['native.txt'], fileBudget())
        if (!native.ok || native.value.text !== 'native') throw new Error('Native read')
      } else {
        const added = await command('add "' + extra + '" --read-write')
        if (added?.kind !== 'success' || !added.text.includes('Enhanced write available')) throw new Error('add')
      }
      let refused = false
      try { await fs.writeText({ displayPath: path, targetKey: path }, 'direct') } catch { refused = true }
      if (!refused || existsSync(path)) throw new Error('direct')
      const exclusive = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const }))
      try {
        if ((await write('enhanced')).isError || !(await write('overwrite')).isError ||
          readFileSync(path, 'utf8') !== 'enhanced') throw new Error('write')
      } finally { exclusive() }
      const ref = originOf(session.id)
      if (!ref.ok) throw new Error('missing supervised file origin')
      const view = await host.authority!.management(ref.value, fileBudget())
      const member = view.ok ? view.value.rows[0]?.member.id : undefined
      if (!view.ok || typeof member !== 'string') throw new Error('missing managed member')
      if (process.argv[5] === 'files-mode') {
        const enhancedRead = await readFile(ref.value, { kind: 'additional', rootId: member }, ['enhanced.txt'], fileBudget())
        if (!enhancedRead.ok || enhancedRead.value.text !== 'enhanced') throw new Error('supervised enhanced read failed')
        mkdirSync(join(extra, 'sub'))
        await exerciseSupervisedFiles(files, ref.value, { kind: 'additional', rootId: member }, { file: 'enhanced.txt', text: 'enhanced', dir: ['sub'] }, fileBudget)
      }
      if (process.argv[5] === 'skills-mode') {
        const named = await command('alias-id 1 extra-root')
        if (named?.kind !== 'success') throw new Error('alias-id change failed')
        mkdirSync(join(extra, '.agents', 'skills', 'review'), { recursive: true })
        writeFileSync(join(extra, '.agents', 'skills', 'review', 'SKILL.md'),
          '---\nname: review\ndescription: review changes\n---\nenhanced body\n')
        const enhancedCatalog = await skills.listCatalog(ref.value, fileBudget())
        const enhancedInvoke = await skills.getInvocation(ref.value, fileBudget(), '/extra-root:review')
        if (!enhancedCatalog.ok || enhancedCatalog.value.skills.length !== 1 ||
          enhancedCatalog.value.skills[0]!.aliasId !== 'extra-root' || enhancedCatalog.value.skills[0]!.rootId !== member ||
          !enhancedInvoke.ok || enhancedInvoke.value.content !== 'enhanced body\n') {
          throw new Error('supervised skills catalog failed')
        }
        await exerciseSkills!(session, skills, ref.value, fileBudget, join(extra, '.agents', 'skills', 'second.md'))
        const skilled = await command('skills 1 off')
        if (skilled?.kind !== 'success') throw new Error('skills management failed')
        const emptyCatalog = await skills.listCatalog(ref.value, fileBudget())
        const deniedInvoke = await skills.getInvocation(ref.value, fileBudget(), '/extra-root:review')
        if (!emptyCatalog.ok || emptyCatalog.value.skills.length !== 0 || deniedInvoke.ok) {
          throw new Error('disabled skills were still served')
        }
        const managedView = await host.authority!.management(ref.value, fileBudget())
        const managedRow = managedView.ok ? managedView.value.rows[0] : undefined
        if (!managedView.ok || managedRow?.member.id !== member || managedRow.aliasId !== 'extra-root' ||
          managedRow.skillsEnabled !== false || managedRow.member.access !== 'read-write') throw new Error('management view missed the edits')
      }
      const completed = (phase: string) => writeFileSync(join(base, 'completed-' + phase), '', { flag: 'wx' })
      const afterRemoval = joint ? await (await import('./inherited-joint.ts')).jointContext(
        ctx, ref.value, extra, files, skills, async input => (await command(input))?.kind === 'success',
        async target => !!(await write('denied', target)).isError, activity, completed) : undefined
      if (joint && !activity) completed('catalog')
      if (contextHome) completed('installed')
      const checkContext = (contextTest && !activity) || process.argv[5] === 'skills-mode'
        ? await (await import('./inherited-context.ts')).exerciseContext(ctx, session, ref.value, extra, contextTest, contextHome ? join(base, 'context-home') : undefined, joint,
          contextHome ? () => completed('request') : undefined) : undefined
      if (joint && !activity) completed('request')
      let checkRevoked: Awaited<ReturnType<typeof checkEdits>> | undefined
      if (process.argv[5] === 'switch-mode') {
        await checkWriteParents(ctx, extra, (file, content) => write(content, file))
        checkRevoked = await checkEdits(ctx, extra, session, (file, content) => write(content, file))
      }
      const remove = async () => (await command('remove 1'))?.kind === 'success'
      if (joint && !activity) await (await import('./inherited-joint.ts')).revokeDuringDiscovery(ctx, primary, remove)
      else if (!await remove()) throw new Error('revoke')
      if (!(await write('revoked')).isError ||
        readFileSync(path, 'utf8') !== 'enhanced') throw new Error('revoke')
      await checkContext?.()
      await afterRemoval?.()
      if (continuity) {
        const empty = await readInstalledRoots(ctx, ref.value, fileBudget(), 'management')
        const denied = await readFile(ref.value, { kind: 'additional', rootId: member }, ['native.txt'], fileBudget())
        if (!empty.ok || empty.value.rows.length || denied.ok || 'value' in denied) throw new Error('revoked grant')
      }
      if (process.argv[5] === 'files-mode') {
        const revokedRead = await readFile(ref.value, { kind: 'additional', rootId: member }, ['enhanced.txt'], fileBudget())
        if (revokedRead.ok) throw new Error('revoked member read was not refused')
        const revokedList = await files.list(ref.value, { kind: 'additional', rootId: member }, [], fileBudget())
        const revokedStat = await files.stat(ref.value, { kind: 'additional', rootId: member }, ['enhanced.txt'], fileBudget())
        const revokedBytes = await files.readBytes(ref.value, { kind: 'additional', rootId: member }, ['enhanced.txt'], fileBudget(), 0, 2)
        const revokedSearch = await files.search(ref.value, { kind: 'additional', rootId: member }, [], fileBudget(), 'enhanced.txt')
        if (revokedList.ok || 'value' in revokedList || revokedStat.ok || 'value' in revokedStat ||
          revokedBytes.ok || 'value' in revokedBytes || revokedSearch.ok || 'value' in revokedSearch) {
          throw new Error('revoked member operation delivered a value')
        }
      }
      if (process.argv[5] === 'skills-mode') {
        const revokedCatalog = await skills.listCatalog(ref.value, fileBudget())
        const revokedInvoke = await skills.getInvocation(ref.value, fileBudget(), '/extra-root:review')
        if ((revokedCatalog.ok && revokedCatalog.value.skills.length !== 0) ||
          revokedInvoke.ok || 'value' in revokedInvoke) {
          throw new Error('revoked member operation delivered a value')
        }
      }
      await checkRevoked?.()
    }
    async function start(host: ManagedHost, originOf: (id: string) => ReturnType<typeof rootOriginOf>, files: Files, skills: Skills) {
      try { await exercise(host, originOf, files, skills) }
      catch (error) {
        const known = ['context-pin-moved', 'context-pin-stale', 'context-pin-sharing', 'context-stale-object', 'context-epoch', 'context-abort', 'context-request', 'context-loop', 'context-log', 'context-host', 'context-probe', 'context-missing', 'context-copy', 'context-cancel',
          'context-review', 'context-content', 'context-duplicate', 'context-touch', 'context-home', 'context-route',
          'context-withdraw', 'context-reapply', 'context-revoke', 'context-old-route', 'context-last',
          'restart effects', 'stale Files delivery', 'execution projection', 'session reuse', 'locked grant', 'restore', 'restored grant', 'Native read', 'revoked grant',
          'pair', 'before', 'unexpected sandbox capability', 'add', 'direct', 'write', 'revoke',
          'alias-id change failed', 'supervised skills catalog failed', 'skills management failed',
          'disabled skills were still served', 'management view missed the edits',
          'missing supervised file origin', 'missing managed member', 'supervised enhanced read failed',
          'revoked member read was not refused', 'revoked member operation delivered a value',
          'supervised list missed the fixture file', 'supervised stat returned the wrong file attributes',
          'a root stat without components was not refused', 'supervised stat returned the wrong directory attributes',
          'supervised readBytes returned the wrong slice', 'supervised readBytes past EOF was not empty',
          'a negative byte range was accepted', 'a parent escape component was accepted',
          'a copied origin reached readBytes', 'supervised search missed the fixture file',
          'a copied origin reached search', 'an empty search query was accepted',
          'parent publication failed', 'parent replacement not refused', 'exclusive write contention',
          'edit setup', 'unsupported edit', 'ambiguous edit', 'stale edit', 'replace-all', 'revoked edit']
        const phase = error instanceof Error && (known.includes(error.message) || /^joint-[a-z-]+$/.test(error.message)) ? error.message : 'unexpected-error'
        writeFileSync(join(base, 'enhanced-phase'), phase, { flag: 'wx' })
        throw error
      }
    }
    return { ctx, legacyRoot: join(base, 'legacy'), release, start, confirmRoots }
  } catch (error) { await release(); throw error }
}
