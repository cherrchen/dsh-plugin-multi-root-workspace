import { mkdirSync, renameSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createTestSession } from './session.ts'
import { getProductionRuntime } from '../../src/production/runtime.ts'
import { readInstalledRoots, rootOriginOf } from '../../src/production/root-gate.ts'
import { installedAuthority } from '../../src/production/installed-authority.ts'
import { executeTool } from './tool-executor.ts'

export async function reviewWhileEnabled(ctx: Context, primary: string, extra: string, update: (on: boolean) => void,
  command: (input: string) => Promise<boolean>, completed: (phase: string) => void) {
  const session = createTestSession(ctx, 'review-live' as never, { meta: { cwd: primary } })
  const agent = { id: session.id, session, ctx } as Agent
  const leave = ctx.agents.enter(agent)
  const service = ctx.multiRootReviewContext
  const active = join(extra, 'live-activity')
  const target = join(extra, 'pending', 'untouched.ts')
  const exec = { agent, name: 'write', arguments: { file_path: target, content: 'never run' } }
  const build = () => service.build(exec, AbortSignal.timeout(20_000))
  const rejects = (job: Promise<unknown>) => job.then(() => false, () => true)
  update(true)
  try {
    mkdirSync(active)
    writeFileSync(join(active, 'AGENTS.md'), 'active only')
    const callId = 'active-write'
    const args = { file_path: join(active, 'example.ts'), content: 'activity' }
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'write', arguments: JSON.stringify(args) })
    const result = await executeTool(ctx, { callId, name: 'write', args, agent, signal: AbortSignal.timeout(20_000) }) as { isError?: boolean }
    if (result.isError || !existsSync(args.file_path) || readFileSync(args.file_path, 'utf8').trim() !== args.content) {
      throw new Error('joint-ops-write')
    }
    session.append('tool/result', { turn: 1, step: 1, message: { source: { kind: 'tool', callId },
      content: [{ type: 'tool-result', toolCallId: callId, content: [], isError: false }] } }, { surfaceOp: 'append' })
    const first = await build().catch(() => { throw new Error('joint-ops-build') })
    const current = () => service.assertCurrent(exec, first, AbortSignal.timeout(20_000))
    if (!['active only', 'only for review'].every(text => first.constraints.some(row => row.text.includes(text))) ||
      existsSync(target)) throw new Error('joint-ops-active')
    await current()
    const pending = build()
    update(false)
    update(true)
    if (!await rejects(pending) || !await rejects(current())) throw new Error('joint-ops-aba')
    const recovered = await build()
    await service.assertCurrent(exec, recovered, AbortSignal.timeout(20_000))
    if (first.fingerprint === recovered.fingerprint) throw new Error('joint-ops-recovered')
    if (!await rejects(service.build({ ...exec, name: 'ops_write_file' }, AbortSignal.timeout(20_000)))) {
      throw new Error('joint-ops-unsupported')
    }
    // Reach the actual preset's pre-execution review, but provide no model
    // route. An unsuccessful review must not enter the tool body.
    ctx.permissionPresets.set(session, 'auto')
    const facade = installedAuthority(ctx)!.host!.facade
    const admit = facade.admitExecution!
    let observed = 0
    facade.admitExecution = async (input, budget) => {
      const result = await admit(input, budget)
      if (input.tool === 'review' && result.ok) observed++
      return result
    }
    try {
      const refused = await executeTool(ctx, { callId: 'review-attempt', name: exec.name, args: exec.arguments,
        agent, signal: AbortSignal.timeout(20_000) }) as { isError?: boolean }
      if (!refused.isError || existsSync(target)) throw new Error('joint-ops-dispatch')
      if (!observed) throw new Error('joint-ops-preflight')
      if (!JSON.stringify(refused).includes('standing Session limits are not proved')) throw new Error('joint-ops-limits')
      process.stderr.write('joint-ops reviewer=pre-execute admissions=' + observed + ' model=absent body=blocked\n')
      completed('dispatch')
    } finally { facade.admitExecution = admit }
    // A first call can finish before its Session result is published.
    // Hold the original lookup, or an independent control read when the
    // listener no longer starts a management request.
    const late = createTestSession(ctx, 'review-late' as never, { meta: { cwd: primary } })
    const lateAgent = { id: late.id, session: late, ctx } as Agent
    const releaseAgent = ctx.agents.enter(lateAgent)
    const origin = rootOriginOf(ctx, late.id)
    if (!origin.ok) throw new Error('joint-late-origin')
    const lateArgs = { ...args, file_path: join(active, 'late.ts') }
    const resume = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const management = facade.management!
    let held = false
    facade.management = async (ref, budget) => {
      if (!held) {
        held = true
        entered.resolve()
        await resume.promise
      }
      return await management.call(facade, ref, budget)
    }
    try {
      late.append('tool/call', { turn: 1, step: 1, callId: 'late', name: 'write', arguments: JSON.stringify(lateArgs) })
      const control = readInstalledRoots(ctx, origin.value, {
        signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000,
      }, 'management')
      await Promise.race([entered.promise, control.then(() => { if (!held) throw new Error('joint-late-hold') })])
      const written = await executeTool(ctx, { callId: 'late', name: 'write', args: lateArgs, agent: lateAgent,
        signal: AbortSignal.timeout(20_000) }) as { isError?: boolean }
      if (written.isError || readFileSync(lateArgs.file_path, 'utf8').trim() !== lateArgs.content) throw new Error('joint-late-write')
      const runtime = await getProductionRuntime(ctx)
      if (!runtime.ok || !(await runtime.value.composition.context.prepareStep({
        origin: origin.value, session: late,
        budget: { signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 },
      })).ok) throw new Error('joint-late-step')
      if (!await command('remove 1')) throw new Error('joint-activity-remove')
      renameSync(active, active + '-retired')
      mkdirSync(active)
      writeFileSync(join(active, 'AGENTS.md'), 'replacement activity')
      if (!await command('add "' + extra + '" --read-only')) throw new Error('joint-activity-readd')
      resume.resolve()
      if (!(await control).ok) throw new Error('joint-late-control')
      const lateExec = { ...exec, agent: lateAgent }
      const barrier = await service.build(lateExec, AbortSignal.timeout(20_000))
      await service.assertCurrent(lateExec, barrier, AbortSignal.timeout(20_000))
      late.append('tool/result', { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'late' },
        content: [{ type: 'tool-result', toolCallId: 'late', content: [], isError: false }] } }, { surfaceOp: 'append' })
      const fresh = await service.build(lateExec, AbortSignal.timeout(20_000))
      await service.assertCurrent(lateExec, fresh, AbortSignal.timeout(20_000))
      if (fresh.constraints.some(row => row.text.includes('replacement activity')) ||
        !fresh.constraints.some(row => row.text.includes('only for review'))) throw new Error('joint-late-resurrected')
      process.stderr.write('joint-late write=old management=delayed result=late replacement=absent pending=current\n')
    } finally { resume.resolve(); facade.management = management; releaseAgent() }
    const replacement = await build()
    await service.assertCurrent(exec, replacement, AbortSignal.timeout(20_000))
    if (!replacement.constraints.some(row => row.text.includes('only for review')) ||
      replacement.constraints.some(row => row.text.includes('replacement activity') || row.text.includes('active only')) ||
      existsSync(target)) throw new Error('joint-activity-resurrected')
    if (!await rejects(service.assertCurrent(exec, recovered, AbortSignal.timeout(20_000)))) throw new Error('joint-activity-stale')
    if (!await command('remove 1') || !await command('add "' + extra + '" --read-write') ||
      !await command('skills 1 on')) throw new Error('joint-activity-restore')
    process.stderr.write('joint-activity same-session=true regrant=readonly old=absent replacement=absent pending=current\n')
    const leaveFresh = ctx.agents.enter(lateAgent)
    try {
      const freshArgs = { ...args, file_path: join(active, 'fresh.ts') }
      late.append('tool/call', { turn: 2, step: 1, callId: 'fresh', name: 'write', arguments: JSON.stringify(freshArgs) })
      const written = await executeTool(ctx, { callId: 'fresh', name: 'write', args: freshArgs, agent: lateAgent,
        signal: AbortSignal.timeout(20_000) }) as { isError?: boolean }
      if (written.isError || readFileSync(freshArgs.file_path, 'utf8').trim() !== freshArgs.content) throw new Error('joint-fresh-write')
      late.append('tool/result', { turn: 2, step: 1, message: { source: { kind: 'tool', callId: 'fresh' },
        content: [{ type: 'tool-result', toolCallId: 'fresh', content: [], isError: false }] } }, { surfaceOp: 'append' })
      const freshExec = { ...exec, agent: lateAgent }
      const reviewed = await service.build(freshExec, AbortSignal.timeout(20_000))
      await service.assertCurrent(freshExec, reviewed, AbortSignal.timeout(20_000))
      if (!reviewed.constraints.some(row => row.text.includes('replacement activity')) ||
        reviewed.constraints.some(row => row.text.includes('active only'))) throw new Error('joint-fresh-activity')
      process.stderr.write('joint-fresh previous-step=old write=new active=new old=absent\n')
      completed('regrant')
      const issue = async (id: string, directory: string, failure?: 'write' | 'edit') => {
        const dir = join(extra, directory)
        mkdirSync(dir)
        writeFileSync(join(dir, 'AGENTS.md'), 'marker-' + directory)
        const file_path = join(dir, 'example.ts')
        if (failure) writeFileSync(file_path, 'existing')
        const name = failure ?? 'write'
        const args = name === 'write' ? { file_path, content: 'created' }
          : { file_path, old_string: 'absent string', new_string: 'new', replace_all: false }
        const { seq } = late.append('tool/call', { turn: 3, step: 1, callId: id, name, arguments: JSON.stringify(args) })
        const stop = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const }))
        try {
          const result = await executeTool(ctx, { callId: id, name, args, agent: lateAgent,
            signal: AbortSignal.timeout(20_000) }) as Parameters<typeof createToolResultMessage>[0]
          if (!!result.isError !== !!failure || readFileSync(file_path, 'utf8').trim() !== (failure ? 'existing' : 'created')) {
            throw new Error('joint-collision-operation')
          }
          const message = createToolResultMessage({ callId: id as never, content: result.content, isError: result.isError })
          return (sourced = true) => late.append('tool/result', { turn: 3, step: 1, message },
            { surfaceOp: 'append', ...(sourced ? { sourceEventSeqs: [seq] } : {}) })
        } finally { stop() }
      }
      const markers = async (expected: string[]) => {
        const snapshot = await service.build(freshExec, AbortSignal.timeout(20_000))
        const present = snapshot.constraints.filter(row => row.text.includes('marker-'))
        if (present.length !== expected.length || expected.some(dir => !present.some(row => row.text.includes('marker-' + dir)))) {
          throw new Error('joint-collision-activity')
        }
      }
      const a = await issue('repeat', 'one')
      const b = await issue('repeat', 'two')
      const failed = await issue('repeat', 'three', 'write')
      a()
      await markers([])
      b()
      failed()
      const later = await issue('repeat', 'serial')
      const other = await issue('different', 'other')
      other()
      later()
      await markers(['serial', 'other'])
      const edit = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox') === '0.2.3-alpha.4'
      if (edit) {
        const first = await issue('repeat', 'four')
        const second = await issue('repeat', 'five')
        const missing = await issue('repeat', 'six', 'edit')
        second()
        first()
        missing()
        await markers(['serial', 'other'])
      }
      const runtime = await getProductionRuntime(ctx)
      if (!runtime.ok || !(await runtime.value.composition.context.prepareStep({
        origin: origin.value, session: late,
        budget: { signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 },
      })).ok) throw new Error('joint-collision-step')
      const read = async (directory: string, missing = false) => {
        const dir = join(extra, directory)
        mkdirSync(dir)
        writeFileSync(join(dir, 'AGENTS.md'), 'marker-' + directory)
        const args = { file_path: join(dir, 'example.ts') }
        if (!missing) writeFileSync(args.file_path, 'read-control')
        const callId = 'repeat'
        const { seq } = late.append('tool/call', { turn: 4, step: 1, callId, name: 'read', arguments: JSON.stringify(args) })
        // This Host fixture mounts write/edit only. Exercise the real Session
        // listener with a local I/O result, without enabling a new tool.
        let text = ''
        let isError = false
        try { text = readFileSync(args.file_path, 'utf8') } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          isError = true
        }
        if (isError !== missing || (!missing && text !== 'read-control')) throw new Error('joint-collision-read')
        const message = createToolResultMessage({ callId: callId as never, content: [{ type: 'text', text: text || 'missing' }], isError })
        return () => late.append('tool/result', { turn: 4, step: 1, message }, { surfaceOp: 'append', sourceEventSeqs: [seq] })
      }
      completed('collisions')
      const oldRead = await read('old-read')
      const missingRead = await read('missing-read', true)
      oldRead()
      missingRead()
      const currentRead = await read('current-read')
      oldRead()
      currentRead()
      await markers(['serial', 'other', 'current-read'])
      const original = await issue('legacy', 'original')
      original(false)
      const denied = await issue('legacy', 'denied', 'write')
      original(false)
      denied()
      const recovered = await issue('legacy', 'recovered')
      original(false)
      recovered()
      const unconfirmed = await issue('legacy', 'unconfirmed')
      unconfirmed(false)
      const verify = async (includeLast: boolean) => {
        const snapshot = await service.build(freshExec, AbortSignal.timeout(20_000))
        await service.assertCurrent(freshExec, snapshot, AbortSignal.timeout(20_000))
        const has = (dir: string) => snapshot.constraints.some(row => row.text.includes('marker-' + dir))
        if (!has('original') || has('denied') || !has('recovered') || has('unconfirmed') !== includeLast ||
          readFileSync(join(extra, 'denied', 'example.ts'), 'utf8') !== 'existing') throw new Error('joint-unsourced-replay')
      }
      await verify(false)
      unconfirmed()
      await verify(true)
      process.stderr.write('joint-reuse unsourced=first-only replay=excluded failed=unchanged sourced=recovered asserted=true\n')
      process.stderr.write('joint-collision writes=3 sessionReads=3 replay=excluded failed=excluded edit=' + edit + ' different=true serial=true\n')
    } finally { leaveFresh() }
    const interrupted = build()
    session.append('tool/call', { turn: 2, step: 1, callId: 'unknown', name: 'ops_read_files', arguments: '{}' })
    if (!await rejects(interrupted) || !await rejects(build())) throw new Error('joint-ops-unproved')
    process.stderr.write('joint-ops write=actual active=true pending=true aba=denied recovered=true incomplete=denied\n')
  } finally {
    update(false)
    leave()
  }
}

export async function reviewReadOnly(ctx: Context, primary: string, extra: string, update: (on: boolean) => void) {
  const session = createTestSession(ctx, 'review-readonly' as never, { meta: { cwd: primary } })
  const agent = { id: session.id, session, ctx } as Agent
  const leave = ctx.agents.enter(agent)
  const target = join(extra, 'pending', 'untouched.ts')
  const exec = { agent, name: 'write', arguments: { file_path: target, content: 'never run' } }
  update(true)
  try {
    ctx.permissionPresets.set(session, 'auto')
    const service = ctx.multiRootReviewContext
    const reviewed = await service.build(exec, AbortSignal.timeout(20_000)).catch(() => { throw new Error('joint-ro-build') })
    if (reviewed.environment.writableRoots.includes(extra) || !reviewed.environment.deniedRoots.includes(extra) ||
      !reviewed.constraints.some(row => row.text.includes('only for review'))) throw new Error('joint-ro-limits')
    await service.assertCurrent(exec, reviewed, AbortSignal.timeout(20_000))
    const refused = await executeTool(ctx, { callId: 'readonly-attempt', name: exec.name, args: exec.arguments,
      agent, signal: AbortSignal.timeout(20_000) }) as { isError?: boolean }
    if (!refused.isError || existsSync(target) || !JSON.stringify(refused).includes('request-header')) throw new Error('joint-ro-preflight')
    process.stderr.write('joint-ops auto=readonly context=current model-route=absent body=blocked\n')
  } finally { update(false); leave() }
}
