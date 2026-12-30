/** Private adapter probes. The DSH dispatch port, lifecycle and transport are
 * fixtures. The root facade and execution frames are real. No approval is issued. */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { fail, ok, type Budget, type Invocation, type Origin, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { isValidUuid } from '@dsh-plugin-multi-root-workspace/domain'
import type { DispatchBinding, DispatchExecution, ManagedHost, ManagedOpsGuard } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { activeOperationFrame, createEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { fileBoundary } from '../../packages/distribution/src/internal/managed-call-ids.ts'
import { dispatchHandlers } from '../../packages/distribution/src/internal/managed-dispatch.ts'
import * as installed from '../../src/production/installed-authority.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import { createRootAuthorityFacade, rootOriginOf } from '../../src/production/root-gate.ts'
import { MultiRootScopeService } from '../../src/scope.ts'
import { asHash, asId, createTestAuthority, testBudget, testInvocation } from '../support/execution-fixtures.ts'
import { asU64 } from '../support/application-memory.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'

const catalog = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
const stale = 'stale-authorization'
const invalid = { ok: false, error: { code: 'invalid-ref' } }
afterEach(() => vi.restoreAllMocks())

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

async function fixture(mode: 'native' | 'enhanced') {
  const work = createFixtureWorkspace('dispatch-map')
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { work.dispose() }
  })
  const session = { id: 'session/原始', header: { cwd: work.workspace } }
  ctx.provide('sessions', { get: (id: string) => id === session.id ? session : undefined } as never)
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: work.workspace }) } as never)
  await ctx.plugin(MultiRootScopeService, {})
  const identity = productionIdentity(ctx)
  const memory = createTestAuthority()
  const member = asId(randomUUID())
  const incarnation = asId(randomUUID())
  let bound!: Origin
  const transport = {
    generation: identity.generation,
    bindOrigin: vi.fn(async (origin: Origin) => { bound = structuredClone(origin); return ok(asU64('1')) }),
    admitExecution: vi.fn(async (invocation: Invocation, budget: Budget) => {
      const origin = structuredClone(bound)
      const result = await memory.authority.admit(invocation, budget)
      if (!result.ok) return result
      const rows = invocation.targets.length ? [{
        member, incarnation, canonical: work.outside, state: 'available', access: 'read-write',
        grantEpoch: asU64('1'), availabilityEpoch: asU64('1'),
      }] : []
      const admission = rows.length ? { ...result.value, stamps: [{ ...result.value.stamps[0]!, incarnations: [incarnation] }] } : result.value
      return ok({ kind: 'execution', binding: asHash('binding'), origin, mode, admission,
        invocation: structuredClone(invocation), capabilities: asHash('capabilities'), rows })
    }),
  }
  const channel = {
    profile: identity.profile, generation: identity.generation, facade: transport, connected: true, connection: 1,
    captureConnection() {
      const initial = this.connection
      return () => this.connection === initial
    },
  }
  const startup = { host: channel, identity, launch: { enhanced: mode === 'enhanced' ? {} : undefined }, policyCurrent: () => true }
  vi.spyOn(installed, 'installedAuthority').mockImplementation(root => root === ctx ? startup as never : undefined)
  const lifecycle = { hold: vi.fn(async () => ok(asU64('1'))), check: () => ok(true as const) }
  const facade = createRootAuthorityFacade(ctx, lifecycle)
  const enforcement = createEnforcement({ authority: facade, resolveScope: facade.resolveScope })
  const files = fileBoundary(enforcement, () => host, () => host.precheck())
  const resolve = files.resolve((source: Invocation) => ok(source))
  const state = { binding: { hostRun: identity.hostRun }, ops: undefined as ManagedOpsGuard | undefined }
  const host = {
    get binding() { return state.binding },
    precheck: vi.fn(() => channel.connected ? ok({}) : fail('authority-unavailable', 'disconnected')),
    enforcement: files.enforcement,
    opsDispatchGuard: () => state.ops,
    ...(mode === 'enhanced' ? { enhanced: {} } : {}),
  } as unknown as ManagedHost
  const facts = { 'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false }
  const inputs = new WeakMap<DispatchExecution, { invocation: Invocation; budget: Budget }>()
  const prepare = vi.fn(async (_exec: DispatchExecution) => {})
  const around = vi.fn(async (_exec: DispatchExecution, next: () => Promise<unknown>) => await next())
  const tools = { guard: () => () => {} }
  const port: DispatchBinding = {
    hostContext: { tools, on: () => () => {} },
    installation: () => ({ required: ['tools'], versions: { tools: '0.2.3-alpha.4' }, allowlist: ['0.2.3-alpha.4'] }),
    services: () => ({ fs: {}, sandbox: {}, tools }),
    native: { fs: Object, sandbox: Object },
    prepare, around,
    resolve(exec: DispatchExecution) {
      const input = inputs.get(exec)
      return input ? ok({ ...input, facts }) : fail('invalid-ref', 'unknown execution')
    },
  }
  const runs: Invocation[] = []
  const handlers = dispatchHandlers(host, port, {
    requirements: catalog.defaultRequirements(), release: '0.2.3-alpha.4',
    run(invocation, budget, body) {
      runs.push(invocation)
      return enforcement.withOperation(invocation, budget, body)
    },
  })
  function call(name: string, tool = 'write') {
    const args = { file_path: 'example', content: 'data' }
    const origin = must(rootOriginOf(ctx, session.id))
    const invocation = testInvocation({ tool, call: asId(name), args: sha256Hex(canonicalJson(args)), origin })
    const budget = testBudget(30_000)
    const exec = { name: invocation.tool, callId: name, rootCallId: name, token: Symbol('one call'),
      agent: { session }, signal: budget.signal, arguments: args }
    inputs.set(exec, { invocation, budget })
    const body = vi.fn(async () => {
      const frame = activeOperationFrame()!
      expect(frame.invocation.call).toBe(frame.admission.call)
      expect(frame.scope.dispatchCallId).toBe(frame.admission.call)
      expect(frame.invocation.origin).toEqual(origin)
      expect(runs).toContain(frame.invocation)
      return frame.invocation.call
    })
    return { invocation, budget, exec, body, guard: () => handlers.guard(exec),
      execute: (next: () => Promise<unknown> = body) => handlers.execute(exec, next) }
  }
  return { call, member, memory, runs, host, resolve, channel, transport, facade, prepare, around, state, lifecycle, inputs }
}

function childOf({ invocation }: { invocation: Invocation }): Invocation {
  return { ...invocation, call: asId(randomUUID()), parent: invocation.call }
}

describe.each(['native', 'enhanced'] as const)('%s installed call identity with simulated transport', mode => {
  it('uses one fresh UUID per DSH prepare and preserves original spelling and object identity', async () => {
    const f = await fixture(mode)
    const literal = randomUUID().toUpperCase()
    const names = ['call-0', 'call-0', '业务/编辑', 'é', 'e\u0301', literal, literal]
    const ids = new Set<string>()
    for (const [index, name] of names.entries()) {
      const input = f.call(name)
      const original = structuredClone(input.invocation)
      expect(input.guard()).toBeUndefined()
      const call = await input.execute()
      const wire = f.memory.state.calls[index]!
      expect(isValidUuid(wire.call)).toBe(true)
      expect(ids.has(wire.call)).toBe(false)
      ids.add(wire.call)
      expect(call).toBe(wire.call)
      expect(wire.call === name).toBe(index === 5)
      expect(input.exec.callId).toBe(name)
      expect(input.exec.rootCallId).toBe(name)
      expect(input.invocation).toEqual(original)
      expect(wire).toEqual({ ...original, call, origin: { ...original.origin, session: wire.origin.session } })
      expect(f.runs[index]).toEqual({ ...original, call })
      expect(isValidUuid(wire.origin.session)).toBe(true)
      expect(input.body).toHaveBeenCalledOnce()
      expect(activeOperationFrame()).toBeUndefined()
      await expect(input.execute()).rejects.toThrow(stale)
    }
    expect(f.memory.state.calls).toHaveLength(names.length)
  })

  it('separates two simultaneous roots carrying the same original name', async () => {
    const f = await fixture(mode)
    const left = f.call('same-name')
    const right = f.call('same-name')
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    expect(left.guard()).toBeUndefined()
    expect(right.guard()).toBeUndefined()
    const pending = left.execute(async () => {
      const frame = activeOperationFrame()!
      started.resolve()
      await resume.promise
      expect(activeOperationFrame()).toBe(frame)
      return left.body()
    })
    await started.promise
    let second
    try { second = await right.execute() } finally { resume.resolve() }
    expect(await pending).not.toBe(second)
    expect(f.transport.admitExecution).toHaveBeenCalledTimes(2)
  })

  it('never recycles the wire call of a denied operation on a later retry', async () => {
    const f = await fixture(mode)
    f.memory.state.revoked = true
    const first = f.call('request')
    expect(first.guard()).toBeUndefined()
    await expect(first.execute()).rejects.toThrow('admission-denied')
    f.memory.state.revoked = false
    const later = f.call('request')
    expect(later.guard()).toBeUndefined()
    expect(await later.execute()).not.toBe(f.memory.state.calls[0]!.call)
    expect(f.memory.state.calls).toHaveLength(2)
  })

  it('rejects an external UUID equal to a previously allocated random call', async () => {
    const f = await fixture(mode)
    const first = f.call('raw')
    expect(first.guard()).toBeUndefined()
    await first.execute()
    const replay = f.call(f.memory.state.calls[0]!.call.toUpperCase())
    expect(replay.guard()).toBe(stale)
    await expect(replay.execute()).rejects.toThrow(stale)
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('refuses a lossy name before preparing the dispatch', async () => {
    const f = await fixture(mode)
    const input = f.call('invalid-\ud800')
    expect(input.guard()).toBe('invalid-composition')
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(0)
  })

  it.each(['call', 'parent'] as const)('does not send an unconverted %s through the installed facade directly', async field => {
    const f = await fixture(mode)
    const input = f.call(randomUUID())
    input.invocation[field] = asId('untranslated')
    expect(await f.facade.admit(input.invocation, input.budget)).toMatchObject(invalid)
    expect(f.lifecycle.hold).not.toHaveBeenCalled()
    expect(f.transport.bindOrigin).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(0)
  })

  it('requires the original invocation object at immediate scope consumption', async () => {
    const f = await fixture(mode)
    const { invocation, budget } = f.call(randomUUID())
    const admission = must(await f.facade.admit(invocation, budget))
    expect(f.facade.resolveScope({ invocation: structuredClone(invocation), admission }))
      .toMatchObject({ error: { code: stale } })
    expect(f.facade.resolveScope({ invocation, admission })).toMatchObject({ error: { code: stale } })
  })

  it('refuses a copied prepared invocation even when the values are unchanged', async () => {
    const f = await fixture(mode)
    const input = f.call('same')
    f.around.mockImplementation(async (exec, next) => {
      f.inputs.set(exec, { invocation: { ...input.invocation }, budget: input.budget })
      return await next()
    })
    expect(input.guard()).toBeUndefined()
    await expect(input.execute()).rejects.toThrow(stale)
    expect(input.body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('rejects a second root entering from the tool body even with a new object', async () => {
    const f = await fixture(mode)
    const first = f.call('same')
    const other = f.call('same')
    expect(first.guard()).toBeUndefined()
    await first.execute(async () => {
      expect(other.guard()).toBe(stale)
      await expect(other.execute()).rejects.toThrow(stale)
    })
    expect(other.body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('rejects an externally prepared root entering from the active tool body', async () => {
    const f = await fixture(mode)
    const first = f.call('same')
    const other = f.call('different')
    expect(first.guard()).toBeUndefined()
    expect(other.guard()).toBeUndefined()
    await first.execute(async () => { await expect(other.execute()).rejects.toThrow(stale) })
    expect(other.body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('refuses an unbound file mutation carrying the exact parent call and session', async () => {
    const f = await fixture(mode)
    const input = f.call(randomUUID())
    const body = vi.fn(async () => ok(true))
    expect(input.guard()).toBeUndefined()
    await input.execute(async () => {
      const raw = { ...input.invocation, parent: input.invocation.call, call: asId(randomUUID()) }
      const result = await f.host.enforcement.withOperation(raw, input.budget, body)
      expect(result).toMatchObject({ error: { code: stale } })
    })
    expect(body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('links the file resolver to the active original and opens a second independent admission', async () => {
    const f = await fixture(mode)
    const input = f.call('call-0')
    expect(input.guard()).toBeUndefined()
    await input.execute(async () => {
      const frame = activeOperationFrame()!
      const raw = { ...input.invocation, parent: input.invocation.call, call: asId(randomUUID()) }
      const mapped = must(f.resolve(raw))
      expect(mapped).toEqual({ ...raw, parent: frame.invocation.call })
      const body = vi.fn(async () => {
        const current = activeOperationFrame()!
        expect(current).not.toBe(frame)
        expect(current.invocation).toBe(mapped)
        expect(current.admission.call).toBe(raw.call)
        expect(current.scope.dispatchCallId).toBe(raw.call)
        expect(current.admission.snapshot).not.toEqual(frame.admission.snapshot)
        return ok(true)
      })
      expect(await f.host.enforcement.withOperation(mapped, input.budget, body)).toEqual(ok(true))
      expect(activeOperationFrame()).toBe(frame)
      expect(await f.host.enforcement.withOperation(mapped, input.budget, body)).toMatchObject({ error: { code: stale } })
      expect(f.resolve(raw)).toMatchObject({ error: { code: stale } })
      expect(body).toHaveBeenCalledOnce()
      expect(raw.parent).toBe('call-0')
      expect(input.exec.callId).toBe('call-0')
    })
    const [outer, inner] = f.memory.state.calls
    expect(f.memory.state.calls).toHaveLength(2)
    expect(inner!.origin.session).toBe(outer!.origin.session)
    expect(inner!.parent).toBe(outer!.call)
    expect(inner!.call).not.toBe(outer!.call)
    expect(f.lifecycle.hold).toHaveBeenCalledTimes(2)
  })

  it('consumes a file resolution on its first attempt even when lifecycle precheck fails', async () => {
    const f = await fixture(mode)
    const input = f.call('call-0')
    const body = vi.fn(async () => ok(true))
    expect(input.guard()).toBeUndefined()
    await input.execute(async () => {
      const raw = { ...input.invocation, parent: input.invocation.call, call: asId(randomUUID()) }
      const mapped = must(f.resolve(raw))
      f.channel.connected = false
      const first = await f.host.enforcement.withOperation(mapped, input.budget, body)
      f.channel.connected = true
      expect(first).toMatchObject({ error: { code: 'authority-unavailable' } })
      return await f.host.enforcement.withOperation(mapped, input.budget, body)
    }).then(result => expect(result).toMatchObject({ error: { code: stale } }))
    expect(body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('rejects a mutation from the previous same-name call and an equal origin copy', async () => {
    const f = await fixture(mode)
    const first = f.call('call-0')
    const second = f.call('call-0')
    expect(first.guard()).toBeUndefined()
    await first.execute()
    expect(second.guard()).toBeUndefined()
    await second.execute(async () => {
      expect(first.invocation).toEqual(second.invocation)
      const raw = childOf(second)
      for (const changed of [childOf(first), { ...raw, origin: { ...raw.origin } }]) {
        expect(f.resolve(changed)).toMatchObject({ error: { code: stale } })
      }
      const mapped = must(f.resolve(raw))
      expect(mapped.parent).toBe(f.memory.state.calls[1]!.call)
      expect(mapped.parent).not.toBe(f.memory.state.calls[0]!.call)
    })
    expect(f.memory.state.calls).toHaveLength(2)
  })

  it('checks all child fields against the prepared call and reserves its UUID across roots', async () => {
    const f = await fixture(mode)
    const input = f.call('raw')
    const raw = childOf(input)
    expect(input.guard()).toBeUndefined()
    await input.execute(async () => {
      const { invocation } = activeOperationFrame()!
      const invalid = [
        { parent: invocation.call }, { call: invocation.call }, { call: asId('late-raw') },
        { tool: 'edit' }, { kind: 'read' }, { args: asHash('other') }, { approval: asId(randomUUID()) },
        { limits: asHash('other') }, { policy: asHash('other') },
        { env: { kind: 'local' as const, namespace: asHash('other') } },
        { targets: [{ member: f.member, components: ['next'] }] },
      ]
      for (const change of invalid) {
        expect(f.resolve({ ...raw, ...change })).toMatchObject({ error: { code: stale } })
      }
      const mapped = must(f.resolve(raw))
      expect(Object.isFrozen(mapped)).toBe(true)
      expect(Object.isFrozen(mapped.origin)).toBe(true)
      expect(Object.isFrozen(mapped.targets)).toBe(true)
      expect(f.resolve(childOf(input))).toMatchObject({ error: { code: stale } })
    })
    expect(f.call(raw.call.toUpperCase()).guard()).toBe(stale)
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it.each(['call', 'snapshot', 'stamps', 'rights', 'deny', 'object'] as const)(
    'refuses a parent whose accepted admission changed at %s', async field => {
    const f = await fixture(mode)
    const input = f.call('raw')
    expect(input.guard()).toBeUndefined()
    const result = await input.execute(async () => {
      const frame = activeOperationFrame()!
      const changes = {
        call: asId(randomUUID()), snapshot: asHash('other'), stamps: [],
        rights: [{ target: { member: f.member, components: ['file'] }, access: 'write' }], deny: [asHash('other')],
      }
      if (field === 'object') Object.assign(frame, { admission: structuredClone(frame.admission) })
      else Object.assign(frame.admission, { [field]: changes[field] })
      return f.resolve(childOf(input))
    })
    expect(result).toMatchObject({ error: { code: stale } })
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it.each(['source', 'arguments', 'binding', 'signal', 'deadline', 'copy'] as const)(
    'rejects a change to %s between file resolution and lock acquisition', async field => {
    const f = await fixture(mode)
    const input = f.call('raw')
    const raw = childOf(input)
    const body = vi.fn(async () => ok(true))
    expect(input.guard()).toBeUndefined()
    const result = await input.execute(async () => {
      const mapped = must(f.resolve(raw))
      const budget = { ...input.budget }
      await Promise.resolve()
      if (field === 'source') raw.policy = asHash('other')
      if (field === 'arguments') input.exec.arguments.content = 'changed'
      if (field === 'binding') f.state.binding = { ...f.state.binding }
      if (field === 'signal') budget.signal = new AbortController().signal
      if (field === 'deadline') budget.deadlineMonoMs++
      return await f.host.enforcement.withOperation(field === 'copy' ? { ...mapped } : mapped, budget, body)
    })
    expect(result).toMatchObject({ error: { code: stale } })
    expect(body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('refuses a resolved child whose parent returned before the lock was acquired', async () => {
    const f = await fixture(mode)
    const input = f.call('raw')
    const body = vi.fn(async () => ok(true))
    expect(input.guard()).toBeUndefined()
    const mapped = await input.execute(async () => must(f.resolve(childOf(input)))) as Invocation
    const result = await f.host.enforcement.withOperation(mapped, input.budget, body)
    expect(result).toMatchObject({ error: { code: stale } })
    expect(f.resolve(childOf(input))).toMatchObject({ error: { code: stale } })
    expect(body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it.each(['parent', 'connection', 'source', 'response'] as const)(
    'discards a late independent reply after a change to %s', async field => {
    const f = await fixture(mode)
    const input = f.call('raw')
    const raw = childOf(input)
    const body = vi.fn(async () => ok(true))
    const sent = Promise.withResolvers<void>()
    const deliver = Promise.withResolvers<void>()
    let pending!: Promise<Result<boolean>>
    expect(input.guard()).toBeUndefined()
    await input.execute(async () => {
      const mapped = must(f.resolve(raw))
      const admit = f.transport.admitExecution.getMockImplementation()!
      f.transport.admitExecution.mockImplementationOnce(async (...args) => {
        const response = await admit(...args)
        sent.resolve()
        await deliver.promise
        if (field === 'response' && response.ok) response.value.invocation.parent = asId(randomUUID())
        return response
      })
      pending = f.host.enforcement.withOperation(mapped, input.budget, body)
      await sent.promise
      if (field === 'connection') f.channel.connection++
      if (field === 'source') raw.call = asId(randomUUID())
      if (field !== 'parent') {
        deliver.resolve()
        await pending
      }
    })
    deliver.resolve()
    const code = field === 'connection' || field === 'response' ? 'authority-changed' : stale
    expect(await pending).toMatchObject({ error: { code } })
    expect(body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(2)
  })

  it('preserves an accepted tool frame but requires a new decision for the actual mutation', async () => {
    const f = await fixture(mode)
    const input = f.call('edit-0', 'edit')
    const body = vi.fn(async () => ok(true))
    expect(input.guard()).toBeUndefined()
    const completed = await input.execute(async () => {
      const frame = activeOperationFrame()!
      f.memory.state.revoked = true
      const mapped = must(f.resolve(childOf(input)))
      const result = await f.host.enforcement.withOperation(mapped, input.budget, body)
      expect(result).toMatchObject({ error: { code: 'admission-denied' } })
      expect(activeOperationFrame()).toBe(frame)
      expect(f.host.enforcement.operation(frame.handle)?.admission).toBe(frame.admission)
      return 'original completed'
    })
    expect(completed).toBe('original completed')
    expect(body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(2)
    expect(f.memory.state.calls[1]!.parent).toBe(f.memory.state.calls[0]!.call)
  })
})

it('binds each ordered Native member patch target to a distinct mutation and stops after the last', async () => {
  const f = await fixture('native')
  const input = f.call('patch-0', 'apply_patch')
  const targets = ['first', 'second'].map(name => ({ member: f.member, components: [name] }))
  input.invocation.targets = targets
  const body = vi.fn(async () => ok(true))
  expect(input.guard()).toBeUndefined()
  await input.execute(async () => {
    const step = (index: number) => ({ ...childOf(input), targets: [targets[index]!] })
    expect(f.resolve(step(1))).toMatchObject({ error: { code: stale } })
    for (const index of [0, 1]) {
      const mapped = must(f.resolve(step(index)))
      expect(f.resolve(step(1))).toMatchObject({ error: { code: stale } })
      expect(await f.host.enforcement.withOperation(mapped, input.budget, body)).toEqual(ok(true))
      expect(f.resolve(step(index))).toMatchObject({ error: { code: stale } })
    }
    expect(f.resolve({ ...childOf(input), targets: [] })).toMatchObject({ error: { code: stale } })
  })
  const calls = f.memory.state.calls
  expect(body).toHaveBeenCalledTimes(2)
  expect(new Set(calls.map(row => row.call)).size).toBe(3)
  expect(calls.map(row => row.targets)).toEqual([targets, [targets[0]], [targets[1]]])
  expect(calls.slice(1).every(row => row.parent === calls[0]!.call)).toBe(true)
})

it('admits a pre-bound Enhanced move as one ordered pair between two independent actions', async () => {
  const f = await fixture('enhanced')
  const input = f.call('ordered-move', 'apply_patch')
  const targets = ['first', 'source', 'destination', 'last'].map(name => ({ member: f.member, components: [name] }))
  input.invocation.targets = targets
  Object.assign(f.inputs.get(input.exec)!, { fileSteps: Object.freeze([1, 2, 1]) })
  const body = vi.fn(async () => ok(true))
  expect(input.guard()).toBeUndefined()
  await input.execute(async () => {
    const step = (...indices: number[]) => ({ ...childOf(input), targets: indices.map(i => targets[i]!) })
    const deny = (...indices: number[]) => expect(f.resolve(step(...indices))).toMatchObject({ error: { code: stale } })
    const run = async (...indices: number[]) => {
      const mapped = must(f.resolve(step(...indices)))
      deny(...indices)
      expect(await f.host.enforcement.withOperation(mapped, input.budget, body)).toEqual(ok(true))
      deny(...indices)
    }
    deny(0, 1)
    await run(0)
    deny(1)
    deny(2, 1)
    deny(1, 3)
    deny(1, 2, 3)
    await run(1, 2)
    await run(3)
    deny()
  })
  expect(body).toHaveBeenCalledTimes(3)
  expect(f.memory.state.calls.map(call => call.targets)).toEqual([targets, [targets[0]], targets.slice(1, 3), [targets[3]]])
})

it.each(['native', 'wrong-length', 'mutable', 'bad-width', 'late-change', 'expired'] as const)(
  'rejects invalid or expired move binding (%s)', async variant => {
    const f = await fixture(variant === 'native' ? 'native' : 'enhanced')
    const input = f.call('move', 'apply_patch')
    input.invocation.targets = ['from', 'to'].map(name => ({ member: f.member, components: [name] }))
    const source = f.inputs.get(input.exec)!
    const widths = variant === 'wrong-length' ? [2, 1] : variant === 'bad-width' ? [0, 2] : [2]
    Object.assign(source, { fileSteps: variant === 'mutable' ? widths : Object.freeze(widths) })
    if (variant !== 'late-change' && variant !== 'expired') {
      expect(input.guard()).toBe(stale)
      return
    }
    expect(input.guard()).toBeUndefined()
    if (variant === 'late-change') {
      Object.assign(source, { fileSteps: Object.freeze([1, 1]) })
      await expect(input.execute()).rejects.toThrow(stale)
      expect(f.memory.state.calls).toHaveLength(0)
      return
    }
    const mapped = await input.execute(async () => must(f.resolve(childOf(input)))) as Invocation
    const body = vi.fn(async () => ok(true))
    expect(await f.host.enforcement.withOperation(mapped, input.budget, body)).toMatchObject({ error: { code: stale } })
    expect(body).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  },
)

it.each(['locked', 'admitted'] as const)('rejects a changed pair after the move is %s', async point => {
  const f = await fixture('enhanced')
  const input = f.call('move', 'apply_patch')
  input.invocation.targets = ['from', 'to'].map(name => ({ member: f.member, components: [name] }))
  const adapter = f.inputs.get(input.exec)!
  Object.assign(adapter, { fileSteps: Object.freeze([2]) })
  const change = () => Object.assign(adapter, { fileSteps: Object.freeze([1, 1]) })
  const body = vi.fn(async () => ok(true))
  expect(input.guard()).toBeUndefined()
  const result = await input.execute(async () => {
    const mapped = must(f.resolve(childOf(input)))
    if (point === 'locked') change()
    else {
      const admit = f.transport.admitExecution.getMockImplementation()!
      f.transport.admitExecution.mockImplementationOnce(async (...args) => {
        const response = await admit(...args)
        change()
        return response
      })
    }
    return await f.host.enforcement.withOperation(mapped, input.budget, body)
  })
  expect(result).toMatchObject({ error: { code: stale } })
  expect(body).not.toHaveBeenCalled()
  expect(f.memory.state.calls).toHaveLength(point === 'locked' ? 1 : 2)
})
