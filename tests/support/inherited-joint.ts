import type { Context } from '@deepseek-ai/cordis'
import type { supervisedFiles } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installOpsSetting } from './ops-settings.ts'
import { installedAuthority } from '../../src/production/installed-authority.ts'
import Ops from '../../src/ops-compatibility.ts'
import { getProductionRuntime } from '../../src/production/runtime.ts'

type Ports = NonNullable<ReturnType<typeof supervisedFiles>>

export async function jointContext(ctx: Context, origin: OriginRef, extra: string, files: Omit<Ports, 'skills'>,
  skills: Ports['skills'], command: (input: string) => Promise<boolean>, refused: (path: string) => Promise<boolean>, activity: boolean,
  completed: (phase: string) => void) {
  const runtime = await getProductionRuntime(ctx)
  if (!runtime.ok) throw new Error('joint-host')
  const { context, ops, lsp } = runtime.value.composition
  const budget = () => ({ signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 })
  const { createTestSession } = await import('./session.ts')
  const survivor = createTestSession(ctx, 'review-survivor' as never,
    { meta: { cwd: ctx.sessions.get(origin.session as never)!.header.cwd } })
  if (!ctx.get('llm')) await ctx.plugin((await import('@deepseek-ai/dsh-llm')).default)
  if (!ctx.get('shell')) ctx.provide('shell', { sandboxMode: 'workspace-write',
    run() { throw new Error('joint-no-execution') }, start() { throw new Error('joint-no-execution') },
    resolve() { throw new Error('joint-no-execution') } } as never)
  await ctx.plugin((await import('@deepseek-ai/dsh-user-approval')).default, { policy: 'ask' })
  await ctx.plugin((await import('@deepseek-ai/dsh-permission-presets')).default, {
    presets: {
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'Workspace' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never', name: 'Full' },
    }, defaultPreset: 'workspace-write',
  })
  const presets = ctx.permissionPresets
  if (presets.names.includes('auto')) throw new Error('joint-review-default')
  const update = installOpsSetting(ctx, false)
  const fiber = await ctx.plugin(Ops, { enabled: false })
  if (ops.isEnabled() || ops.captureToken()) throw new Error('joint-default')
  update(true)
  const old = ops.captureToken()
  const generation = ops.status().generation
  if (!old || ctx.multiRootOpsCompatibility.token !== old) throw new Error('joint-token')
  update(false)
  if (ops.captureToken() || ops.status().generation === generation) throw new Error('joint-off')
  update(true)
  if (!ops.captureToken() || ops.captureToken() === old || ops.status().generation === generation) throw new Error('joint-aba')
  const authority = installedAuthority(ctx)!.host!.facade
  const admit = authority.admitExecution!
  let rotated = false
  authority.admitExecution = async (input, limit) => {
    const result = await admit(input, limit)
    if (input.tool === 'write' && result.ok && !rotated) {
      rotated = true
      update(false)
      update(true)
    }
    return result
  }
  try {
    const path = join(extra, 'stale-ops')
    if (!await refused(path) || !rotated || existsSync(path) || ops.activeCallCount()) throw new Error('joint-stale')
  } finally { authority.admitExecution = admit }
  update(false)
  // Route only the compiled fork URL to its exact source in this tsx child.
  // The real Loader entry selects the baseline and verifies execution copies.
  const { createRequire, registerHooks } = await import('node:module')
  const require = createRequire(import.meta.url)
  const loaderRequire = createRequire(require.resolve('@deepseek-ai/cordis/package.json'))
  const { default: Loader } = await import(pathToFileURL(loaderRequire.resolve('@deepseek-ai/cordis-plugin-loader')).href)
  ctx.baseUrl = import.meta.url
  await ctx.plugin(Loader)
  const moduleName = '@dsh-electron/dsh-plugin-multi-root-workspace/auto-review'
  const entry = await import('../../src/auto-review/entry.ts')
  const url = new URL('../../src/auto-review/auto-review-current.js', import.meta.url).href
  ctx.loader.import = async (name: string) => {
    if (name !== moduleName) throw new Error('joint-loader-name')
    return entry
  }
  const select = async (enabled: boolean) => {
    // A synchronous resolve hook also intercepts host package resolution during
    // live checks. Only the loader transition needs the source redirect.
    const hook = registerHooks({ resolve(specifier, context, next) {
      return next(specifier === url ? new URL('../../src/auto-review/current/fork.ts', import.meta.url).href : specifier, context)
    } })
    try {
      await ctx.loader.root.update([{ id: 'multi-root-auto-review', name: moduleName, disabled: !enabled }])
      await ctx.loader.await()
    } finally { hook.deregister() }
    if (presets.names.includes('auto') !== enabled || !!ctx.get('multiRootReviewContext') !== enabled) {
      throw new Error('joint-loader-state')
    }
  }
  await select(false)
  await select(true)
  const pending = join(extra, 'pending')
  mkdirSync(pending)
  writeFileSync(join(pending, 'AGENTS.md'), 'only for review')
  const snapshot = () => context.reviewSnapshot({ origin, budget: budget(), targetPaths: [join(pending, 'deeper', 'file.ts')] })
  const good = await snapshot()
  if (!good.ok || !good.value.instructions.some(row => row.text.includes('only for review'))) throw new Error('joint-review-source')
  const interrupted = snapshot()
  update(true)
  update(false)
  const changed = await interrupted
  if (changed.ok || changed.error.code !== 'review-context/ops-generation-changed') throw new Error('joint-review-aba')
  if (!(await snapshot()).ok) throw new Error('joint-review-retry')
  const session = ctx.sessions.get(origin.session as never)!
  const agent = { id: session.id, session, ctx } as import('@deepseek-ai/dsh-agent').Agent
  const leave = ctx.agents.enter(agent)
  const service = ctx.multiRootReviewContext
  if (!presets.names.includes('auto')) throw new Error('joint-review-registration')
  presets.set(survivor, 'auto')
  if (presets.current(survivor) !== 'auto') throw new Error('joint-review-select')
  const exec = { name: 'write', agent, arguments: { file_path: join(pending, 'deeper', 'file.ts'), content: 'unused' } }
  const build = () => ctx.multiRootReviewContext.build(exec, budget().signal)
  const checked = await build().catch(() => {
    throw new Error('joint-review-build')
  })
  const assertCurrent = () => ctx.multiRootReviewContext.assertCurrent(exec, checked, budget().signal)
  if (!checked.environment.writableRoots.includes(extra) || !checked.constraints.some(row => row.text.includes('only for review')) ||
    existsSync(join(pending, 'deeper', 'file.ts'))) throw new Error('joint-review-projection')
  await assertCurrent().catch(() => { throw new Error('joint-review-current') })
  writeFileSync(join(pending, 'AGENTS.md'), 'changed')
  if (await assertCurrent().then(() => true, () => false)) throw new Error('joint-review-edit')
  writeFileSync(join(pending, 'AGENTS.md'), 'only for review')
  update(true)
  update(false)
  if (await assertCurrent().then(() => true, () => false)) throw new Error('joint-review-generation')
  completed('review')
  // Replay and late-result probes share the same live Agent sessions for
  // their entire history. Keep the catalog journey on its own installation.
  if (activity) {
    await (await import('./inherited-review-ops.ts')).reviewWhileEnabled(ctx, session.header.cwd!, extra, update, command, completed)
  } else {
    // Exercise both replacement generations here too. No simulated receipts.
    if (!await command('remove 1') || !await command('add "' + extra + '" --read-only') ||
      !await command('remove 1') || !await command('add "' + extra + '" --read-write') ||
      !await command('skills 1 on')) throw new Error('joint-activity-restore')
  }
  await select(false)
  if (presets.current(survivor) !== 'danger-full-access') throw new Error('joint-review-migration')
  if (await service.build(exec, budget().signal).then(() => true, () => false)) throw new Error('joint-review-closed')
  await select(true)
  if (await service.build(exec, budget().signal).then(() => true, () => false)) throw new Error('joint-old-service')
  if (!(await build()).constraints.length || await assertCurrent().then(() => true, () => false)) {
    throw new Error('joint-review-reopen')
  }
  if (presets.current(survivor) !== 'danger-full-access') throw new Error('joint-review-reselect')
  await select(false)
  leave()
  process.stderr.write('context-loop review=fork,build,current,edited,aba,off,migrated,reopen,close\n')
  if ((await snapshot()).ok) throw new Error('joint-review-off')

  if (activity) {
    await fiber.dispose()
    if (ops.captureToken() || ops.isEnabled()) throw new Error('joint-dispose')
    return
  }

  let enabled = true
  ctx.provide('multiRootSkills', { get enabled() { return enabled } } as never)
  ctx.skills.register({ name: 'primary-skill', description: 'primary', content: 'native', source: 'runtime' })
  const sibling = join(dirname(extra), 'second-root')
  function seed(dir: string, folder: string, body: string) {
    const root = join(dir, folder, 'skills')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'sample.md'), '---\nname: sample\ndescription: test skill\n---\n' + body + '\n')
  }
  seed(extra, '.dsh', 'skill-body-marker')
  seed(sibling, '.agents', 'other')
  if (!await command('alias-id 1 alpha') || !await command('add "' + sibling + '" --read-only') ||
    !await command('alias-id 2 beta') || !await command('skills 2 on')) throw new Error('joint-setup')
  const get = (alias: string) => skills.getInvocation(origin, budget(), '/' + alias + ':sample')
  async function matrix(beta: boolean) {
    for (enabled of [true, false, true]) {
      // The three reads share one stable setting. Finish the whole batch
      // before rotating it or changing either grant.
      const results = await Promise.allSettled([
        skills.listCatalog(origin, budget()), get('alpha'), get('beta'),
      ])
      const failures = results.flatMap(row => row.status === 'rejected' ? [row.reason] : [])
      if (failures.length) throw new AggregateError(failures, 'joint-skills-reads')
      const value = <T>(row: PromiseSettledResult<T>) => {
        if (row.status === 'rejected') throw row.reason
        return row.value
      }
      const catalog = value(results[0])
      const alpha = value(results[1])
      const second = value(results[2])
      const expected = enabled ? beta ? 'alpha:sample,beta:sample' : 'alpha:sample' : ''
      if (!catalog.ok) throw new Error(enabled ? 'joint-catalog-on' : 'joint-catalog-off')
      if (catalog.value.skills.map(row => row.name).sort().join(',') !== expected) {
        throw new Error(enabled ? beta ? 'joint-list-both' : 'joint-list-single' : 'joint-list-off')
      }
      if (alpha.ok !== enabled || (!alpha.ok && alpha.error.code !== 'unknown-skill')) throw new Error('joint-get-alpha')
      if (second.ok !== (enabled && beta) || (!second.ok && second.error.code !== 'unknown-skill')) throw new Error('joint-get-beta')
      if ((await ctx.skills.get('primary-skill'))?.content !== 'native') throw new Error('joint-native')
    }
  }
  await matrix(true)
  const denied = join(sibling, 'must-not-exist')
  if (!await refused(denied) || existsSync(denied)) throw new Error('joint-readonly')
  if (!await command('skills 2 off')) throw new Error('joint-disable')
  await matrix(false)
  if (!await command('remove 2')) throw new Error('joint-remove')
  const first = await get('alpha')
  if (!first.ok) throw new Error('joint-alpha')
  const target = { kind: 'additional' as const, rootId: first.value.rootId }
  const read = (root = target) => files.read(origin, root, ['enhanced.txt'], budget())
  const route = () => lsp.route({ origin, filePath: join(extra, 'enhanced.txt'), budget: budget() })
  const before = await read()
  const initial = await route()
  if (!before.ok || before.value.text !== 'enhanced' || !initial.ok || initial.value.kind !== 'additional' ||
    initial.value.rootIncarnation !== first.value.rootIncarnation) throw new Error('joint-initial')
  return async () => {
    const revoked = await get('alpha')
    if (revoked.ok || revoked.error.code !== 'unknown-skill' || (await read()).ok || (await route()).ok) {
      throw new Error('joint-revoked')
    }
    seed(extra, '.dsh', 'replacement')
    if (!await command('add "' + extra + '" --read-only') || !await command('alias-id 1 alpha') ||
      !await command('skills 1 on')) throw new Error('joint-readd')
    const next = await get('alpha')
    const routed = await route()
    const prepared = await context.prepareStep({ origin, budget: budget() })
    if (!next.ok || next.value.content.trim() !== 'replacement' || next.value.rootIncarnation === first.value.rootIncarnation ||
      !routed.ok || routed.value.kind !== 'additional' || routed.value.rootIncarnation !== next.value.rootIncarnation ||
      !prepared.ok || !prepared.value.messages.some(row => row.content.includes('new instructions')) ||
      (await read()).ok || !(await read({ ...target, rootId: next.value.rootId })).ok) throw new Error('joint-replaced')
    await select(true)
    await (await import('./inherited-review-ops.ts')).reviewReadOnly(ctx, session.header.cwd!, extra, update)
    await select(false)
    await fiber.dispose()
    if (ops.captureToken() || ops.isEnabled()) throw new Error('joint-dispose')
    const { revokeAtDelivery } = await import('./inherited-request.ts')
    await revokeAtDelivery(ctx, session.header.cwd!, extra, command)
  }
}

/** Stop a real Skills discovery while the workspace command removes its root. */
export async function revokeDuringDiscovery(ctx: Context, primary: string, remove: () => Promise<boolean>) {
  const { createTestSession } = await import('./session.ts')
  const { agentEvents } = await import('@deepseek-ai/dsh-agent')
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const session = createTestSession(ctx, 'context-pause' as never, { meta: { cwd: primary } })
  const agent = { id: session.id, session, ctx } as import('@deepseek-ai/dsh-agent').Agent
  const leave = ctx.agents.enter(agent)
  const facade = installedAuthority(ctx)!.host!.facade
  const original = facade.admitExecution!
  const entered = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  try {
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'preserve /alpha:sample' }] })]
    facade.admitExecution = async (input, budget) => {
      if (input.tool === 'skills') {
        entered.resolve()
        await proceed.promise
      }
      return original(input, budget)
    }
    const pending = agentEvents(ctx, agent).waterfall('agent/pre-step',
      { turn: 1, step: 1, messages, signal: AbortSignal.timeout(20_000) }, async () => ({ kind: 'enter' as const, messages }))
    await Promise.race([entered.promise, pending.then(() => { throw new Error('joint-no-wait') })])
    if (!await remove()) throw new Error('joint-remove')
    proceed.resolve()
    const result = await pending
    if (result.kind !== 'enter' || result.messages.length !== 1 || result.messages[0] !== messages[0]) {
      throw new Error('joint-stale-instructions')
    }
    process.stderr.write('context-loop waiting-revoke=original-only\n')
  } finally {
    proceed.resolve()
    facade.admitExecution = original
    leave()
  }
}
