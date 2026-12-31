/**
 * Additional-root instruction injection.
 *
 * The provider's whole job is to make an additional root's own `AGENTS.md`
 * visible to a model that is already allowed to write that root, WITHOUT
 * duplicating anything upstream already supplies. So the cases below are as
 * much about what is NOT injected as about what is: the user-global file, the
 * primary root's chain, and any ancestor of an additional root all stay
 * upstream's business, and an empty scope must produce no message at all — that
 * is what keeps the passthrough invariant intact.
 *
 * The provider is exercised through the real `agent/pre-step` waterfall with a
 * minimal agent stand-in, because `agent.session` is all it reads: everything
 * else it needs comes from `ctx.sandboxPolicy`, `ctx.multiRootScope` and
 * `ctx.fs`, which are the real services here.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { type Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { installToolExecutor } from './support/tool-executor.ts'
import { loadRuntimeModule } from '../scripts/lib/dsh-runtime.mjs'
import { MultiRootFileSystem } from '../src/fs.ts'
import * as Instructions from '../src/instructions.ts'
import { instructionsApi } from '../src/compat/agent-instructions.ts'
import * as LlmMessage from '../src/compat/llm-message.ts'
import { PLUGIN_SOURCE } from '../src/instructions.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import { mountCompat } from './support/compat.ts'
import { mountProviderGate } from './support/providers.ts'
import { mountRegistryStack } from './support/registry-stack.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'
import type { FixtureWorkspace } from './support/temp-workspace.ts'
import { SessionStore as Sessions, createTestSession, detachedSession } from './support/session.ts'
let fixture: FixtureWorkspace
let repoA: string
let repoB: string
let dshHome: string
let previousDshHome: string | undefined
let counter = 0
const fibers: Array<Awaited<ReturnType<Context['plugin']>>> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('instructions')
  repoA = join(fixture.base, 'repo-a')
  repoB = join(fixture.base, 'repo-b')
  dshHome = join(fixture.base, 'home')
  for (const directory of [repoA, repoB, dshHome]) mkdirSync(directory, { recursive: true })
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (fibers.length > 0) await fibers.pop()?.dispose()
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  fixture.dispose()
})

/** One mounted composition plus the handle a spec drives it with. */
interface World {
  readonly ctx: Context
  readonly session: Session
  /** Run one `agent/pre-step` and return the message this row injected, if any. */
  step: (claimed?: readonly UserMessage[]) => Promise<UserMessage | undefined>
  /** Run one `agent/pre-step` and return the whole decision. */
  decide: (claimed?: readonly UserMessage[], signal?: AbortSignal) => Promise<PreStepDecision>
  /** Replace the registered additional roots. */
  roots: (paths: readonly string[]) => void
  /**
   * Append one tool call and its result, exactly as the loop's session log
   * would, so the row's touch recording sees a real event pair.
   */
  touch: (path: string, options?: { readonly failed?: boolean; readonly tool?: string; readonly session?: Session; readonly callId?: string; readonly deferResult?: boolean }) => (() => void)
}

/**
 * Mount the row over the real fs fence, scope service and policy service.
 * @param config - the row's configuration.
 * @param roots - additional roots to register up front.
 * @returns the world.
 */
async function mountWorld(config: Instructions.Config = {}, roots: readonly string[] = []): Promise<World> {
  const ctx = new Context()
  fibers.push(
    await ctx.plugin(SessionProjectionRegistry),
    // The row keys its Registry lookups on the live Session's origin, so the
    // stack carries the real Session store: a fake workingDirectory can move
    // the effective policy root, but never the identity.
    await ctx.plugin(Sessions),
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace }),
    await ctx.plugin(MultiRootScopeService),
  )
  await mountCompat(ctx)
  fibers.push(await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace }))
  // The row injects the provider-conflict gate; the real provider is already
  // branded, and the missing `sandbox` gets a branded stub.
  await mountProviderGate(ctx)
  fibers.push(await ctx.plugin(Instructions, config))

  // A real, live Session in the store: `ctx.sandboxPolicy.resolve({ session })`
  // reads the session projection, and the Registry identity is the live
  // Session's header cwd.
  const session = createTestSession(ctx, SessionId(`sess-instructions-${counter += 1}`), { meta: { cwd: fixture.workspace } })
  const agent = { session } as unknown as Agent
  const setRoots = (paths: readonly string[]): void => {
    ctx.multiRootScope.setAdditionalRoots(
      fixture.workspace,
      paths.map((path, index) => ({ id: `root-${index}`, path, recordedPath: canonicalPath(path), access: 'read-write' })),
    )
  }
  setRoots(roots)

  const decide = async (claimed: readonly UserMessage[] = [], signal = new AbortController().signal): Promise<PreStepDecision> => {
    const messages = [...claimed]
    return await ctx.waterfall(
      'agent/pre-step',
      { agent, messages, turn: 1, step: 1, signal },
      async () => ({ kind: 'enter', messages: [...messages] }),
    )
  }

  // The one cast in this suite: the row consumes the session log as a cordis
  // event, and these events are hand-built here rather than by `Session.append`.
  //
  // Both carry seq 0 on purpose. They are NOT in the session log, and the
  // mounted projection registry advances its cursor across that log — a seq the
  // log does not contain makes it refuse to advance, while 0 is the value it
  // treats as already reached, so injected events pass through untouched.
  const emit = ctx.emit.bind(ctx) as unknown as (name: string, session: object, event: unknown) => void
  const touch = (path: string, options: { readonly failed?: boolean; readonly tool?: string; readonly session?: Session; readonly callId?: string; readonly deferResult?: boolean } = {}): (() => void) => {
    const callId = options.callId ?? `call-${counter += 1}`
    const name = options.tool ?? 'read'
    emit('session/event', options.session ?? session, {
      type: 'tool/call',
      seq: 0,
      time: 0,
      data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify({ file_path: path }) },
    })
    const result = (): void => { emit('session/event', options.session ?? session, {
      type: 'tool/result',
      seq: 0,
      time: 0,
      data: {
        turn: 1,
        step: 1,
        message: {
          source: { kind: 'tool', callId },
          content: [{ type: 'tool-result', toolCallId: callId, content: [], isError: options.failed === true }],
        },
      },
    }) }
    if (options.deferResult !== true) result()
    return result
  }

  return {
    ctx,
    session,
    decide,
    roots: setRoots,
    touch,
    step: async (claimed: readonly UserMessage[] = []) => {
      const decision = await decide(claimed)
      if (decision.kind !== 'enter') return undefined
      const kind = LlmMessage.instructionSourceKind(SESSION_FORMAT_VERSION)
      return decision.messages.find(message => message.source.kind === kind)
    },
  }
}

/**
 * Register the Host's own working-directory projection at one stateVersion and
 * expose it as the `workingDirectory` service, exactly as a Host does: the
 * service reads the unit's folded state, so the projection version is the only
 * structural evidence of which directory-event generation this Host applies.
 * @param world - the mounted composition.
 * @param stateVersion - the version the Host registers its unit at (1 through
 *   the 0.2.2 line, 3 from 0.2.3).
 */
async function mountWorkingDirectoryProjection(world: World, stateVersion: number): Promise<void> {
  type ProjectionHandle = { stateOf(session: Session): string | null }
  const registry = world.ctx.get('sessionProjections' as never) as {
    register(definition: unknown): (() => void) | Promise<ProjectionHandle>
    stateOf(session: Session, key: 'workingDirectory'): string | null | undefined
  }
  const registration = await registry.register({
    key: 'workingDirectory',
    stateVersion,
    stateSchema: { parse: (value: unknown) => value },
    init: (header: { readonly cwd?: string }) => header.cwd ?? null,
    apply: (state: unknown, event: { readonly type: string; readonly data?: { readonly cwd?: string } }) => {
      const applied = stateVersion >= 3 ? 'workspace-root/change' : 'working-directory/change'
      return event.type === applied ? event.data?.cwd ?? state : state
    },
  })
  // Older registries return a disposer and expose state on the registry.
  const read = typeof registration === 'function'
    ? (session: Session) => registry.stateOf(session, 'workingDirectory')
    : (session: Session) => registration.stateOf(session)
  await world.ctx.plugin({ name: `working-directory-${stateVersion}`, apply(ctx: Context) {
    ctx.provide('workingDirectory' as never, { get: (session: Session) => read(session) ?? fixture.workspace } as never)
  } })
}

/** A message standing in for one the loop claimed from the inbox. */
function claimedMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** The text of one message, concatenated. */
function textOf(message: UserMessage | undefined): string {
  return (message?.content ?? []).map(block => (block.type === 'text' ? block.text : '')).join('')
}

describe('live instruction correlation', () => {
  function nested(dir: string) {
    mkdirSync(join(repoB, dir))
    writeFileSync(join(repoB, dir, 'AGENTS.md'), 'rules-' + dir)
    const path = join(repoB, dir, 'file.txt')
    writeFileSync(path, 'physical read')
    return path
  }

  async function batchReader({ ctx, session }: World) {
    fibers.push(await ctx.plugin(SystemPrompt), await ctx.plugin(Tools))
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { ensure: async () => fixture.workspace, get: () => fixture.workspace } as never)
    fibers.push(await ctx.plugin(await loadRuntimeModule('@deepseek-ai/dsh-tool-fs') as never, {
      read: true, write: false, readImage: false, edit: false, applyPatch: false,
    } as never))
    const agent = { session, ctx, id: session.id } as Agent
    return async (id: string, path: string) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: id as never, name: 'read', arguments: JSON.stringify({ file_path: path }) }],
        agent, log: { turn: 1, step: 1 }, signal: AbortSignal.timeout(5000),
      })
      expect(batch.results[0]?.result.isError).toBeFalsy()
      expect(JSON.stringify(batch.results[0]?.result.content)).toContain('physical read')
    }
  }

  function dispatch(session: Session, id: string, path: string) {
    // Real Session events with the two installed PTC producers' durable fields.
    // This exercises the listener, without executing a PTC program.
    const append = session.append.bind(session) as (type: string, data: unknown) => unknown
    const data = { rootCallId: 'root', parentCallId: 'root', subCallId: id, name: 'read', arguments: { file_path: path } }
    append('tool/ptc-dispatch-start', data)
    return (failed = false, parent = 'root') => append('tool/ptc-dispatch', { ...data, parentCallId: parent, isError: failed, content: [] })
  }

  it.each(['token', 'wrapped'])('binds PTC receipts to live parent executions (%s)', async shape => {
    const world = await mountWorld({}, [repoB])
    const { ctx, session } = world
    const agent = { session } as Agent
    const run = ctx.waterfall.bind(ctx) as unknown as (event: string, exec: object, next: () => Promise<void>) => Promise<void>
    const result = ctx.emit.bind(ctx) as unknown as (event: string, exec: object, value: { isError: boolean }) => void
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const attempt = async (path: string, condition = 'ok') => {
      const token = Symbol()
      const controller = new AbortController()
      const parent = { agent, name: 'run_code', token, rootCallId: 'root', callId: 'root', signal: controller.signal }
      await run('tools/execute', parent, async () => {
        const end = dispatch(session, 'root:ptc:1', path)
        const proof = condition === 'foreign' ? Symbol() : token
        const child = { agent, name: 'read', token: Symbol(), parent: shape === 'token' ? proof : { token: proof },
          rootCallId: 'root', callId: 'root:ptc:1', arguments: { file_path: path } }
        await run('tools/execute', child, async () => {})
        if (condition === 'early') end()
        if (condition === 'duplicate') dispatch(session, 'root:ptc:1', path)
        if (condition === 'paused') {
          entered.resolve()
          await resume.promise
        }
        if (condition !== 'missing') result('tools/result', condition === 'copy' ? { ...child } : child, { isError: condition === 'failure' })
        if (condition === 'aborted') controller.abort()
        if (condition === 'disposed') ctx.emit('session/disposed', session)
        end()
      })
    }
    const a = attempt(nested('a'), 'paused')
    await entered.promise
    try { await attempt(nested('b')) } finally { resume.resolve() }
    await a
    const text = textOf(await world.step())
    expect(text).toContain('rules-a')
    expect(text).toContain('rules-b')
    const shared = nested('same')
    for (const condition of ['missing', 'failure', 'foreign', 'copy', 'duplicate', 'aborted']) {
      await attempt(shared, condition)
      expect(await world.step()).toBeUndefined()
    }
    await attempt(shared, 'early')
    expect(textOf(await world.step())).toContain('rules-same')
    const retry = nested('retry')
    dispatch(session, 'root:ptc:1', retry)()
    await attempt(retry, 'failure')
    expect(await world.step()).toBeUndefined()
    await attempt(retry)
    expect(textOf(await world.step())).toContain('rules-retry')
    await attempt(nested('disposed'), 'disposed')
    expect(await world.step()).toBeUndefined()
  })

  it('refuses event-only PTC reuse after saturation without retiring the first identity', async () => {
    const world = await mountWorld({}, [repoB])
    const path = nested('legacy')
    for (let i = 0; i < 512; i++) dispatch(world.session, 'id-' + i, path)(true)
    dispatch(world.session, 'overflow', path)()
    dispatch(world.session, 'id-0', path)()
    expect(await world.step()).toBeUndefined()
    world.touch(nested('ordinary'))
    expect(textOf(await world.step())).toContain('rules-ordinary')
  })

  it.each(['ordinary', 'ptc'])('keeps mixed activity after 127–129 completed calls, starting with %s', async first => {
    const world = await mountWorld({}, [repoB])
    const events: { seq: number; sourceEventSeqs?: readonly number[] }[] = []
    world.ctx.on('session/event', (session, event) => { if (session === world.session) events.push(event) })
    const read = await batchReader(world)
    const base = nested('initial')
    const run = async (kind: string, i: number, path: string) => {
      if (kind === 'ordinary') await read('read-' + i, path)
      else dispatch(world.session, 'root:ptc:' + i, path)()
    }
    for (let i = 1; i <= 126; i++) await run(first, i, base)
    expect(events[0]?.seq).toBe(0)
    expect(events[1]?.sourceEventSeqs).toEqual(first === 'ordinary' ? [0] : undefined)
    expect(textOf(await world.step())).toContain('rules-initial')
    for (const i of [127, 128, 129]) {
      await run(first, i, nested('boundary-' + i))
      expect(textOf(await world.step())).toContain('rules-boundary-' + i)
      if (i === 128) {
        await run(first === 'ordinary' ? 'ptc' : 'ordinary', 0, nested('other'))
        expect(textOf(await world.step())).toContain('rules-other')
      }
    }
    await read('read-0', nested('repeat'))
    expect(textOf(await world.step())).toContain('rules-repeat')
  })

  it('delivers the first logged batch read at sequence zero and subsequent sourced reuse', async () => {
    const world = await mountWorld({}, [repoB])
    const events: { seq: number; sourceEventSeqs?: readonly number[] }[] = []
    world.ctx.on('session/event', (session, event) => { if (session === world.session) events.push(event) })
    const read = await batchReader(world)
    await read('same', nested('nested'))
    expect(events[0]).toMatchObject({ type: 'tool/call', seq: 0 })
    expect(events[1]).toMatchObject({ type: 'tool/result', sourceEventSeqs: [0] })
    expect(textOf(await world.step())).toContain('rules-nested')
    await read('same', nested('second'))
    expect(textOf(await world.step())).toContain('rules-second')
    expect(await world.step()).toBeUndefined()
  })

  it('keeps a later receipt after wrong sources, unsourced replay and a previous sourced result', async () => {
    const world = await mountWorld({}, [repoB])
    const { session } = world
    const call = (dir: string) => {
      const { seq } = session.append('tool/call', { turn: 1, step: 1, callId: 'reuse', name: 'read',
        arguments: JSON.stringify({ file_path: nested(dir) }) })
      return (source = true, failed = false) => session.append('tool/result', {
        turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'reuse' }, content: [], isError: failed },
      } as never, { surfaceOp: 'append', ...(source ? { sourceEventSeqs: [seq] } : {}) })
    }
    const old = call('old')
    old(false)
    expect(textOf(await world.step())).toContain('rules-old')
    const current = call('current')
    old()
    old(false)
    expect(await world.step()).toBeUndefined()
    current()
    expect(textOf(await world.step())).toContain('rules-current')
    const failed = call('failed')
    current()
    failed(true, true)
    expect(await world.step()).toBeUndefined()
    const fresh = call('fresh')
    fresh()
    expect(textOf(await world.step())).toContain('rules-fresh')
  })

  it('preserves pending receipts at the mixed limit without treating a dropped ID as fresh', async () => {
    const world = await mountWorld({}, [repoB])
    const path = nested('limit')
    const pending = Array.from({ length: 128 }, (_, i) => dispatch(world.session, 'held-' + i, path))
    const replay = world.touch(nested('dropped'), { callId: 'lost', deferResult: true })
    for (const finish of pending) finish()
    expect(textOf(await world.step())).toContain('rules-limit')
    const { seq } = world.session.append('tool/call', { turn: 1, step: 1, callId: 'lost', name: 'read',
      arguments: JSON.stringify({ file_path: nested('recovered') }) })
    replay()
    expect(await world.step()).toBeUndefined()
    world.session.append('tool/result', { turn: 1, step: 1,
      message: { source: { kind: 'tool', callId: 'lost' }, content: [], isError: false },
    } as never, { surfaceOp: 'append', sourceEventSeqs: [seq] })
    expect(textOf(await world.step())).toContain('rules-recovered')
  })

  it('separates PTC and ordinary IDs, rejects replay and releases pending calls on disposal', async () => {
    const world = await mountWorld({}, [repoB])
    expect(await world.step()).toBeUndefined()
    const done = dispatch(world.session, 'sub', nested('ptc'))
    const ordinary = world.touch(nested('top'), { callId: 'ptc:sub', deferResult: true })
    done(false, 'wrong')
    expect(await world.step()).toBeUndefined()
    done()
    ordinary()
    const text = textOf(await world.step())
    expect(text).toContain('rules-top')
    expect(text).toContain('rules-ptc')
    const reused = dispatch(world.session, 'sub', nested('reused'))
    done()
    reused(true)
    expect(await world.step()).toBeUndefined()
    const stale = world.touch(nested('stale'), { callId: 'late', deferResult: true })
    world.ctx.emit('session/disposed', world.session)
    stale()
    expect(await world.step()).toBeUndefined()
    world.touch(nested('reset'), { callId: 'late' })
    expect(textOf(await world.step())).toContain('rules-reset')
  })
})

describe('with no additional root', () => {
  it('injects nothing at all, so the composition stays a passthrough', async () => {
    writeFileSync(join(fixture.workspace, 'AGENTS.md'), '# primary rules')
    const world = await mountWorld()
    const claimed = claimedMessage('do the thing')
    const decision = await world.decide([claimed])
    expect(decision.kind).toBe('enter')
    expect(decision.kind === 'enter' && decision.messages).toEqual([claimed])
  })
})

describe('with additional roots', () => {
  it('injects each root\'s own top-level instruction file', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    writeFileSync(join(repoB, 'CLAUDE.md'), '# repo-b rules')
    const world = await mountWorld({}, [repoA, repoB])

    const text = textOf(await world.step())
    expect(text).toContain('# repo-a rules')
    expect(text).toContain('# repo-b rules')
  })

  it('does not replay post-resume activity through a superseded legacy cwd', async () => {
    const nested = join(repoB, 'sub')
    mkdirSync(join(nested, 'nested'), { recursive: true })
    writeFileSync(join(nested, 'nested', 'probe.txt'), 'probe')
    writeFileSync(join(nested, 'AGENTS.md'), '# nested rules')
    const world = await mountWorld({}, [repoB])
    // The durable seed log moved the Session under repoB/sub with the legacy
    // event a pre-0.2.3 model could write. A 0.2.3 Host ignores that event and
    // resumes at the origin; live relative activity must follow the Host.
    const seed = [
      { type: 'working-directory/change', data: { cwd: canonicalPath(nested) } },
    ]
    const live: unknown[] = []
    vi.spyOn(world.session, 'snapshotEvents').mockImplementation(() => [...seed, ...live])
    const snapshot = async (): Promise<string> => {
      const entries = await world.ctx.multiRootInstructions.snapshot(
        { session: world.session } as never, [repoB], undefined, new AbortController().signal,
      )
      return entries.map(entry => entry.text).join('\n')
    }
    expect(await snapshot()).toBe('')
    const finish = world.touch('nested/probe.txt', { tool: 'read' })
    live.push(
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'live-relative', name: 'read', arguments: JSON.stringify({ file_path: 'nested/probe.txt' }) } },
      { type: 'tool/result', data: { message: { source: { callId: 'live-relative' }, content: [], isError: false } } },
    )
    finish()
    // Regression: a second snapshot used to replay the live pair through the
    // legacy cwd (repoB/sub), discovering repoB/sub/AGENTS.md even though the
    // live dispatch resolved the relative path under the origin.
    expect(await snapshot()).not.toContain('nested rules')
  })

  it('does not replay a relative operation from an earlier alpha.2 run through the legacy cwd on a later resume', async () => {
    const nested = join(repoB, 'sub')
    mkdirSync(join(nested, 'nested'), { recursive: true })
    writeFileSync(join(nested, 'nested', 'probe.txt'), 'probe')
    writeFileSync(join(nested, 'AGENTS.md'), '# nested rules')
    const world = await mountWorld({}, [repoB])
    // The durable log after a second recovery: an old host's legacy directory
    // move plus the pair a previous alpha.2 run appended as live activity. That
    // run resolved the relative path at the origin (the 0.2.3 host ignores the
    // deprecated event), so replaying the pair through the legacy chain would
    // attribute it to repoB/sub and discover its nested AGENTS.md.
    const seed = [
      { type: 'working-directory/change', data: { cwd: canonicalPath(nested) } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'previous-live', name: 'read', arguments: JSON.stringify({ file_path: 'nested/probe.txt' }) } },
      { type: 'tool/result', data: { turn: 1, step: 1, message: { source: { callId: 'previous-live' }, content: [], isError: false } } },
    ]
    vi.spyOn(world.session, 'snapshotEvents').mockImplementation(() => seed)
    const snapshot = async (): Promise<string> => {
      const entries = await world.ctx.multiRootInstructions.snapshot(
        { session: world.session } as never, [repoB], undefined, new AbortController().signal,
      )
      return entries.map(entry => entry.text).join('\n')
    }
    expect(await snapshot()).not.toContain('nested rules')
  })
  it('replays a relative operation through the legacy cwd when the Host projection still applies it', async () => {
    const nested = join(repoB, 'sub')
    mkdirSync(join(nested, 'nested'), { recursive: true })
    writeFileSync(join(nested, 'nested', 'probe.txt'), 'probe')
    writeFileSync(join(nested, 'AGENTS.md'), '# nested rules')
    const world = await mountWorld({}, [repoB])
    // A 0.2.2-line Host rebuilds its working-directory projection from the
    // legacy event, so the projection proves that generation resolved the
    // relative operation there. Replay must keep attributing it, not drop it.
    await world.ctx.plugin({ name: 'legacy-directory-fixture', apply(ctx: Context) {
      ctx.provide('workingDirectory' as never, { get: () => canonicalPath(nested) } as never)
    } })
    const seed = [
      { type: 'working-directory/change', data: { cwd: canonicalPath(nested) } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'legacy-live', name: 'read', arguments: JSON.stringify({ file_path: 'nested/probe.txt' }) } },
      { type: 'tool/result', data: { turn: 1, step: 1, message: { source: { callId: 'legacy-live' }, content: [], isError: false } } },
    ]
    vi.spyOn(world.session, 'snapshotEvents').mockImplementation(() => seed)
    const entries = await world.ctx.multiRootInstructions.snapshot(
      { session: world.session } as never, [repoB], undefined, new AbortController().signal,
    )
    expect(entries.map(entry => entry.text).join('\n')).toContain('# nested rules')
  })

  it.each([
    { stateVersion: 1, hasOrigin: true, expected: true, label: 'legacy projection' },
    { stateVersion: 3, hasOrigin: true, expected: false, label: 'current projection' },
    { stateVersion: 3, hasOrigin: false, expected: false, label: 'current projection with only a deployment default' },
  ])('uses and caches the working-directory projection stateVersion ($label)', async ({ stateVersion, hasOrigin, expected }) => {
    const nested = join(repoB, 'sub')
    mkdirSync(join(nested, 'nested'), { recursive: true })
    writeFileSync(join(nested, 'nested', 'probe.txt'), 'probe')
    writeFileSync(join(nested, 'AGENTS.md'), '# nested rules')
    const world = await mountWorld({}, [repoB])
    const session = hasOrigin ? world.session : createTestSession(world.ctx, SessionId('resume-without-origin'))
    // With an origin, both chains end there. Without one, only the legacy
    // chain matches the deployment default, which is not a recorded cwd.
    const seed = [
      { type: 'working-directory/change', data: { cwd: canonicalPath(nested) } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'returned', name: 'read', arguments: JSON.stringify({ file_path: 'nested/probe.txt' }) } },
      { type: 'tool/result', data: { turn: 1, step: 1, message: { source: { callId: 'returned' }, content: [], isError: false } } },
      { type: 'working-directory/change', data: { cwd: fixture.workspace } },
    ]
    vi.spyOn(session, 'snapshotEvents').mockImplementation(() => seed)
    await mountWorkingDirectoryProjection(world, stateVersion)
    const checkpoint = vi.spyOn(SessionProjectionRegistry.prototype, 'checkpoint')
    const snapshotText = async (): Promise<string> => {
      const entries = await world.ctx.multiRootInstructions.snapshot(
        { session } as never, [repoB], undefined, new AbortController().signal,
      )
      return entries.map(entry => entry.text).join('\n')
    }
    if (!hasOrigin) {
      checkpoint.mockImplementationOnce(() => { throw new Error('checkpoint temporarily unavailable') })
      expect(await snapshotText()).not.toContain('# nested rules')
    }
    const text = await snapshotText()
    expect(text.includes('# nested rules')).toBe(expected)
    expect(await snapshotText()).toBe(text)
    expect(checkpoint).toHaveBeenCalledTimes(hasOrigin ? 1 : 2)
  })

  it('names each file by its absolute path, so two roots\' AGENTS.md are distinguishable', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    writeFileSync(join(repoB, 'AGENTS.md'), '# repo-b rules')
    const world = await mountWorld({}, [repoA, repoB])

    const text = textOf(await world.step())
    expect(text).toContain(join(repoA, 'AGENTS.md'))
    expect(text).toContain(join(repoB, 'AGENTS.md'))
  })

  it('tags the message as plugin-produced instruction context, in the user role', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])

    const message = await world.step()
    expect(message?.role).toBe('user')
    expect(message?.source).toMatchObject({
      kind: LlmMessage.instructionSourceKind(SESSION_FORMAT_VERSION),
      plugin: PLUGIN_SOURCE,
      form: 'instructions',
    })
  })

  it('lands right after the last claimed message, where upstream puts its own baseline', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])

    const claimed = claimedMessage('do the thing')
    const decision = await world.decide([claimed])
    expect(decision.kind).toBe('enter')
    if (decision.kind !== 'enter') return
    expect(decision.messages).toHaveLength(2)
    expect(decision.messages[0]).toBe(claimed)
    expect(decision.messages[1]?.source.kind).toBe(LlmMessage.instructionSourceKind(SESSION_FORMAT_VERSION))
  })

  it('preserves scope order across roots', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    writeFileSync(join(repoB, 'AGENTS.md'), '# repo-b rules')
    const world = await mountWorld({}, [repoB, repoA])

    const text = textOf(await world.step())
    expect(text.indexOf('# repo-b rules')).toBeLessThan(text.indexOf('# repo-a rules'))
  })

  it('says nothing about a root that carries no instruction file', async () => {
    const world = await mountWorld({}, [repoA])
    expect(await world.step()).toBeUndefined()
  })
})

describe('what it refuses to duplicate', () => {
  it('never injects the user-global instruction file', async () => {
    writeFileSync(join(dshHome, 'AGENTS.md'), '# user-global rules')
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])

    const text = textOf(await world.step())
    expect(text).toContain('# repo-a rules')
    expect(text).not.toContain('# user-global rules')
  })

  it('never injects the primary root\'s instruction file', async () => {
    writeFileSync(join(fixture.workspace, 'AGENTS.md'), '# primary rules')
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])

    const text = textOf(await world.step())
    expect(text).toContain('# repo-a rules')
    expect(text).not.toContain('# primary rules')
  })

  it('never injects an ancestor of an additional root', async () => {
    writeFileSync(join(fixture.base, 'AGENTS.md'), '# ancestor rules')
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])

    const text = textOf(await world.step())
    expect(text).toContain('# repo-a rules')
    expect(text).not.toContain('# ancestor rules')
  })

  it('ignores a file larger than the source cap', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), 'x'.repeat(2048))
    const world = await mountWorld({ maxSourceBytes: 512 }, [repoA])
    expect(await world.step()).toBeUndefined()
  })
})

describe('across steps', () => {
  it('does not re-send instructions the model already has', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])

    expect(textOf(await world.step())).toContain('# repo-a rules')
    expect(await world.step()).toBeUndefined()
    expect(await world.step()).toBeUndefined()
  })

  it('re-sends when the file\'s content changed', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])
    expect(textOf(await world.step())).toContain('# repo-a rules')

    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a revised rules')
    expect(textOf(await world.step())).toContain('# repo-a revised rules')
  })

  it('sends only the root that changed, not every root again', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    writeFileSync(join(repoB, 'AGENTS.md'), '# repo-b rules')
    const world = await mountWorld({}, [repoA, repoB])
    await world.step()

    writeFileSync(join(repoB, 'AGENTS.md'), '# repo-b revised rules')
    const text = textOf(await world.step())
    expect(text).toContain('# repo-b revised rules')
    expect(text).not.toContain('# repo-a rules')
  })
})

describe('when a root leaves the workspace', () => {
  it('revokes its instructions explicitly instead of falling silent', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])
    await world.step()

    world.roots([])
    const text = textOf(await world.step())
    expect(text).toContain(canonicalPath(repoA))
    expect(text).toContain('no longer')
  })

  it('revokes a root the scope withheld, not only one the operator removed', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])
    await world.step()

    // A registration whose recorded directory no longer matches is withheld by
    // the scope itself (the `redirected` case), which is the same signal as a
    // removal from this row's point of view.
    world.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [{
      id: 'root-0',
      path: repoA,
      recordedPath: join(fixture.base, 'somewhere-else'), access: 'read-write',
    }])
    expect(textOf(await world.step())).toContain('no longer')
  })

  it('revokes once, then stays quiet', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])
    await world.step()
    world.roots([])
    expect(await world.step()).toBeDefined()
    expect(await world.step()).toBeUndefined()
  })

  it('re-sends the instructions when the root comes back', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({}, [repoA])
    await world.step()
    world.roots([])
    await world.step()

    world.roots([repoA])
    expect(textOf(await world.step())).toContain('# repo-a rules')
  })
})

describe('nested instructions', () => {
  /** A root with one top-level and one subdirectory instruction file. */
  function seedNested(): void {
    mkdirSync(join(repoB, 'src'), { recursive: true })
    writeFileSync(join(repoB, 'AGENTS.md'), '# repo-b rules')
    writeFileSync(join(repoB, 'src', 'AGENTS.md'), '# repo-b src rules')
    writeFileSync(join(repoB, 'src', 'entry.mjs'), 'export {}\n')
  }

  it('injects a subdirectory\'s file only once a successful call has reached it', async () => {
    seedNested()
    const world = await mountWorld({}, [repoB])

    const before = textOf(await world.step())
    expect(before).toContain('# repo-b rules')
    expect(before).not.toContain('# repo-b src rules')

    world.touch(join(repoB, 'src', 'entry.mjs'))
    const after = textOf(await world.step())
    expect(after).toContain('# repo-b src rules')
    expect(after).not.toContain('# repo-b rules')
  })

  it('examines every ancestor of a touched file, so an intermediate directory\'s file reaches the model', async () => {
    seedNested()
    mkdirSync(join(repoB, 'src', 'deep'), { recursive: true })
    writeFileSync(join(repoB, 'src', 'deep', 'AGENTS.md'), '# repo-b deep rules')
    writeFileSync(join(repoB, 'src', 'deep', 'entry.mjs'), 'export {}\n')
    const world = await mountWorld({}, [repoB])
    expect(textOf(await world.step())).toContain('# repo-b rules')

    // The touch reaches `src/deep`. `src` is only an ANCESTOR of it, and its
    // own file must still be delivered on this very step: the upward discovery
    // walk reports it, but the exact-directory filter would discard it while
    // `src` is never examined.
    world.touch(join(repoB, 'src', 'deep', 'entry.mjs'))
    const text = textOf(await world.step())
    expect(text).toContain('# repo-b src rules')
    expect(text).toContain('# repo-b deep rules')
  })

  it('does not re-send a nested file the model already has', async () => {
    seedNested()
    const world = await mountWorld({}, [repoB])
    world.touch(join(repoB, 'src', 'entry.mjs'))
    expect(textOf(await world.step())).toContain('# repo-b src rules')

    world.touch(join(repoB, 'src', 'entry.mjs'))
    expect(await world.step()).toBeUndefined()
  })

  it('re-sends a nested file whose content changed, without a new touch', async () => {
    seedNested()
    const world = await mountWorld({}, [repoB])
    world.touch(join(repoB, 'src', 'entry.mjs'))
    expect(textOf(await world.step())).toContain('# repo-b src rules')

    writeFileSync(join(repoB, 'src', 'AGENTS.md'), '# repo-b src revised rules')
    const revised = textOf(await world.step())
    expect(revised).toContain('# repo-b src revised rules')
    expect(revised).not.toContain('# repo-b src rules')
  })

  it('withdraws a nested file that disappeared, naming its absolute path', async () => {
    seedNested()
    writeFileSync(join(repoB, 'src', 'other.mjs'), 'other\n')
    const world = await mountWorld({}, [repoB])
    world.touch(join(repoB, 'src', 'entry.mjs'))
    await world.step()

    rmSync(join(repoB, 'src', 'AGENTS.md'))
    world.touch(join(repoB, 'src', 'other.mjs'))
    const text = textOf(await world.step())
    expect(text).toContain('no longer apply')
    expect(text).toContain(join(repoB, 'src', 'AGENTS.md'))
  })

  it('leaves a subdirectory alone when the session only touched the root', async () => {
    seedNested()
    const world = await mountWorld({}, [repoB])
    await world.step()

    world.touch(join(repoB, 'README.md'))
    expect(textOf(await world.step())).not.toContain('# repo-b src rules')
  })

  it('ignores a touch outside every additional root, user-global and outside alike', async () => {
    seedNested()
    writeFileSync(join(dshHome, 'AGENTS.md'), '# user-global rules')
    writeFileSync(join(fixture.outside, 'AGENTS.md'), '# outside rules')
    const world = await mountWorld({}, [repoB])
    await world.step()

    world.touch(join(dshHome, 'AGENTS.md'))
    world.touch(join(fixture.outside, 'AGENTS.md'))
    expect(await world.step()).toBeUndefined()
  })

  it.each(['block', 'message', 'recovery'] as const)('ignores a failed touch recorded on the %s, and a non-file tool', async (failureLocation) => {
    seedNested()
    const world = await mountWorld({}, [repoB])
    // The root's own file is delivered before any touch, so what follows is only
    // about the touches.
    expect(textOf(await world.step())).toContain('# repo-b rules')

    if (failureLocation === 'block') {
      world.touch(join(repoB, 'src', 'entry.mjs'), { failed: true })
    } else {
      // 0.1.7+ failures, including 0.2's live-step recovery, put isError
      // on the message and carry plain text rather than a tool-result block.
      world.touch(join(repoB, 'src', 'entry.mjs'), { callId: 'recovered', deferResult: true })
      const emit = world.ctx.emit.bind(world.ctx) as unknown as (name: string, session: object, event: unknown) => void
      emit('session/event', world.session, {
        type: 'tool/result', seq: 0, time: 0,
        data: {
          turn: 1, step: 1,
          ...(failureLocation === 'recovery' ? { error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' } } : {}),
          message: {
            source: { kind: 'tool', callId: 'recovered' }, isError: true,
            content: [{ type: 'text', text: 'Tool execution outcome is unknown.' }],
          },
        },
      })
    }
    expect(await world.step()).toBeUndefined()

    world.touch(join(repoB, 'src', 'entry.mjs'), { tool: 'bash' })
    expect(await world.step()).toBeUndefined()
  })

  it('drops a delivered nested file when its root leaves the workspace', async () => {
    seedNested()
    const world = await mountWorld({}, [repoB])
    world.touch(join(repoB, 'src', 'entry.mjs'))
    await world.step()

    world.roots([])
    const text = textOf(await world.step())
    expect(text).toContain(canonicalPath(repoB))
    expect(text).toContain('no longer')
    expect(text).not.toContain('# repo-b src rules')
  })

  it('stays a passthrough with no additional root, even after a touch', async () => {
    writeFileSync(join(fixture.workspace, 'AGENTS.md'), '# primary rules')
    const world = await mountWorld()
    world.touch(join(fixture.workspace, 'AGENTS.md'))
    expect(await world.step()).toBeUndefined()
  })
})

describe('touchedPathOfToolCall', () => {
  it('reads the path out of a raw call, and refuses everything else', () => {
    expect(Instructions.touchedPathOfToolCall('read', '{"file_path":"/tmp/x"}')).toBe('/tmp/x')
    expect(Instructions.touchedPathOfToolCall('write', '{"file_path":" /tmp/x "}')).toBe('/tmp/x')
    expect(Instructions.touchedPathOfToolCall('bash', '{"file_path":"/tmp/x"}')).toBeUndefined()
    expect(Instructions.touchedPathOfToolCall('read', 'not json')).toBeUndefined()
    expect(Instructions.touchedPathOfToolCall('read', '{"file_path":"  "}')).toBeUndefined()
    expect(Instructions.touchedPathOfToolCall('read', '{"file_path":7}')).toBeUndefined()
    expect(Instructions.touchedPathOfToolCall('read', '{"content":"/tmp/x"}')).toBeUndefined()
  })
})

describe('the byte budget', () => {
  it('uses the moved registry order to prioritize instructions in a new session before restart', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# priority alpha\n' + 'a'.repeat(2000))
    writeFileSync(join(repoB, 'AGENTS.md'), '# priority bravo\n' + 'b'.repeat(2000))
    const stack = await mountRegistryStack(join(dshHome, 'storages'), {}, {
      beforeGate: async (ctx) => {
        await ctx.plugin(SessionProjectionRegistry)
        await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace })
        await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
      },
    })
    try {
      await stack.ctx.plugin(Instructions, { maxBytes: 900 })
      await stack.registry.add(fixture.workspace, { path: repoA })
      await stack.registry.add(fixture.workspace, { path: repoB })

      const firstStep = async (): Promise<string> => {
        const sessionId = SessionId(`sess-priority-${counter += 1}`)
        const session = detachedSession(sessionId, undefined, {
          version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0,
          isSeeded: false, cwd: fixture.workspace,
        })
        const messages: UserMessage[] = []
        const decision = await stack.ctx.waterfall(
          'agent/pre-step',
          { agent: { session } as unknown as Agent, messages, turn: 1, step: 1, signal: new AbortController().signal },
          async (): Promise<PreStepDecision> => ({ kind: 'enter', messages }),
        )
        expect(decision.kind).toBe('enter')
        return decision.kind === 'enter' ? textOf(decision.messages[0]) : ''
      }

      const before = await firstStep()
      expect(before).toContain('# priority alpha')
      expect(before).not.toContain('# priority bravo')
      await stack.registry.move(fixture.workspace, { kind: 'ordinal', ordinal: 2 }, { kind: 'ordinal', ordinal: 1 })
      const after = await firstStep()
      expect(after).toContain('# priority bravo')
      expect(after).not.toContain('# priority alpha')
    } finally {
      await stack.dispose()
    }
  })

  it('is shared across every additional root rather than granted per root', async () => {
    const chunk = '# rules '.repeat(200)
    writeFileSync(join(repoA, 'AGENTS.md'), chunk)
    writeFileSync(join(repoB, 'AGENTS.md'), chunk)
    const maxBytes = 900
    const world = await mountWorld({ maxBytes }, [repoA, repoB])

    const text = textOf(await world.step())
    const rendered = text.slice(text.indexOf('Instructions for additional workspace root'))
    expect(rendered.length).toBeGreaterThan(0)
    // The framing sentence is this row's own; the rendered instruction payload
    // is what the budget bounds, and two roots must not each get `maxBytes`.
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(maxBytes * 2)
  })

  it('is disabled entirely by a non-positive budget', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# repo-a rules')
    const world = await mountWorld({ maxBytes: 0 }, [repoA])
    expect(await world.step()).toBeUndefined()
  })
})

describe('composeInstructionMessage', () => {
  it('says nothing when there is nothing to add or retract', () => {
    expect(Instructions.composeInstructionMessage([], [], [])).toBeUndefined()
  })

  it('states that the roots are part of this workspace', () => {
    const text = Instructions.composeInstructionMessage([{ root: '/r', text: 'rules' }], [], [])
    expect(text).toContain('additional roots')
    expect(text).toContain('/r')
    expect(text).toContain('rules')
  })

  it('carries additions and retractions in one message', () => {
    const text = Instructions.composeInstructionMessage([{ root: '/a', text: 'rules' }], ['/b'], [])
    expect(text).toContain('/a')
    expect(text).toContain('/b')
    expect(text).toContain('no longer')
  })

  it('withdraws a removed file in the same message, in path order', () => {
    const text = Instructions.composeInstructionMessage([], [], [
      { root: '/r', path: '/r/z/AGENTS.md' },
      { root: '/r', path: '/r/a/AGENTS.md' },
    ])
    expect(text).toContain('/r/a/AGENTS.md')
    expect(text).toContain('/r/z/AGENTS.md')
    expect(text?.indexOf('/r/a/AGENTS.md')).toBeLessThan(text?.indexOf('/r/z/AGENTS.md') ?? -1)
    expect(text).toContain('no longer apply')
  })
})

describe('delivery bookkeeping under pressure', () => {
  it.each(['omitted', 'truncated'] as const)('retries a nested file that was %s without another touch', async (kind) => {
    const nested = join(repoB, 'src')
    mkdirSync(nested)
    writeFileSync(join(repoB, 'AGENTS.md'), '# root rules')
    writeFileSync(join(nested, 'AGENTS.md'), '# nested complete rules')
    const world = await mountWorld({}, [repoB])
    world.touch(join(nested, 'file.ts'))
    const api = (await instructionsApi())!
    vi.spyOn(api, 'render').mockImplementationOnce(files => ({
      text: '# root rules and possibly partial nested rules',
      omitted: kind === 'omitted' ? [files[1]!] : [],
      truncated: kind === 'truncated' ? [{ displayPath: files[1]!.displayPath, originalBytes: 100, includedBytes: 10 }] : [],
    }))
    await world.step()
    expect(textOf(await world.step())).toContain('# nested complete rules')
    expect(await world.step()).toBeUndefined()
  })

  it('withdraws a partially delivered file if it disappears', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# rules')
    const world = await mountWorld({}, [repoA])
    const api = (await instructionsApi())!
    vi.spyOn(api, 'render').mockImplementationOnce(files => ({
      text: '# partial rules', omitted: [],
      truncated: [{ displayPath: files[0]!.displayPath, originalBytes: 100, includedBytes: 10 }],
    }))
    await world.step()
    rmSync(join(repoA, 'AGENTS.md'))
    expect(textOf(await world.step())).toContain('no longer present')
  })

  it('checks withdrawals in later roots even when the first consumes the budget', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# A')
    writeFileSync(join(repoB, 'AGENTS.md'), '# B')
    const world = await mountWorld({}, [repoA, repoB])
    await world.step()
    writeFileSync(join(repoA, 'AGENTS.md'), '# A changed')
    rmSync(join(repoB, 'AGENTS.md'))
    const api = (await instructionsApi())!
    vi.spyOn(api, 'render').mockReturnValueOnce({ text: 'x'.repeat(Instructions.DEFAULT_MAX_BYTES), omitted: [], truncated: [] })
    expect(textOf(await world.step())).toContain('no longer present')
  })

  it('retries delivery after the message constructor rejects', async () => {
    mkdirSync(join(repoA, 'src'))
    writeFileSync(join(repoA, 'src', 'AGENTS.md'), '# nested rules')
    const world = await mountWorld({}, [repoA])
    world.touch(join(repoA, 'src', 'file.ts'))
    vi.spyOn(LlmMessage, 'createInstructionMessage').mockRejectedValueOnce(new Error('message unavailable'))
    await expect(world.step()).rejects.toThrow('message unavailable')
    expect(textOf(await world.step())).toContain('# nested rules')
    expect(await world.step()).toBeUndefined()
  })

  it('does not commit delivery state when cancellation arrives during message construction', async () => {
    writeFileSync(join(repoA, 'AGENTS.md'), '# rules to retry')
    const world = await mountWorld({}, [repoA])
    const controller = new AbortController()
    const create = LlmMessage.createInstructionMessage
    vi.spyOn(LlmMessage, 'createInstructionMessage').mockImplementationOnce(async input => {
      const message = await create(input)
      controller.abort(new Error('cancelled step'))
      return message
    })
    await expect(world.decide([], controller.signal)).rejects.toThrow('cancelled step')
    expect(textOf(await world.step())).toContain('# rules to retry')
  })

  it('isolates equal tool call ids in different sessions', async () => {
    mkdirSync(join(repoA, 'src'))
    writeFileSync(join(repoA, 'src', 'AGENTS.md'), '# first session nested rules')
    const world = await mountWorld({}, [repoA])
    const sessionId = SessionId('other-session')
    const other = detachedSession(sessionId, undefined, {
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, isSeeded: false, cwd: fixture.workspace,
    })
    const complete = world.touch(join(repoA, 'src', 'file.ts'), { callId: 'same', deferResult: true })
    world.touch(join(repoA, 'other.ts'), { callId: 'same', session: other })
    complete()
    expect(textOf(await world.step())).toContain('# first session nested rules')
  })
})

it('captures relative touches before a later cwd change, independently for each session', async () => {
  for (const root of [repoA, repoB]) {
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'AGENTS.md'), `nested ${root}`)
  }
  const world = await mountWorld({}, [repoA, repoB])
  let cwd = repoA
  await world.ctx.plugin({ name: 'directory-fixture', apply(ctx: Context) {
    ctx.provide('workingDirectory' as never, { get: (session: Session) => session === world.session ? cwd : repoB } as never)
  } })
  const complete = world.touch('src/file.ts', { deferResult: true })
  cwd = repoB
  complete()
  const text = textOf(await world.step())
  expect(text).toContain(`nested ${repoA}`)
  expect(text).not.toContain(`nested ${repoB}`)
  expect(await world.step()).toBeUndefined()
})

it('prefers the successful native observed target when cwd recovery changes the resolution base', async () => {
  mkdirSync(join(repoB, 'src')); writeFileSync(join(repoB, 'src', 'AGENTS.md'), '# observed directory')
  const world = await mountWorld({}, [repoA, repoB])
  const complete = world.touch('src/file.ts', { callId: 'observed-call', deferResult: true })
  const exec = { agent: { session: world.session }, name: 'read', callId: 'observed-call' }
  const waterfall = world.ctx.waterfall.bind(world.ctx) as any
  await waterfall('tools/execute', exec, async () => {
    const target = await world.ctx.fs.resolve(join(repoB, 'src', 'file.ts'))
    world.ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
    return {}
  })
  complete()
  expect(textOf(await world.step())).toContain('# observed directory')
})

it('does not inject the shared agents global file while walking an additional root', async () => {
  const agentsHome = join(fixture.base, 'agents-home'); mkdirSync(agentsHome)
  writeFileSync(join(agentsHome, 'AGENTS.md'), '# shared global instructions')
  writeFileSync(join(repoA, 'AGENTS.md'), '# additional instructions')
  vi.stubEnv('DSH_AGENTS_HOME', agentsHome)
  try {
    const world = await mountWorld({}, [repoA])
    const text = textOf(await world.step())
    expect(text).toContain('# additional instructions')
    expect(text).not.toContain('# shared global instructions')
  } finally { vi.unstubAllEnvs() }
})

it('does not add a second copy of an identical native baseline in the same step', async () => {
  const { createHash } = await import('node:crypto')
  const content = '# native additional baseline'
  writeFileSync(join(repoA, 'AGENTS.md'), content)
  const world = await mountWorld({}, [repoA])
  await world.ctx.plugin({ name: 'directory-fixture', apply(ctx: Context) {
    ctx.provide('workingDirectory' as never, { get: () => repoA } as never)
  } })
  const native = createUserMessage({ content: [{ type: 'text', text: content }], source: {
    kind: 'agent-instructions', form: 'instructions', baseline: true,
    baselineIdentity: JSON.stringify({ projectRoot: '' }),
    changes: [{ action: 'set', scope: 'AGENTS.md', path: 'AGENTS.md', digest: createHash('sha1').update(content).digest('hex') }],
  } } as any)
  expect(await world.step([native])).toBeUndefined()
  expect(await world.step()).toBeUndefined()
  world.roots([])
  expect(textOf(await world.step())).toContain('no longer an additional root')
})

it.each(['remove', 'replacement', 'replacement-same-scope', 'retry'] as const)(
  're-delivers a borrowed native copy after %s without another touch', async mode => {
    const { createHash } = await import('node:crypto')
    const nested = join(repoA, 'src')
    mkdirSync(nested)
    const content = '# borrowed nested rules'
    writeFileSync(join(nested, 'AGENTS.md'), content)
    const world = await mountWorld({}, [repoA])
    let cwd = nested
    await world.ctx.plugin({ name: 'directory-fixture', apply(ctx: Context) {
      ctx.provide('workingDirectory' as never, { get: () => cwd } as never)
    } })
    world.touch(join(nested, 'file.ts'))
    const native = createUserMessage({ content: [{ type: 'text', text: content }], source: {
      kind: 'agent-instructions', form: 'instructions', baseline: true,
      baselineIdentity: JSON.stringify({ projectRoot: '..' }),
      changes: [{ action: 'set', scope: 'src/AGENTS.md', path: 'src/AGENTS.md', digest: createHash('sha1').update(content).digest('hex') }],
    } } as any)
    expect(await world.step([native])).toBeUndefined()
    expect(await world.step()).toBeUndefined()
    // A refreshed native baseline still representing this exact file remains
    // deduplicated, and its borrowed state must survive for later withdrawal.
    expect(await world.step([native])).toBeUndefined()
    cwd = repoB
    const replacement = mode === 'replacement' || mode === 'replacement-same-scope'
    const withdrawal = createUserMessage({ content: [{ type: 'text', text: 'Native baseline changed' }], source: {
      kind: 'agent-instructions', form: 'instructions',
      ...(replacement ? { baseline: true, baselineIdentity: JSON.stringify({ projectRoot: '' }) } : {}),
      // Native replacement can reuse the same relative scope in a different
      // project without emitting a remove for the old project's file.
      changes: mode === 'replacement-same-scope'
        ? [{ action: 'set', scope: 'src/AGENTS.md', path: 'src/AGENTS.md', digest: createHash('sha1').update(content).digest('hex') }]
        : [{ action: 'remove', scope: 'src/AGENTS.md', path: 'src/AGENTS.md' }],
    } } as any)
    if (mode === 'retry') {
      const create = vi.spyOn(LlmMessage, 'createInstructionMessage').mockRejectedValueOnce(new Error('delivery failed'))
      await expect(world.step([withdrawal])).rejects.toThrow('delivery failed')
      create.mockRestore()
      expect(textOf(await world.step())).toContain(content)
    } else expect(textOf(await world.step([withdrawal]))).toContain(content)
    expect(await world.step()).toBeUndefined()
    // Native removal must not invalidate a copy the plugin itself delivered.
    expect(await world.step([withdrawal])).toBeUndefined()
    world.roots([])
    expect(textOf(await world.step())).toContain('no longer an additional root')
  },
)

it('discards instruction deliveries if the root is revoked during the read', async () => {
  writeFileSync(join(repoA, 'AGENTS.md'), '# revoked during I/O')
  const world = await mountWorld({}, [repoA])
  const read = world.ctx.fs.readText.bind(world.ctx.fs)
  vi.spyOn(world.ctx.fs, 'readText').mockImplementationOnce(async (...args) => {
    const content = await read(...args)
    world.roots([])
    return content
  })
  expect(await world.step()).toBeUndefined()
})
