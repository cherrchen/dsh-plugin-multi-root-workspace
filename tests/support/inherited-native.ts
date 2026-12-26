/** Isolated real DSH services. The supervised plugin owns all admission and dispatch. */
import { randomUUID } from 'node:crypto'
import type { rootOriginOf } from '../../src/production/root-gate.ts'
import type { Id, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { assertOutsideTempGrants } from './temp-workspace.ts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { loadRuntimeModule } from '../../scripts/lib/dsh-runtime.mjs'
import type { ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import Scope from '../../src/scope.ts'
import { mountCompat } from './compat.ts'
import { mountDshNativeWorld } from './lifecycle-fixtures.ts'
import { executeTool, installToolExecutor } from './tool-executor.ts'

export async function inheritedNativeFixture(base: string) {
  if (process.platform === 'darwin') {
    process.env.TMPDIR = join(base, 'scratch')
    mkdirSync(process.env.TMPDIR, { mode: 0o700 })
  }
  const primary = join(base, 'primary')
  const world = await mountDshNativeWorld(primary)
  const { ctx } = world
  let phase = 'load-services'
  const originalWrite = (world.fs as typeof ctx.fs).writeText
  const release = async () => {
    if (process.argv[5] === 'native-fixture' && phase !== 'complete') {
      writeFileSync(join(base, 'native-phase'), phase, { flag: 'wx' })
    }
    if (world.fs && (world.fs as typeof ctx.fs).writeText !== originalWrite) throw new Error('delegate was not restored')
    writeFileSync(join(base, 'delegate-restored'), 'yes', { flag: 'wx' })
    await world.dispose()
    await ctx.fiber.dispose()
  }
  try {
    await mountCompat(ctx)
    await ctx.plugin(Scope)
    ctx.provide('profileContext', { dir: primary } as never)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { get: () => primary, ensure: async () => primary } as never)
    await ctx.plugin(await loadRuntimeModule('@deepseek-ai/dsh-tool-fs') as never, {
      write: true, read: true, readImage: false, edit: false, applyPatch: false,
    } as never)
    const fs = world.fs as typeof ctx.fs
    const original = fs.writeText
    const prototype = Object.getPrototypeOf(fs)
    phase = 'attach-authority'
    async function start(host: ManagedHost, originOf: (id: string) => ReturnType<typeof rootOriginOf>) {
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
      const write = async (file_path: string, content: string) => await executeTool(ctx, {
        callId: randomUUID(), name: 'write', agent: { session: world.session } as never,
        args: { file_path, content }, signal: AbortSignal.timeout(20_000),
      }) as { isError?: boolean }
      phase = 'primary-write'
      const primaryWrite = await write(targetPath, 'isolated')
      if (primaryWrite.isError || readFileSync(targetPath, 'utf8') !== 'isolated') throw new Error('primary write failed')
      phase = 'primary-read'
      const read = await executeTool(ctx, { callId: randomUUID(), name: 'read', agent: { session: world.session } as never,
        args: { file_path: targetPath }, signal: AbortSignal.timeout(20_000) }) as { isError?: boolean }
      if (read.isError || !JSON.stringify(read).includes('isolated')) throw new Error('native read failed')
      const must = <T>(r: Result<T>) => {
        if (!r.ok) {
          if (['identity-unverified', 'admission-denied', 'session-stale', 'root-missing', 'invalid-ref',
            'timeout', 'cancelled', 'authority-unavailable'].includes(r.error.code)) phase += '-' + r.error.code
          throw new Error(r.error.code)
        }
        return r.value
      }
      const budget = { signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 }
      const origin = must(originOf(world.session.id))
      const api = host.authority!
      const submit = async (id: Id) => {
        const interaction = must(await api.bindInteraction(id, budget))
        const approved = must(await api.approve(id, interaction, budget))
        must(await api.submit(id, approved, randomUUID() as Id, budget))
      }
      phase = 'independent-denial'
      const extra = process.argv[4]!
      assertOutsideTempGrants(extra)
      const file = join(extra, 'once.txt')
      const policy = ctx.sandboxPolicy.resolve({ session: world.session as never })
      const target = await fs.resolve(file)
      const independent = async (fn: typeof original) => {
        try { await fn.call(fs, target, 'direct', undefined, budget.signal, policy) }
        catch (error) { if ((error as { code?: string }).code === 'FS_SANDBOX_DENIED') return }
        throw new Error('direct write was not denied by the native sandbox')
      }
      await independent(original)
      phase = 'add-member'
      const candidate = must(await api.bindCandidate(extra, budget))
      await submit(must(await api.propose({ kind: 'add', candidate, access: 'read-write', origin }, budget)).id)
      const member = must(await api.list(origin, budget)).rows[0]!.id
      phase = 'extra-write'
      const added = await write(file, 'one-shot')
      if (added.isError || readFileSync(file, 'utf8') !== 'one-shot') throw new Error('additional root write failed')
      if (policy.additionalWritableRoots?.length) throw new Error('policy escaped')
      const retained = fs.writeText
      await independent(original)
      await independent(retained)
      phase = 'remove-member'
      await submit(must(await api.propose({ kind: 'remove', member, origin }, budget)).id)
      await independent(retained)
      const revoked = await write(file, 'revoked')
      phase = 'verify-revocation'
      if (!revoked.isError || readFileSync(file, 'utf8') !== 'one-shot') throw new Error('revocation failed')
      phase = 'complete'
    }
    return { ctx, legacyRoot: join(base, 'legacy'), start, release }
  } catch (error) {
    await release()
    throw error
  }
}
