/** Real idle DSH context without either Native row. */
import { Context, symbols } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import Commands from '@deepseek-ai/dsh-commands'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { SessionStore, createTestSession } from './session.ts'
import { mountCompat } from './compat.ts'
import { checkWriteParents, checkEdits } from './write-parents.ts'
import { executeTool, installToolExecutor } from './tool-executor.ts'
import { loadRuntimeModule } from '../../scripts/lib/dsh-runtime.mjs'
import Scope from '../../src/scope.ts'
import type { ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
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
    async function exercise(host: ManagedHost) {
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
      await checkWriteParents(ctx, extra, (file, content) => write(content, file))
      const checkRevoked = await checkEdits(ctx, extra, session, (file, content) => write(content, file))
      if ((await command('remove 1'))?.kind !== 'success' || !(await write('revoked')).isError ||
        readFileSync(path, 'utf8') !== 'enhanced') throw new Error('revoke')
      await checkRevoked()
    }
    async function start(host: ManagedHost) {
      try { await exercise(host) }
      catch (error) {
        const known = ['pair', 'before', 'unexpected sandbox capability', 'add', 'direct', 'write', 'revoke',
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
