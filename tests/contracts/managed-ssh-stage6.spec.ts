/** Private SSH boundary, development only. The provider, lifecycle, Session,
 * installer observations and Authority transport are fixtures. No deployment
 * credentials or remote I/O. The Host facade itself is the production code. */
import { mkdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { remoteMetadata } from '../../packages/distribution/src/internal/managed-remote-metadata.ts'
import { randomUUID } from 'node:crypto'
import { fixture } from '../support/managed-ssh-fixture.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fail, ok, type Budget, type Invocation, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import * as bootstrap from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import * as installed from '../../src/production/installed-authority.ts'
import * as root from '../../src/production/root-gate.ts'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { isValidUuid } from '@dsh-plugin-multi-root-workspace/domain'
import { dispatchHandlers } from '../../packages/distribution/src/internal/managed-dispatch.ts'
import * as sshHost from '../../packages/distribution/src/internal/managed-ssh.ts'
import { fileBoundary } from '../../packages/distribution/src/internal/managed-call-ids.ts'
import { activeOperationFrame, createEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { asHash, asId, testBudget, testInvocation } from '../support/execution-fixtures.ts'
import { asU64 } from '../support/application-memory.ts'

const catalog = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
const unavailable = { ok: false, error: { code: 'authority-unavailable' } }
afterEach(() => { vi.restoreAllMocks() })
function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

type Mode = 'native' | 'enhanced'
const intents = [
  ['remote_list', 'list'], ['remote_search', 'search'], ['remote_preview', 'preview'], ['remote_download', 'read'],
  ['remote_bash', 'execute'], ['remote_copy', 'transfer'], ['remote_copy', 'read'],
] as const

// Substitute the installation only. The real capability selection and Host
// allocator run against this simulated registration, never a production ticket.
async function simulatedInstallation(mode: Mode, flags?: Parameters<typeof fixture>[1]) {
  const f = await fixture(mode, flags)
  const precheck = vi.fn((_options?: bootstrap.ManagedHostCallOptions) => ok({}))
  const installed = vi.spyOn(sshHost, 'supervisedSshSource').mockImplementation((ticket, host) => {
    if (ticket as object !== f.reference || host !== f.host) return fail('authority-unavailable', 'unexpected host')
    return ok({ requirements: catalog.defaultRequirements(), precheck: precheck as unknown as bootstrap.ManagedHost['precheck'] })
  })
  const required = vi.spyOn(bootstrap, 'requireSupervisedSsh')
  return { ...f, required, run: must(f.attach()), precheck, installed }
}

async function simulated(mode: Mode, flags?: Parameters<typeof fixture>[1]) {
  const platform = vi.spyOn(sshHost, 'sshHostPlatform').mockReturnValue('linux')
  return { ...await simulatedInstallation(mode, flags), platform }
}

it('checks the actual runner platform for simulated installed Files preview without a selected backend', async () => {
  const f = await simulatedInstallation('enhanced')
  expect(vi.isMockFunction(sshHost.sshHostPlatform)).toBe(false)
  expect(sshHost.sshHostPlatform()).toBe(process.platform)
  const result = await f.run(f.request())
  expect(f.required.mock.calls[1]![2]).toMatchObject({ tool: 'remote_preview', kind: 'preview' })
  if (process.platform === 'win32') {
    expect(result).toMatchObject({ error: { code: 'capability-condition-unavailable' } })
    expect(f.lifecycle.hold).not.toHaveBeenCalled()
    expect(f.transport.bindOrigin).not.toHaveBeenCalled()
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  } else {
    expect(result).toEqual(ok('completed'))
    expect(f.lifecycle.hold).toHaveBeenCalledOnce()
    expect(f.transport.admitSsh).toHaveBeenCalledOnce()
    expect(f.adapter.execute).toHaveBeenCalledOnce()
  }
  expect(f.transport.admit).not.toHaveBeenCalled()
  expect(f.transport.admitExecution).not.toHaveBeenCalled()
})

// Exercise the installed guard, file resolver, execution frame and SSH hook
// on the very same Host. Only the transport and deployment are fixtures.
async function combined(mode: Mode) {
  const f = await simulated(mode)
  const enforcement = createEnforcement({ authority: f.control, resolveScope: f.control.resolveScope })
  const files = fileBoundary(enforcement, () => f.host, () => f.host.precheck())
  const resolve = vi.fn(files.resolve((input: Invocation) => ok(input)))
  const effect = vi.fn(async () => ok(true))
  Object.assign(f.host, { enforcement: files.enforcement, precheck: () => ok({}), opsDispatchGuard: () => undefined,
    ...(mode === 'enhanced' ? { enhanced: {} } : {}) })
  f.transport.admitExecution.mockImplementation(async (invocation, budget) => {
    const origin = structuredClone(f.transport.bindOrigin.mock.calls.at(-1)![0])
    const result = await f.memory.authority.admit(invocation, budget)
    if (!result.ok) return result
    return ok({ kind: 'execution', origin, mode, binding: asHash('binding'), capabilities: asHash('verified'),
      invocation: structuredClone(invocation), admission: result.value, rows: [] })
  })
  const inputs = new WeakMap<bootstrap.DispatchExecution, { invocation: Invocation; budget: Budget }>()
  const tools = { guard: () => () => {} }
  const handlers = dispatchHandlers(f.host, {
    hostContext: { tools, on: () => () => {} },
    installation: () => ({ required: ['tools'], versions: { tools: '0.2.3-alpha.4' }, allowlist: ['0.2.3-alpha.4'] }),
    services: () => ({ ...f.host.providers, tools }),
    native: { fs: Object, sandbox: Object },
    prepare: async () => {}, around: async (_exec, next) => await next(),
    resolve(exec) {
      const input = inputs.get(exec)
      return input ? ok({ ...input, facts: { 'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false } })
        : fail('invalid-ref', 'unrecognized operation')
    },
  }, { requirements: catalog.defaultRequirements(), release: '0.2.3-alpha.4',
    run: (invocation, budget, body) => enforcement.withOperation(invocation, budget, body) })
  const local = async (name: string, mutation?: string) => {
    const args = { file_path: 'local', content: 'fixture' }
    const origin = must(root.rootOriginOf(f.ctx, f.session.id))
    const invocation = testInvocation({ origin, call: asId(name), args: sha256Hex(canonicalJson(args)) })
    const budget = testBudget(30_000)
    const exec = { name: invocation.tool, callId: name, rootCallId: name, token: Symbol(),
      signal: budget.signal, arguments: args, agent: { session: f.session } }
    inputs.set(exec, { invocation, budget })
    const refused = handlers.guard(exec)
    if (refused) throw new Error(refused)
    await handlers.execute(exec, async () => {
      const parent = activeOperationFrame()!
      expect(parent.admission.call).toBe(parent.invocation.call)
      if (mutation) {
        const raw = { ...invocation, parent: invocation.call, call: asId(mutation) }
        const child = must(resolve(raw))
        expect(child.parent).toBe(parent.invocation.call)
        expect(raw.parent).toBe(name)
        const result = await files.enforcement.withOperation(child, budget, effect)
        expect(result).toEqual(ok(true))
      }
    })
    expect(exec.callId).toBe(name)
    expect(invocation.call).toBe(name)
    return f.memory.state.calls.at(-1)!.call
  }
  const remote = async (name: string) => {
    const source = f.request()
    source.invocation.call = asId(name)
    expect(must(await f.run(source))).toBe('completed')
    expect(source.invocation.call).toBe(name)
    return f.memory.state.calls.at(-1)!.call
  }
  return { ...f, local, remote, resolve, effect }
}

describe.each(['native', 'enhanced'] as const)('%s private SSH Host entry with simulated transport', mode => {
  it.each(['local', 'remote'] as const)('reserves the same literal across installed routes starting with %s', async first => {
    const f = await combined(mode)
    const other = first === 'local' ? 'remote' : 'local'
    const name = 'ABCDEFAB-1234-4ABC-8DEF-123456789ABC'
    const ids = [await f[first](name), await f[other](name.toLowerCase()), await f[other](name), await f[first](name)]
    expect(ids[0]).toBe(name)
    expect(ids.every(isValidUuid)).toBe(true)
    expect(new Set(ids.map(s => s.toLowerCase())).size).toBe(4)
    expect(f.transport.admitExecution).toHaveBeenCalledTimes(2)
    expect(f.transport.admitSsh).toHaveBeenCalledTimes(2)
  })

  it.each(['local', 'remote'] as const)('rejects a generated %s alias at the other installed route', async first => {
    const f = await combined(mode)
    const alias = await f[first]('未映射')
    expect(isValidUuid(alias)).toBe(true)
    await expect(f[first === 'local' ? 'remote' : 'local'](alias.toUpperCase())).rejects.toThrow('stale-authorization')
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('keeps a file mutation ID reserved for its own installed Host only', async () => {
    const f = await combined(mode)
    const id = randomUUID()
    expect(await f.local('parent', id)).toBe(id)
    expect(f.resolve).toHaveBeenCalledOnce()
    expect(f.effect).toHaveBeenCalledOnce()
    const [outer, inner] = f.memory.state.calls
    expect(inner!.parent).toBe(outer!.call)
    await expect(f.remote(id.toUpperCase())).rejects.toThrow('stale-authorization')
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    const other = await combined(mode)
    expect(await other.remote(id)).toBe(id)
  })

  it('does not admit a file mutation that names a generated SSH alias', async () => {
    const f = await combined(mode)
    const alias = await f.remote('原始')
    // The resolver refuses the alias. The fixture's must() throws an
    // ordinary Error, which the parent execution maps to operation-failed.
    await expect(f.local('parent', alias.toUpperCase())).rejects.toMatchObject({
      code: 'operation-failed', message: 'operation-failed',
    })
    expect(f.resolve.mock.results).toMatchObject([
      { type: 'return', value: { ok: false, error: { code: 'stale-authorization' } } },
    ])
    expect(f.resolve.mock.calls[0]![0]).toMatchObject({ call: alias.toUpperCase(), parent: 'parent' })
    expect(f.effect).not.toHaveBeenCalled()
    expect(f.transport.admit).not.toHaveBeenCalled()
    expect(f.transport.admitSsh).toHaveBeenCalledOnce()
    expect(f.transport.admitExecution).toHaveBeenCalledOnce()
    expect(f.memory.state.calls).toHaveLength(2)
    expect(f.memory.state.calls[1]!.parent).toBeUndefined()
  })

  it('keeps the first literal independent on two different installed Hosts', async () => {
    const id = randomUUID()
    const first = await combined(mode)
    expect(await first.remote(id)).toBe(id)
    const second = await combined(mode)
    expect(await second.local(id)).toBe(id)
  })

  it.each(intents)('refuses Windows %s/%s before ordering without a selected backend', async (tool, kind) => {
    const f = await simulated(mode)
    f.platform.mockReturnValue('win32')
    const source = f.request()
    Object.assign(source.invocation, { tool, kind })
    expect(await f.run(source)).toMatchObject({ error: { code: 'capability-condition-unavailable' } })
    expect(f.platform).toHaveBeenCalledOnce()
    expect(f.required).toHaveBeenCalledTimes(2)
    expect(f.required.mock.calls[1]![2]).toMatchObject({ tool, kind })
    expect(f.precheck).toHaveBeenCalledOnce() // only the attachment
    expect(f.lifecycle.hold).not.toHaveBeenCalled()
    expect(f.transport.bindOrigin).not.toHaveBeenCalled()
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    expect(f.transport.admit).not.toHaveBeenCalled()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it('refuses a lost original dispatch before reserving a call or entering the adapter', async () => {
    const f = await simulated(mode)
    const input = f.request()
    f.installed.mockReturnValueOnce(fail('authority-unavailable', 'retired'))
    expect(await f.run(input)).toMatchObject(unavailable)
    expect(f.lifecycle.hold).not.toHaveBeenCalled()
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.adapter.execute).not.toHaveBeenCalled()
    const next = f.request()
    next.invocation.call = input.invocation.call
    expect(await f.run(next)).toEqual(ok('completed'))
    expect(f.memory.state.calls[0]!.call).toBe(input.invocation.call)
  })

  it('refuses private forwarding explicitly even if the underlying method is enumerable', async () => {
    const f = await fixture(mode)
    const { invocation, budget } = f.request()
    expect(await f.control.admitSsh?.(invocation, budget)).toMatchObject(unavailable)
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.lifecycle.hold).not.toHaveBeenCalled()
  })

  it('refuses an uninstalled private entry without invoking the compatibility Registry', async () => {
    const f = await fixture(mode)
    const { invocation, budget } = f.request()
    vi.mocked(installed.installedAuthority).mockReturnValue(undefined)
    const ordinary = root.createRootAuthorityFacade(f.ctx)
    expect(await ordinary.admitSsh?.(invocation, budget)).toMatchObject(unavailable)
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.transport.admit).not.toHaveBeenCalled()
  })

  it('does not promote a public SSH admission into a private result or a local scope', async () => {
    const f = await fixture(mode)
    const { invocation, budget } = f.request()
    const admission = must(await f.control.admit(invocation, budget))
    expect(f.control.resolveScope({ invocation, admission })).toMatchObject({ error: { code: 'stale-authorization' } })
    expect(f.transport.admit).toHaveBeenCalledOnce()
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
  })

  it('does not accept a claimed installation or a caller-supplied live check', async () => {
    const { invocation } = (await fixture(mode)).request()
    const caller = { canOffer: () => true, precheck: () => ok({}) }
    const check: unknown = Reflect.get(bootstrap, 'requireSupervisedSsh')
    expect(typeof check === 'function' && check({}, caller, invocation)).toMatchObject(unavailable)
  })

  it('keeps simulated installation state inert without the real installed prerequisite', async () => {
    const f = await fixture(mode)
    expect(f.attach()).toMatchObject(unavailable)
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it.each(['old', 'missing'] as const)('refuses an %s installation without public fallback', async condition => {
    const f = await fixture(mode, { [condition]: true })
    expect(f.attach()).toMatchObject(unavailable)
    expect(f.transport.admit).not.toHaveBeenCalled()
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it('does not attach via a copied reference, copied facade or a second binding', async () => {
    const f = await fixture(mode)
    vi.spyOn(bootstrap, 'requireSupervisedSsh').mockImplementation((_ticket, host) => host === f.host ? ok(true) : fail('authority-unavailable', 'foreign Host'))
    expect(root.bindInstalledSsh({ ...f.reference }, f.host, f.adapter)).toMatchObject(unavailable)
    const copy = { ...f.host, authority: { ...f.control } }
    expect(root.bindInstalledSsh(f.reference, copy, f.adapter)).toMatchObject(unavailable)
    expect(root.bindInstalledSsh(f.reference, { ...f.host }, f.adapter)).toMatchObject(unavailable)
    expect(f.attach().ok).toBe(true)
    expect(f.attach()).toMatchObject(unavailable)
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
  })

  it.each(intents)('enters %s/%s once with no local operation or returned authority data', async (tool, kind) => {
    const f = await simulated(mode)
    const source = f.request()
    Object.assign(source.invocation, { call: asId('call-0'), tool, kind })
    const raw = structuredClone(source.invocation)
    f.adapter.execute.mockImplementation(async input => {
      expect(input).toBe(source)
      expect(activeOperationFrame()).toBeUndefined()
      return ok('completed')
    })
    expect(await f.run(source)).toEqual(ok('completed'))
    expect(source.invocation).toEqual(raw)
    expect(f.lifecycle.hold).toHaveBeenCalledOnce()
    expect(f.registration).toHaveBeenCalledOnce()
    expect(f.required).toHaveBeenCalled()
    const [wire] = f.transport.admitSsh.mock.calls[0]!
    const [bound] = f.transport.bindOrigin.mock.calls[0]!
    expect(wire.origin.session).not.toBe(raw.origin.session)
    expect(wire.origin.session).toBe(bound.session)
    expect(wire.call).not.toBe(raw.call)
    expect(wire).toEqual({ ...raw, call: wire.call, origin: { ...raw.origin, session: bound.session } })
    expect(f.platform).toHaveBeenCalled()
    expect(f.precheck.mock.calls.slice(1).every(([options]) =>
      options?.need?.operation === tool && options.correlation === wire.call)).toBe(true)
    expect(f.precheck.mock.calls.length).toBeGreaterThan(1)
    expect(f.required.mock.calls[0]![2]).toBe('attach')
    expect(f.required.mock.calls.length).toBeGreaterThan(2)
    expect(f.required.mock.calls.slice(1).every(([, host, request]) =>
      host === f.host && request !== 'attach' && request.call === wire.call)).toBe(true)
    expect(await f.run(source)).toMatchObject({ error: { code: 'stale-authorization' } })
    expect(f.adapter.execute).toHaveBeenCalledExactlyOnceWith(source)
    expect(f.transport.admitSsh).toHaveBeenCalledOnce()
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    expect(f.transport.admit).not.toHaveBeenCalled()
    expect(activeOperationFrame()).toBeUndefined()
  })

  it('refuses an unbranded provider pair before registration or SSH ordering', async () => {
    const f = await simulated(mode, { plain: true })
    expect(await f.run(f.request())).toMatchObject({ error: { code: 'provider-brand-mismatch' } })
    expect(f.lifecycle.hold).not.toHaveBeenCalled()
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it('does not admit a copied operation or a cloned origin', async () => {
    const f = await simulated(mode)
    const input = f.request()
    expect((await f.run({ ...input })).ok).toBe(false)
    input.invocation.origin = { ...input.invocation.origin }
    expect((await f.run(input)).ok).toBe(false)
    expect(f.transport.admitSsh).not.toHaveBeenCalled()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it('consumes a rejection and reserves its call against an external UUID alias', async () => {
    const f = await simulated(mode)
    f.memory.state.revoked = true
    const input = f.request()
    input.invocation.call = asId('raw')
    expect(await f.run(input)).toMatchObject({ error: { code: 'admission-denied' } })
    f.memory.state.revoked = false
    expect((await f.run(input)).ok).toBe(false)
    const next = f.request()
    next.invocation.call = asId(f.memory.state.calls[0]!.call.toUpperCase())
    expect((await f.run(next)).ok).toBe(false)
    expect(f.transport.admitSsh).toHaveBeenCalledOnce()
    expect(f.transport.admit).not.toHaveBeenCalled()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it.each(['hold', 'bind', 'reply'] as const)('refuses a changed channel during %s without retry', async point => {
    const f = await simulated(mode)
    if (point === 'hold') f.lifecycle.hold.mockImplementationOnce(async () => {
      f.channel.connection++
      return ok(asU64('1'))
    })
    if (point === 'bind') f.transport.bindOrigin.mockImplementationOnce(async () => {
      f.channel.connection++
      return ok(asU64('1'))
    })
    if (point === 'reply') {
      const admit = f.transport.admitSsh.getMockImplementation()!
      f.transport.admitSsh.mockImplementationOnce(async (...args) => {
        const response = await admit.call(f.transport, ...args)
        f.channel.connection++
        return response
      })
    }
    expect(await f.run(f.request())).toMatchObject({ error: { code: 'authority-changed' } })
    expect(f.transport.admitSsh).toHaveBeenCalledTimes(point === 'reply' ? 1 : 0)
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it.each(['call', 'registration', 'mode', 'capabilities', 'rights', 'wire', 'rows'] as const)(
    'discards an unrelated same-channel result after changed %s', async field => {
    const f = await simulated(mode)
    const admit = f.transport.admitSsh.getMockImplementation()!
    f.transport.admitSsh.mockImplementationOnce(async (...args) => {
      const result = await admit.call(f.transport, ...args)
      if (result.ok) {
        const evidence = result.value
        const admission = evidence.admission
        if (field === 'call') admission.call = asId(randomUUID())
        if (field === 'registration') admission.stamps[0]!.registration = asU64('2')
        if (field === 'mode') evidence.mode = mode === 'native' ? 'enhanced' : 'native'
        if (field === 'capabilities') evidence.capabilities = asHash('changed')
        if (field === 'rights') admission.rights = [{ target: { member: asId(randomUUID()), components: [] }, access: 'read' }]
        if (field === 'wire') args[0].args = asHash('other')
        if (field === 'rows') Object.assign(evidence, { rows: [] })
      }
      return result
    })
    expect((await f.run(f.request())).ok).toBe(false)
    expect(f.transport.admitSsh).toHaveBeenCalledOnce()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it.each(['policy', 'source', 'actor', 'key', 'binding', 'cancel', 'ticket', 'need'] as const)(
    'rechecks %s after waiting for the private reply', async field => {
    const f = await simulated(mode)
    const input = f.request()
    const controller = new AbortController()
    input.budget.signal = controller.signal
    const admit = f.transport.admitSsh.getMockImplementation()!
    f.transport.admitSsh.mockImplementationOnce(async (...args) => {
      const response = await admit.call(f.transport, ...args)
      if (field === 'policy') f.startup.policyCurrent = () => false
      if (field === 'source') input.invocation.limits = asHash('changed')
      if (field === 'actor') f.session.id = 'different'
      if (field === 'key') f.registration.mockReturnValue(false)
      if (field === 'binding') f.claimed.binding = { ...f.claimed.binding }
      if (field === 'cancel') controller.abort()
      if (field === 'ticket') f.startup.launch.ticket = undefined
      if (field === 'need') f.required.mockReturnValue(fail('capability-missing', 'expired'))
      return response
    })
    expect((await f.run(input)).ok).toBe(false)
    expect(f.transport.admitSsh).toHaveBeenCalledOnce()
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it('associates a child with the exact current parent and takes a new independent decision', async () => {
    const f = await simulated(mode)
    const input = f.request()
    input.invocation.call = asId('parent')
    const child = f.request()
    child.invocation.call = asId('child')
    child.budget = { signal: input.budget.signal, deadlineMonoMs: input.budget.deadlineMonoMs - 1000 }
    child.parent = input
    child.invocation.parent = input.invocation.call
    f.adapter.execute.mockImplementation(async source => source === child ? ok('nested') : f.run(child))
    expect(await f.run(input)).toEqual(ok('nested'))
    const [parent, later] = f.memory.state.calls
    expect(f.transport.admitSsh).toHaveBeenCalledTimes(2)
    expect(later!.call).not.toBe(parent!.call)
    expect(later!.parent).toBe(parent!.call)
    expect(child.invocation.parent).toBe('parent')
    const late = f.request()
    late.parent = input
    late.invocation.parent = input.invocation.call
    expect((await f.run(late)).ok).toBe(false)
    expect(f.transport.admitSsh).toHaveBeenCalledTimes(2)
  })

  it('does not expose a private transport diagnostic in the dispatch failure', async () => {
    const f = await simulated(mode)
    f.transport.admitSsh.mockResolvedValueOnce(fail('peer-rejected', 'private-diagnostic'))
    const denied = await f.run(f.request())
    expect(denied).toMatchObject({ error: { code: 'peer-rejected' } })
    expect(JSON.stringify(denied)).not.toContain('private-diagnostic')
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it('keeps a host-capability refusal distinguishable at the fixed dispatch boundary', async () => {
    const f = await simulated(mode)
    f.required.mockReturnValue(fail('capability-unsupported-on-host', 'private diagnostic'))
    const denied = await f.run(f.request())
    expect(denied).toMatchObject({ error: { code: 'capability-unsupported-on-host' } })
    expect(JSON.stringify(denied)).not.toContain('private diagnostic')
    expect(f.adapter.execute).not.toHaveBeenCalled()
    // A code outside the fixed boundary still folds to the generic refusal.
    for (const code of ['capability-gate-failed', 'native-contract-unsupported'] as const) {
      f.required.mockReturnValue(fail(code, 'private diagnostic'))
      const folded = await f.run(f.request())
      expect(folded).toMatchObject({ error: { code: 'authority-unavailable' } })
      expect(JSON.stringify(folded)).not.toContain('private diagnostic')
    }
    expect(f.adapter.execute).not.toHaveBeenCalled()
  })

  it.each(['signal', 'deadline', 'cancelled', 'expired'] as const)(
    'rejects a child using a different or invalid parent %s before ordering it', async field => {
    const f = await simulated(mode)
    const first = f.request()
    const controller = new AbortController()
    first.budget.signal = controller.signal
    const next = f.request()
    next.parent = first
    next.invocation.parent = first.invocation.call
    next.budget = { ...first.budget }
    if (field === 'signal') next.budget.signal = new AbortController().signal
    if (field === 'deadline') next.budget.deadlineMonoMs++
    const observed = vi.fn()
    f.adapter.execute.mockImplementation(async source => {
      if (source === next) return ok('unexpected')
      if (field === 'cancelled') controller.abort()
      if (field === 'expired') vi.spyOn(performance, 'now').mockReturnValue(first.budget.deadlineMonoMs + 1)
      observed(next.budget.signal === first.budget.signal, next.budget.deadlineMonoMs === first.budget.deadlineMonoMs,
        first.budget.signal.aborted, performance.now() >= first.budget.deadlineMonoMs)
      return f.run(next)
    })
    const result = await f.run(first)
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ error: { code: 'stale-authorization' } })
    expect(observed).toHaveBeenCalledExactlyOnceWith(field !== 'signal', field !== 'deadline', field === 'cancelled', field === 'expired')
    expect(f.transport.admitSsh).toHaveBeenCalledOnce()
    expect(f.adapter.execute).toHaveBeenCalledExactlyOnceWith(first)
  })

  it('orders a child with the unchanged live parent budget and mapped parent', async () => {
    const f = await combined(mode)
    const first = f.request()
    const raw = first.invocation.call
    expect(await f.local(raw)).toBe(raw)
    const next = f.request()
    next.parent = first
    next.invocation.parent = raw
    next.budget = { ...first.budget }
    f.adapter.execute.mockImplementation(async source => source === next ? ok('nested') : f.run(next))
    expect(await f.run(first)).toEqual(ok('nested'))
    expect(f.adapter.execute.mock.calls).toEqual([[first], [next]])
    expect(f.transport.admitSsh).toHaveBeenCalledTimes(2)
    const [parent] = f.transport.admitSsh.mock.calls[0]!
    const [child] = f.transport.admitSsh.mock.calls[1]!
    expect(parent.call).not.toBe(raw)
    expect(child.parent).toBe(parent.call)
    expect(next.invocation.parent).toBe(raw)
    expect(first.invocation.call).toBe(raw)
  })

  it.each(['cancelled', 'expired'] as const)('drops a child awaiting the reply once its parent has %s', async field => {
    const f = await simulated(mode)
    const first = f.request()
    const controller = new AbortController()
    first.budget.signal = controller.signal
    const next = f.request()
    next.parent = first
    next.invocation.parent = first.invocation.call
    next.budget = { ...first.budget }
    f.adapter.execute.mockImplementation(async source => {
      if (source === next) return ok('unexpected')
      const admit = f.transport.admitSsh.getMockImplementation()!
      f.transport.admitSsh.mockImplementationOnce(async (...args) => {
        const response = await admit.call(f.transport, ...args)
        if (field === 'cancelled') controller.abort()
        else vi.spyOn(performance, 'now').mockReturnValue(first.budget.deadlineMonoMs + 1)
        return response
      })
      return f.run(next)
    })
    expect((await f.run(first)).ok).toBe(false)
    expect(f.transport.admitSsh).toHaveBeenCalledTimes(2)
    expect(f.adapter.execute).toHaveBeenCalledExactlyOnceWith(first)
  })
})

describe('installed remote metadata evidence', () => {
  it.each(['original', 'projection', 'binding', 'reading', 'rejection'])('rejects bindOrigin replacement at %s', async stage => {
    const f = await fixture('enhanced')
    Object.assign(f.startup, { management: { host: f.host } })
    const { invocation: { origin }, budget } = f.request()
    const original = f.transport.bindOrigin
    const replacement = vi.fn(async () => ok(asU64('1')))
    expect(f.control.bindOrigin).toBe(original)
    expect(f.control.readRemoteGrants).not.toBe(f.transport.readRemoteGrants)
    const replace = () => Object.assign(stage === 'projection' ? f.control : f.transport, { bindOrigin: replacement })
    if (stage === 'binding') original.mockImplementationOnce(async () => { replace(); return ok(asU64('1')) })
    else if (stage === 'reading') f.transport.readRemoteGrants.mockImplementationOnce(async () => { replace(); return ok([]) })
    else if (stage === 'rejection') f.transport.readRemoteGrants.mockImplementationOnce(async () => { replace(); throw new Error('lost') })
    else replace()
    expect(await f.control.readRemoteGrants!(origin, budget)).toMatchObject({ ok: false })
    expect(replacement).not.toHaveBeenCalled()
    expect(f.transport.readRemoteGrants).toHaveBeenCalledTimes(stage === 'reading' || stage === 'rejection' ? 1 : 0)
  })

  it('retires a lease across an observed primary redirect and ignores a late old callback', async () => {
    const f = await fixture('enhanced')
    const base = f.session.header.cwd
    const alias = join(base, 'observed')
    const first = join(base, 'first')
    const next = join(base, 'next')
    mkdirSync(first)
    mkdirSync(next)
    const link = (to: string) => symlinkSync(to, alias, process.platform === 'win32' ? 'junction' : 'dir')
    link(first)
    f.session.header.cwd = alias
    const { invocation: { origin } } = f.request()
    const initial = must(root.resolveRootLiveSession(f.ctx, origin))
    const old = must(root.installedFileSource(f.ctx, origin)).observeRemote()!
    expect(old.current()).toBe(true)
    unlinkSync(alias)
    link(next)
    expect(must(root.resolveRootLiveSession(f.ctx, origin)).primaryRoot).not.toBe(initial.primaryRoot)
    unlinkSync(alias)
    link(first)
    expect(must(root.resolveRootLiveSession(f.ctx, origin)).primaryRoot).toBe(initial.primaryRoot)
    expect(old.signal.aborted).toBe(true)
    const fresh = must(root.installedFileSource(f.ctx, origin)).observeRemote()!
    expect(old.current()).toBe(false)
    expect(fresh.current()).toBe(true)
    expect(fresh.signal.aborted).toBe(false)
  })

  it.each(['disposed', 'created', 'replacement', 'missing', 'policy', 'transient'])('withdraws outstanding session signals on %s', async stage => {
    const f = await fixture('enhanced')
    const { invocation: { origin } } = f.request()
    const source = must(root.installedFileSource(f.ctx, origin))
    const remote = source.observeRemote()!
    const { signal } = remote
    expect(source.current()).toBe(true)
    expect(signal.aborted).toBe(false)
    const { primary } = remote
    const input = { sessionId: origin.session, environmentId: 'test', rootId: 'root', authorization: 'a'.repeat(64) }
    const authorize = vi.fn(async () => ok({ environmentId: input.environmentId, rootId: input.rootId,
      purpose: 'list', grantDigest: input.authorization, capabilities: { read: true, list: true } }))
    const metadata = remoteMetadata({ primary, environmentId: input.environmentId, rootId: input.rootId,
      platform: 'linux', search: false }, { authorize } as unknown as Parameters<typeof remoteMetadata>[1],
    () => ({ primary, owner: new AbortController().signal, session: signal, current: remote.current }),
    new AbortController().signal, new AsyncLocalStorage(), () => true)
    const waiting = metadata.authorizationWait(origin, input, testBudget(30_000))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(authorize).toHaveBeenCalledOnce()
    if (stage === 'disposed') {
      Object.assign(f.transport, { unbindOrigin: async () => ok('unbound') })
      f.ctx.emit('session/disposed', f.session as never)
    } else if (stage === 'created') {
      f.ctx.emit('session/created', { ...f.session } as never)
    } else if (stage === 'missing') {
      Object.assign(f.ctx.get('sessions' as never) as object, { list: () => [] })
      expect(root.rootHostSessions(f.ctx)).toEqual([])
    } else if (stage === 'transient') {
      const service = f.ctx.get('sandboxPolicy' as never) as unknown as { resolve(): unknown }
      const spy = vi.spyOn(service, 'resolve').mockImplementationOnce(() => { throw new Error('unavailable') })
      try {
        expect(root.resolveRootLiveSession(f.ctx, origin).ok).toBe(false)
      } finally { spy.mockRestore() }
      expect(root.resolveRootLiveSession(f.ctx, origin).ok).toBe(true)
    } else if (stage === 'replacement') {
      Object.assign(f.ctx.get('sessions' as never) as object, { get: () => ({ ...f.session }) })
      must(root.rootOriginOf(f.ctx, f.session.id))
    } else {
      f.startup.policyCurrent = () => false
      expect(remote.current()).toBe(false)
      f.startup.policyCurrent = () => true
    }
    expect(signal.aborted).toBe(true)
    expect(await waiting).toMatchObject({ error: { code: 'binding-changed' } })
    expect(authorize).toHaveBeenCalledOnce()
    expect(remote.current()).toBe(false)
    // Local reads still use their own live checks after a transient observation.
    if (stage === 'transient' || stage === 'missing' || stage === 'policy') expect(source.current()).toBe(true)
  })
})
