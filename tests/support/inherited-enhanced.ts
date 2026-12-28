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
import type { rootOriginOf } from '../../src/production/root-gate.ts'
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
    const session = createTestSession(ctx, 'session-live' as never, { meta: { cwd: primary } })
    await mountCompat(ctx)
    await ctx.plugin(Scope)
    ctx.provide('profileContext', { dir: primary } as never)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { get: () => primary, ensure: async () => primary } as never)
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
      if (!(await write('before')).isError || existsSync(path)) throw new Error('before')
      let unverified = false
      try { await sandbox.confine(['true'], ctx.sandboxPolicy.resolve({ session })) }
      catch (error) { unverified = error instanceof Error && 'code' in error && error.code === 'not-admitted' }
      if (!unverified) throw new Error('unexpected sandbox capability')
      const added = await command('add "' + extra + '" --read-write')
      if (added?.kind !== 'success' || !added.text.includes('Enhanced write available')) throw new Error('add')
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
      let checkRevoked: Awaited<ReturnType<typeof checkEdits>> | undefined
      if (process.argv[5] === 'switch-mode') {
        await checkWriteParents(ctx, extra, (file, content) => write(content, file))
        checkRevoked = await checkEdits(ctx, extra, session, (file, content) => write(content, file))
      }
      if ((await command('remove 1'))?.kind !== 'success' || !(await write('revoked')).isError ||
        readFileSync(path, 'utf8') !== 'enhanced') throw new Error('revoke')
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
        const known = ['pair', 'before', 'unexpected sandbox capability', 'add', 'direct', 'write', 'revoke',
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
        const phase = error instanceof Error && known.includes(error.message) ? error.message : 'unexpected-error'
        writeFileSync(join(base, 'enhanced-phase'), phase, { flag: 'wx' })
        throw error
      }
    }
    return { ctx, legacyRoot: join(base, 'legacy'), release, start, confirmRoots }
  } catch (error) { await release(); throw error }
}
