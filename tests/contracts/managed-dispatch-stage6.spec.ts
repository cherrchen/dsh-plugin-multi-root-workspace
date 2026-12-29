/** Development-only dispatch observations. No deployment tickets or installed approval.
 *  A fake Host, guard and capability port use real execution frames with a memory Authority.
 */
import { describe, expect, it, vi } from 'vitest'
import { fail, ok, type Budget } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  mountManagedDispatch, type DispatchBinding, type DispatchExecution, type DispatchPort, type ManagedHost, type ManagedOpsGuard,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { activeOperationFrame, createEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { createBashDrain } from '../../src/production/managed-bash.ts'
import { dispatchHandlers, toolRequirements } from '../../packages/distribution/src/internal/managed-dispatch.ts'
import { asHash, asId, createTestAuthority, directScope, testInvocation } from '../support/execution-fixtures.ts'

const catalog = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
const stale = 'stale-authorization'

function fixture() {
  const args = { file_path: '/demo/file', content: 'original' }
  const invocation = testInvocation({ args: sha256Hex(canonicalJson(args)), targets: [
    { member: asId('root'), components: ['file'] },
    { member: asId('root'), components: ['other'] },
  ] })
  const controller = new AbortController()
  const exec = {
    callId: invocation.call, name: invocation.tool, signal: controller.signal, arguments: args,
    agent: { session: { id: invocation.origin.session } },
  }
  const budget: Budget = { signal: exec.signal, deadlineMonoMs: performance.now() + 30_000 }
  const facts = { 'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false }
  const needs = catalog.defaultRequirements()
  const need = needs.find((r: { operation: string }) => r.operation === 'write')
  const authority = createTestAuthority()
  const enforcement = createEnforcement({
    authority: authority.authority,
    resolveScope: () => ok(directScope({ primary: '/primary', mode: 'native' })),
  })
  const resolve = vi.fn<DispatchBinding['resolve']>(() => ok({ invocation, facts, need, budget }))
  const body = vi.fn(async () => 'done')
  const after = vi.fn(async () => {})
  let guard!: Parameters<DispatchPort['tools']['guard']>[0]
  let dispatch!: Parameters<DispatchPort['on']>[1]
  const tools = { guard(fn: typeof guard) { guard = fn; return () => {} } }
  const providers = { fs: {}, sandbox: {} }
  const live = { ...providers, tools }
  let valid: () => boolean = () => false
  let ops: ManagedOpsGuard = async (_input, _budget, enter) => { await after(); return await enter() }
  const precheck = vi.fn(() => valid() ? ok({}) : fail('invalid-composition', 'lost services'))
  const runManaged: ManagedHost['runManaged'] = function (this: ManagedHost, invocation, budget, body) {
    expect(this).toBe(host)
    return enforcement.withOperation(invocation, budget, body)
  }
  const host = {
    providers, binding: { hostRun: invocation.origin.hostRun, providers: { fs: {} } },
    bindDispatch(check: typeof valid) { valid = check; return ok(() => { valid = () => false }) },
    ownDispatch() {}, precheck, enforcement, runManaged, opsDispatchGuard: () => ops,
  } as unknown as ManagedHost
  const port: DispatchBinding = {
    hostContext: { tools, on(_event, fn) { dispatch = fn; return () => {} } },
    installation: () => ({ required: ['tools'], versions: { tools: '0.2.3-alpha.4' }, allowlist: ['0.2.3-alpha.4'] }),
    native: { fs: Object, sandbox: Object }, services: () => live,
    catalog: { schema: 1, contexts: [asId('context')], rules: [], definitions: [], evidence: [] },
    context: asId('context'), resolve,
  }
  const mount = (binding = port) => {
    const result = mountManagedDispatch(host, binding)
    if (!result.ok) throw new Error(result.error.code)
    return {
      guard: (input = exec) => guard(input),
      run: (input = exec) => dispatch(input, body),
    }
  }
  return { exec, invocation, budget, facts, need, needs, controller, host, port, live, resolve, body, after,
    mount, calls: authority.state.calls, state: authority.state, setOps: (guard: ManagedOpsGuard) => { ops = guard } }
}

describe('guard and dispatch identity', () => {
  it('uses the same guarded object once and permits a new prepare with the same call ID', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    expect(guard()).toBeUndefined()
    expect(await run()).toBe('done')
    await expect(run()).rejects.toThrow(stale)
    expect(guard()).toBe(stale)
    const fresh = { ...f.exec }
    expect(guard(fresh)).toBeUndefined()
    expect(await run(fresh)).toBe('done')
    expect(f.calls).toHaveLength(2)
    expect(f.body).toHaveBeenCalledTimes(2)
  })

  it('does not consume a copied guard, including on another Host', async () => {
    const f = fixture()
    const other = fixture()
    const { guard, run } = f.mount()
    const second = other.mount()
    expect(guard()).toBeUndefined()
    await expect(run({ ...f.exec })).rejects.toThrow(stale)
    await expect(second.run(f.exec)).rejects.toThrow(stale)
    expect(f.calls).toHaveLength(0)
    expect(other.calls).toHaveLength(0)
    expect(await run()).toBe('done')
  })

  it.each(['call', 'agent', 'session', 'arguments', 'value', 'signal', 'origin', 'policy', 'facts', 'requirement'] as const)(
    'refuses changed %s before the first admission', async field => {
      const f = fixture()
      const { guard, run } = f.mount()
      expect(guard()).toBeUndefined()
      switch (field) {
        case 'call': f.exec.callId = f.invocation.call = asId('reassigned'); break
        case 'agent': f.exec.agent = { ...f.exec.agent }; break
        case 'session': f.exec.agent.session = { ...f.exec.agent.session }; break
        case 'arguments': f.exec.arguments = { ...f.exec.arguments }; break
        case 'value': f.exec.arguments.content = 'changed'; break
        case 'signal': f.exec.signal = new AbortController().signal; break
        case 'origin': f.invocation.origin = { ...f.invocation.origin, epoch: asId('another-epoch') }; break
        case 'policy': f.invocation.policy = asHash('next-policy'); break
        case 'facts': f.facts['target.unrestricted'] = true; break
        case 'requirement': f.need.all.push('identity.origin'); break
      }
      await expect(run()).rejects.toThrow(stale)
      expect(f.calls).toHaveLength(0)
      expect(f.body).not.toHaveBeenCalled()
    },
  )

  it('rejects a resolver for the same tool but another invocation', () => {
    const f = fixture()
    const { guard } = f.mount()
    f.invocation.call = asId('another-call')
    expect(guard()).toBe('invalid-composition')
    expect(f.calls).toHaveLength(0)
  })

  it.each(['targets', 'limits', 'facts', 'requirement', 'signal', 'budget', 'deadline', 'arguments', 'agent'] as const)(
    'detects %s drift in place after admission even when both capability checks pass', async field => {
      const f = fixture()
      const { guard, run } = f.mount()
      const admitted = structuredClone(f.invocation)
      f.after.mockImplementation(async () => {
        switch (field) {
          case 'targets': f.invocation.targets = [...f.invocation.targets].reverse(); break
          case 'limits': f.invocation.limits = asHash('changed'); break
          case 'facts': f.facts['target.unrestricted'] = true; break
          case 'requirement': f.need.all.push('identity.origin'); break
          case 'signal': f.exec.signal = new AbortController().signal; break
          case 'budget': f.budget.signal = new AbortController().signal; break
          case 'deadline': f.budget.deadlineMonoMs += 30_000; break
          case 'arguments': f.exec.arguments.content = 'drift'; break
          case 'agent': f.exec.agent.session.id = asId('another-session'); break
        }
      })
      expect(guard()).toBeUndefined()
      await expect(run()).rejects.toThrow(stale)
      expect(f.calls).toEqual([admitted])
      expect(f.body).not.toHaveBeenCalled()
    },
  )

  it('protects service identity even when the adapter returns a shared service record', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    expect(guard()).toBeUndefined()
    f.live.tools = { ...f.live.tools }
    await expect(run()).rejects.toThrow('invalid-composition')
    expect(f.calls).toHaveLength(0)
  })

  it.each(['cancelled', 'timeout'] as const)('refuses %s after the OPS wait', async code => {
    const f = fixture()
    const { guard, run } = f.mount()
    const time = vi.spyOn(performance, 'now')
    try {
      f.after.mockImplementation(async () => {
        if (code === 'cancelled') f.controller.abort()
        else time.mockReturnValue(f.budget.deadlineMonoMs)
      })
      expect(guard()).toBeUndefined()
      await expect(run()).rejects.toThrow(code)
      expect(f.calls).toHaveLength(1)
      expect(f.body).not.toHaveBeenCalled()
    } finally { time.mockRestore() }
  })

  it('consumes the callback at most once during re-entry from the OPS guard', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    f.setOps(async (_request, _budget, enter) => {
      const first = await enter()
      expect(await enter()).toMatchObject({ ok: false, error: { code: stale } })
      return first
    })
    expect(guard()).toBeUndefined()
    expect(await run()).toBe('done')
    expect(f.body).toHaveBeenCalledTimes(1)
    expect(f.calls).toHaveLength(1)
  })

  it('requires an active operation when a guard retains its continuation', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    let late!: Parameters<ManagedOpsGuard>[2]
    f.setOps(async (_request, _budget, enter) => { late = enter; return fail('admission-denied', 'blocked') })
    expect(guard()).toBeUndefined()
    await expect(run()).rejects.toThrow('admission-denied')
    await expect(late()).resolves.toMatchObject({ ok: false, error: { code: stale } })
    expect(f.body).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(1)
  })

  it('does not replay a failed admission even if a later admission could succeed', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    f.state.revoked = true
    expect(guard()).toBeUndefined()
    await expect(run()).rejects.toThrow('admission-denied')
    f.state.revoked = false
    await expect(run()).rejects.toThrow(stale)
    expect(f.calls).toHaveLength(1)
    expect(f.body).not.toHaveBeenCalled()
  })

  it('does not retroactively deny the matched admission after revocation', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    f.after.mockImplementation(async () => { f.state.revoked = true })
    expect(guard()).toBeUndefined()
    expect(await run()).toBe('done')
    expect(f.calls).toHaveLength(1)
    expect(f.body).toHaveBeenCalledTimes(1)
    const next = { ...f.exec }
    expect(guard(next)).toBeUndefined()
    await expect(run(next)).rejects.toThrow('admission-denied')
    expect(f.calls).toHaveLength(2)
    expect(f.body).toHaveBeenCalledTimes(1)
  })
})

describe('method ownership', () => {
  it('keeps prototype methods and original receivers on the ordinary compatibility port', async () => {
    const f = fixture()
    const { services, installation, resolve } = f.port
    const owner = Object.create({
      services() { expect(this).toBe(owner); return services() },
      installation() { expect(this).toBe(owner); return installation() },
      resolve(exec: typeof f.exec) { expect(this).toBe(owner); return resolve(exec) },
    }) as DispatchBinding
    Object.assign(owner, { hostContext: f.port.hostContext, native: f.port.native, catalog: f.port.catalog, context: f.port.context })
    f.budget.signal = new AbortController().signal
    const mounted = f.mount(owner)
    expect(mounted.guard()).toBeUndefined()
    expect(await mounted.run()).toBe('done')
  })

  it('rejects adapter method replacement after mounting', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    expect(guard()).toBeUndefined()
    f.port.resolve = exec => f.resolve(exec)
    await expect(run()).rejects.toThrow('invalid-composition')
    expect(f.calls).toHaveLength(0)
  })
})

// Inject a simulated internal consumer directly. It cannot attach requirements
// to a Host, authorize a launch, or make the public runManaged accept a call.
function adapter(mode: 'native' | 'enhanced' = 'native') {
  const f = fixture()
  f.host.bindDispatch(() => true)
  if (mode === 'enhanced') Object.assign(f.host, { enhanced: {} })
  const exec = { ...f.exec, rootCallId: f.exec.callId, token: Symbol('execution') }
  const targets = f.invocation.targets
  f.invocation.targets = []
  const prepare = vi.fn(async () => {
    f.invocation.targets = targets
    f.budget.deadlineMonoMs += 10
  })
  const around = vi.fn(async (_exec: DispatchExecution, body: () => Promise<unknown>) => await body())
  const resolve = vi.fn<DispatchBinding['resolve']>(() =>
    ok({ invocation: f.invocation, budget: f.budget, facts: f.facts }))
  const preserveRead = vi.fn(() => true)
  const port = { ...f.port, resolve, prepare, around, preserveRead }
  delete port.catalog
  delete port.context
  const handlers = dispatchHandlers(f.host, port, {
    requirements: f.needs, release: '0.2.3-alpha.4', run: f.host.enforcement.withOperation,
    checkNeed: need => f.needs.includes(need),
  })
  return {
    ...f, exec, prepare, around, resolve, preserveRead, targets,
    guard: () => handlers.guard(exec),
    run: () => handlers.execute(exec, f.body),
  }
}

describe.each(['native', 'enhanced'] as const)('private %s adapter with simulated evidence', mode => {
  it.each(['launch', 'lost-service', 'missing-definition', 'changed-after-ops'])(
    'orders one foreground Bash admission and rechecks the bound source for %s', async variant => {
      const f = fixture()
      f.host.bindDispatch(() => true)
      if (mode === 'enhanced') Object.assign(f.host, { enhanced: {} })
      const definition = { name: 'bash', execute: f.body }
      const args = { command: 'true', description: 'Check launch' }
      const exec = { ...f.exec, name: 'bash', arguments: args, rootCallId: f.exec.callId, token: Symbol('execution'),
        ...(variant !== 'missing-definition' && { definition }) }
      const invocation = { ...f.invocation, tool: 'bash', kind: 'process', targets: [], args: sha256Hex(canonicalJson(args)) }
      let connected = true
      const port: DispatchBinding = {
        ...f.port,
        prepare: async () => {},
        boundBash: source => connected && source === exec,
        resolve: () => ok({ invocation, facts: { ...f.facts, 'run.covered': false }, budget: f.budget }),
        around: async (_exec, body, current) => {
          expect(f.calls).toHaveLength(1)
          expect(current()).toBe(true)
          const result = await body()
          expect(current()).toBe(true)
          return result
        },
      }
      const handlers = dispatchHandlers(f.host, port, {
        requirements: f.needs, release: '0.2.3-alpha.4', run: f.host.enforcement.withOperation,
        checkNeed: need => f.needs.includes(need),
      })
      if (variant === 'missing-definition') {
        expect(handlers.guard(exec)).toBe('capability-condition-unavailable')
        await expect(handlers.execute(exec, f.body)).rejects.toThrow('capability-condition-unavailable')
        expect(f.calls).toHaveLength(0)
        return
      }
      expect(handlers.guard(exec)).toBeUndefined()
      if (variant === 'lost-service') connected = false
      if (variant === 'changed-after-ops') f.after.mockImplementationOnce(async () => { connected = false })
      if (variant === 'launch') {
        await expect(handlers.execute(exec, f.body)).resolves.toBe('done')
        expect(f.body).toHaveBeenCalledOnce()
      } else {
        await expect(handlers.execute(exec, f.body)).rejects.toThrow('capability-condition-unavailable')
        expect(f.body).not.toHaveBeenCalled()
      }
      expect(f.calls).toHaveLength(variant === 'lost-service' ? 0 : 1)
      await expect(handlers.execute(exec, f.body)).rejects.toThrow(stale)
    },
  )

  it('allows ordered targets and an independent budget to be bound during preparation only', async () => {
    const f = adapter(mode)
    expect(f.guard()).toBeUndefined()
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(0)
    expect(await f.run()).toBe('done')
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]?.targets).toEqual(f.targets)
    expect(f.calls[0]?.targets).not.toBe(f.targets)
    expect(Object.isFrozen(f.calls[0]?.targets[0]?.components)).toBe(true)
    expect(f.around).toHaveBeenCalledOnce()
    expect(f.body).toHaveBeenCalledOnce()
  })

  it('permits a primary-only operation without adding targets', async () => {
    const f = adapter(mode)
    f.prepare.mockResolvedValue(undefined)
    expect(f.guard()).toBeUndefined()
    expect(await f.run()).toBe('done')
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]?.targets).toEqual([])
  })

  it.each(['rc5', 'alpha4', 'parentCallId', 'foreignRoot', 'missingRoot', 'missingToken'] as const)(
    'rejects unbound or nested %s even if the root call string is reused', async variant => {
      const f = adapter(mode)
      if (variant === 'rc5') Object.assign(f.exec, { parent: Symbol('parent') })
      if (variant === 'alpha4') Object.assign(f.exec, { parent: { token: Symbol('parent'), environment: undefined } })
      if (variant === 'parentCallId') Object.assign(f.exec, { parentCallId: f.exec.callId })
      if (variant === 'foreignRoot') f.exec.rootCallId = asId('different')
      if (variant === 'missingRoot') Reflect.deleteProperty(f.exec, 'rootCallId')
      if (variant === 'missingToken') Reflect.deleteProperty(f.exec, 'token')
      expect(f.guard()).toBe('invalid-composition')
      await expect(f.run()).rejects.toThrow('invalid-composition')
      expect(f.calls).toHaveLength(0)
      expect(f.prepare).not.toHaveBeenCalled()
      expect(f.body).not.toHaveBeenCalled()
    },
  )

  it.each(['token', 'toolSet', 'toolStep', 'definition', 'schema', 'session', 'arguments', 'signal'] as const)(
    'rejects a changed %s during asynchronous preparation', async field => {
      const f = adapter(mode)
      f.prepare.mockImplementation(async () => {
        await Promise.resolve()
        if (field === 'session') f.exec.agent.session = { ...f.exec.agent.session }
        else if (field === 'arguments') f.exec.arguments = { ...f.exec.arguments }
        else if (field === 'signal') f.exec.signal = new AbortController().signal
        else Object.assign(f.exec, { [field]: field === 'token' ? Symbol('other') : {} })
      })
      expect(f.guard()).toBeUndefined()
      await expect(f.run()).rejects.toThrow(stale)
      expect(f.calls).toHaveLength(0)
      expect(f.around).not.toHaveBeenCalled()
      expect(f.body).not.toHaveBeenCalled()
    },
  )

  it('rejects a substituted Need and missing or unrelated facts before approval', () => {
    const forged = adapter(mode)
    forged.resolve.mockImplementation(() => ok({
      invocation: forged.invocation, facts: forged.facts, budget: forged.budget, need: forged.need,
    }))
    expect(forged.guard()).toBe('invalid-composition')
    for (const facts of [{}, { ...forged.facts, 'dispatch.known': false }, { ...forged.facts, 'run.covered': true }]) {
      const f = adapter(mode)
      f.resolve.mockReturnValue(ok({ invocation: f.invocation, budget: f.budget, facts }))
      expect(f.guard()).toBe('invalid-composition')
      expect(f.calls).toHaveLength(0)
    }
  })

  it('rejects an absent capability row even when the resolver accepts the payload', () => {
    const f = adapter(mode)
    f.needs.length = 0
    expect(f.guard()).toBe('capability-condition-unavailable')
    expect(f.calls).toHaveLength(0)
  })

  it('preserves a factual failure and refuses replay after prepare rejects', async () => {
    const f = adapter(mode)
    f.prepare.mockRejectedValue(new Error('admission-denied'))
    expect(f.guard()).toBeUndefined()
    await expect(f.run()).rejects.toThrow('admission-denied')
    await expect(f.run()).rejects.toThrow(stale)
    expect(f.prepare).toHaveBeenCalledOnce()
    expect(f.calls).toHaveLength(0)
    expect(f.around).not.toHaveBeenCalled()
  })

  it('refuses cancellation during preparation before requesting admission', async () => {
    const f = adapter(mode)
    f.prepare.mockImplementation(async () => f.controller.abort())
    expect(f.guard()).toBeUndefined()
    await expect(f.run()).rejects.toThrow('cancelled')
    expect(f.calls).toHaveLength(0)
    expect(f.body).not.toHaveBeenCalled()
  })

  it('rejects recursive dispatch while the first prepare awaits', async () => {
    const f = adapter(mode)
    f.prepare.mockImplementation(async () => {
      await expect(f.run()).rejects.toThrow(stale)
    })
    expect(f.guard()).toBeUndefined()
    expect(await f.run()).toBe('done')
    expect(f.prepare).toHaveBeenCalledOnce()
    expect(f.calls).toHaveLength(1)
  })

  it('rejects retargeting by an around callback after admission', async () => {
    const f = adapter(mode)
    f.around.mockImplementation(async (_exec, next) => {
      await Promise.resolve()
      f.invocation.targets = [...f.invocation.targets].reverse()
      return await next()
    })
    expect(f.guard()).toBeUndefined()
    await expect(f.run()).rejects.toThrow(stale)
    expect(f.calls[0]?.targets).toEqual(f.targets)
    expect(f.body).not.toHaveBeenCalled()
    await expect(f.run()).rejects.toThrow(stale)
  })

  it('cannot invoke the tool twice through the around callback', async () => {
    const f = adapter(mode)
    f.around.mockImplementation(async (_exec, next) => {
      const result = await next()
      await expect(next()).rejects.toThrow(stale)
      return result
    })
    expect(f.guard()).toBeUndefined()
    expect(await f.run()).toBe('done')
    expect(f.body).toHaveBeenCalledOnce()
    expect(f.calls).toHaveLength(1)
  })

  it('limits the pass-through to the five original Native reads with no active file frame', async () => {
    const f = adapter(mode)
    for (const name of ['read', 'read_image', 'list', 'glob', 'grep']) {
      const read = adapter(mode)
      read.exec.name = name
      read.resolve.mockReturnValue(fail('native-contract-unsupported', 'not a write'))
      if (mode === 'native') {
        expect(read.guard()).toBeUndefined()
        expect(await read.run()).toBe('done')
        expect(read.resolve).not.toHaveBeenCalled()
        expect(read.prepare).not.toHaveBeenCalled()
      } else {
        expect(read.guard()).toBe('native-contract-unsupported')
        expect(read.body).not.toHaveBeenCalled()
      }
      expect(read.calls).toHaveLength(0)
    }
    f.exec.name = 'read'
    f.preserveRead.mockReturnValue(false)
    f.resolve.mockReturnValue(fail('native-contract-unsupported', 'active file frame'))
    expect(f.guard()).toBe('native-contract-unsupported')
    const remote = adapter(mode)
    Object.assign(remote.exec, { name: 'read', environment: {} })
    expect(remote.guard()).toBe('native-contract-unsupported')
    expect(remote.resolve).not.toHaveBeenCalled()
  })

  it.each(['terminal_send', 'terminal_open', 'run_code', 'ptc.resubmit', 'bash', 'pwsh', 'files', 'delete'])(
    'does not turn %s or self-reported coverage into a file adapter admission', async tool => {
      const f = adapter(mode)
      f.exec.name = f.invocation.tool = tool
      Object.assign(f.exec, { 'run.covered': true, owner: {}, process: 'ptc-resubmit' })
      expect(f.guard()).toBe('capability-condition-unavailable')
      await expect(f.run()).rejects.toThrow('capability-condition-unavailable')
      expect(f.calls).toHaveLength(0)
      expect(f.around).not.toHaveBeenCalled()
      expect(f.body).not.toHaveBeenCalled()

      if (!['bash', 'pwsh', 'terminal_open', 'terminal_send', 'run_code'].includes(tool)) return
      expect(f.prepare).not.toHaveBeenCalled()
      for (const supplied of [false, true]) {
        const process = adapter(mode)
        process.exec.name = process.invocation.tool = tool
        if (supplied) {
          const schema = { name: tool }
          const definition = { name: tool, schema, execute: process.body }
          Object.assign(process.exec, { definition, toolSet: { get: () => definition }, schema })
        }
        await expect(process.run()).rejects.toThrow(stale)
        expect(process.guard()).toBe('capability-condition-unavailable')
        await expect(process.run()).rejects.toThrow('capability-condition-unavailable')
        await expect(process.run()).rejects.toThrow(stale)
        expect(process.prepare).not.toHaveBeenCalled()
        expect(process.around).not.toHaveBeenCalled()
        expect(process.body).not.toHaveBeenCalled()
        expect(process.calls).toHaveLength(0)
      }
    },
  )
})

describe('operation and policy continuity', () => {
  it('retains the guard denial on direct waterfall access without a second resolution', async () => {
    const f = fixture()
    f.resolve.mockReturnValue(fail('native-contract-unsupported', 'wrong adapter'))
    const { guard, run } = f.mount()
    expect(guard()).toBe('native-contract-unsupported')
    await expect(run()).rejects.toThrow('native-contract-unsupported')
    expect(f.resolve).toHaveBeenCalledOnce()
    expect(f.body).not.toHaveBeenCalled()
  })

  it('rejects a changed OPS guard while the Authority is responding', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    f.state.admitOverride = async (invocation, budget) => {
      f.setOps(async (_request, _budget, enter) => await enter())
      return await createTestAuthority().authority.admit(invocation, budget)
    }
    expect(guard()).toBeUndefined()
    await expect(run()).rejects.toThrow(stale)
    expect(f.body).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(1)
  })

  it('rejects a changed admission snapshot after the OPS callback awaits', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    f.after.mockImplementation(async () => {
      const frame = activeOperationFrame()!
      frame.admission.snapshot = asHash('changed snapshot')
    })
    expect(guard()).toBeUndefined()
    await expect(run()).rejects.toThrow(stale)
    expect(f.body).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(1)
  })

  it('does not carry an active frame or permit replay after a thrown callback', async () => {
    const f = adapter()
    f.around.mockRejectedValue(Object.assign(new Error('source lost'), { code: 'authority-unavailable' }))
    expect(f.guard()).toBeUndefined()
    await expect(f.run()).rejects.toThrow('authority-unavailable')
    await expect(f.run()).rejects.toThrow(stale)
    expect(f.body).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(1)
    expect(activeOperationFrame()).toBeUndefined()
  })

  it('does not turn a second guard refusal into a usable waterfall', async () => {
    const f = fixture()
    const { guard, run } = f.mount()
    expect(guard()).toBeUndefined()
    expect(guard()).toBe(stale)
    await expect(run()).rejects.toThrow(stale)
    expect(f.calls).toHaveLength(0)
  })
})

// Static consumer policy only. Real Bash dispatch is exercised in managed-boot.
describe('retained worker and terminal capability policy', () => {
  it('keeps the run_code identity and selects both approved rows on every covered resubmission', () => {
    const f = fixture()
    const invocation = testInvocation({ tool: 'run_code', kind: 'ptc' })
    for (const covered of [true, false, true]) {
      const selected = toolRequirements(f.needs, invocation, { ...f.facts, 'run.covered': covered }, 'ptc-resubmit')
      if (covered) {
        expect(selected).toMatchObject({ ok: true, value: [{ operation: 'run_code' }, { operation: 'ptc.resubmit' }] })
      } else {
        expect(selected).toMatchObject({ ok: false, error: { code: 'capability-missing', missing: ['ptc.snapshot'] } })
      }
      expect(invocation.tool).toBe('run_code')
    }
  })

  it('does not infer coverage or either missing requirement from the other', () => {
    const f = fixture()
    const invocation = testInvocation({ tool: 'run_code', kind: 'ptc' })
    const unavailable = { ok: false, error: { code: 'capability-condition-unavailable' } }
    expect(toolRequirements(f.needs, invocation, f.facts, 'ptc-resubmit')).toMatchObject(unavailable)
    for (const operation of ['run_code', 'ptc.resubmit']) {
      const other = f.needs.filter((row: { operation: string }) => row.operation !== operation)
      expect(toolRequirements(other, invocation, { ...f.facts, 'run.covered': true }, 'ptc-resubmit')).toMatchObject(unavailable)
    }
  })

  it('keeps PTY input outside the new root admission route even with an owner row', () => {
    const f = fixture()
    const invocation = testInvocation({ tool: 'terminal_send', kind: 'pty' })
    expect(toolRequirements(f.needs, invocation, f.facts, 'pty-input')).toMatchObject({
      ok: false, error: { code: 'capability-condition-unavailable' },
    })
  })
})

describe('foreground Bash retirement', () => {
  const input = { calls: [{ id: 'call', name: 'bash' }] }
  const delivered = { results: [{ callId: 'call', result: { isError: false } }] }

  it('stops new work before cancellation and waits for DSH result delivery', async () => {
    const drain = createBashDrain()
    const release = Promise.withResolvers<typeof delivered>()
    const start = vi.fn(() => release.promise)
    let denied = false
    drain.signal.addEventListener('abort', () => {
      try { drain.batch(input, start) } catch { denied = true }
    })
    expect(drain.batch(input, start)).toBe(release.promise)
    const settled = vi.fn()
    const closed = drain.stop()
    expect(drain.stop()).toBe(closed)
    void closed.then(settled)
    await Promise.resolve()
    expect(denied).toBe(true)
    expect(start).toHaveBeenCalledOnce()
    expect(settled).not.toHaveBeenCalled()
    release.resolve(delivered)
    await closed
    expect(settled).toHaveBeenCalledOnce()
  })

  it('joins the original process range even after receiving the cancellation result', async () => {
    const drain = createBashDrain()
    const exited = Promise.withResolvers<boolean>()
    const range = { terminate: vi.fn(), done: Promise.resolve(), waitForExit: vi.fn(() => exited.promise) }
    expect(drain.spawn(() => range)).toBe(range)
    await drain.batch(input, async () => ({ results: [{ callId: 'call', result: { isError: true } }] }))
    const settled = vi.fn()
    const closed = drain.stop().then(settled)
    await Promise.resolve()
    expect(range.terminate).toHaveBeenCalledOnce()
    expect(range.waitForExit).toHaveBeenCalledOnce()
    expect(settled).not.toHaveBeenCalled()
    exited.resolve(true)
    await closed
    expect(settled).toHaveBeenCalledOnce()
  })

  it.each(['wrong-call', 'missing-result', 'lost-delivery', 'unknown-exit', 'failed-termination'])(
    'retains an incomplete retirement when the provider reports %s', async fault => {
      const drain = createBashDrain()
      if (fault === 'unknown-exit' || fault === 'failed-termination') {
        drain.spawn(() => ({
          done: Promise.resolve(), waitForExit: async () => fault !== 'unknown-exit',
          terminate() { if (fault === 'failed-termination') throw new Error('unknown') },
        }))
      } else {
        const result = drain.batch(input, async () => {
          if (fault === 'lost-delivery') throw new Error('unknown')
          return { results: fault === 'missing-result' ? [] : [{ callId: 'other', result: { isError: false } }] }
        })
        await Promise.allSettled([result])
      }
      const closed = drain.stop()
      await expect(closed).rejects.toThrow('retirement-incomplete')
      expect(drain.stop()).toBe(closed)
    },
  )
})
