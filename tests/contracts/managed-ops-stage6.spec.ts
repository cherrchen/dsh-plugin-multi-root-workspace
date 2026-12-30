/** Development-only transport and installer fixtures. The production Host
 * facade, operation frame, restricted feature gate and OPS guard are real.
 * The instrumented write has no disk effect and produces no launch proof. */
import { randomUUID } from 'node:crypto'
import { Context, symbols } from '@deepseek-ai/cordis'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { fail, ok, type Budget, type ExecutionProjection, type Invocation, type ManagementView,
  type Origin, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { DispatchBinding, ManagedHost, ManagedHostCallOptions, ManagedOpsGuard } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { activeOperationFrame, createEnforcement, type OperationView } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { createInitialSettings } from '@dsh-plugin-multi-root-workspace/hosts/settings'
import { createFeatureComposition } from '../../packages/distribution/src/internal/feature-composition.ts'
import { requireFeatureAdmission } from '../../packages/distribution/src/internal/feature-gate.ts'
import { dispatchHandlers } from '../../packages/distribution/src/internal/managed-dispatch.ts'
import { MultiRootScopeService } from '../../src/scope.ts'
import { MultiRootOpsCompatibility } from '../../src/ops-compatibility.ts'
import { getSharedOpsFeature } from '../../src/production/ops-feature.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import * as installed from '../../src/production/installed-authority.ts'
import * as root from '../../src/production/root-gate.ts'
import { asId, asHash, createTestAuthority, directScope, testInvocation } from '../support/execution-fixtures.ts'
import { featureScope } from '../support/feature-fixtures.ts'
import { asU64 } from '../support/application-memory.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'
import { prepareTestSession, SessionStore } from '../support/session.ts'
import { installOpsSetting } from '../support/ops-settings.ts'

const catalog = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
const release = '0.2.3-alpha.4'
type Mode = 'native' | 'enhanced'
afterEach(() => vi.restoreAllMocks())
function must<T>(input: Result<T>): T {
  if (!input.ok) throw new Error(input.error.code)
  return input.value
}

type Options = {
  available?: boolean | 'omitted'
  preference?: unknown
  version?: string
  liveSettings?: boolean
  realSessions?: boolean
  deny?: boolean
  skipInitial?: boolean
}

async function fixture(mode: Mode, options: Options = {}) {
  const work = createFixtureWorkspace('managed-ops')
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { work.dispose() }
  })
  let session = { id: asId(randomUUID()), header: { cwd: work.workspace } }
  const policy = { mode: 'workspace-write', workspaceRoot: work.workspace }
  let leaveFirst: (() => void) | undefined
  if (options.realSessions) {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SessionStore)
    const first: Session = prepareTestSession(ctx.sessions, SessionId(session.id), { meta: { cwd: work.workspace } })
    leaveFirst = ctx.sessions.enter(first)
    onTestFinished(leaveFirst)
    ctx.sessions.announce(first)
    session = first as unknown as typeof session
  } else {
    ctx.provide('sessions', { get: (id: string) => id === session.id ? session : undefined, list: () => [session] } as never)
  }
  ctx.provide('sandboxPolicy', { resolve: () => policy } as never)
  ctx.provide('multiRootCompat', { release } as never)
  ctx.provide('multiRootProviders', {} as never)
  await ctx.plugin(MultiRootScopeService, {})
  const identity = productionIdentity(ctx)
  const memory = createTestAuthority()
  const member = asId(randomUUID())
  const incarnation = asId(randomUUID())
  const admitted = vi.fn(async (_origin: Origin, _budget: Budget) => ok(asU64('1')))
  let display: ManagementView
  const transport = {
    generation: identity.generation, bindOrigin: admitted,
    unbindOrigin: vi.fn(async (_origin: Invocation['origin']) => ok(true as const)),
    admit: vi.fn(async () => fail('admission-denied', 'unexpected public admission')),
    management: vi.fn(async (_origin: Origin, _budget: Budget): Promise<Result<ManagementView>> => ok(structuredClone(display))),
    admitExecution: vi.fn(async (invocation: Invocation, budget: Budget): Promise<Result<ExecutionProjection>> => {
      const origin = structuredClone(admitted.mock.calls.at(-1)![0])
      const prior = must(await memory.authority.admit(invocation, budget))
      const stamp = { ...prior.stamps[0]!, gen: identity.generation, incarnations: [incarnation] }
      display = { kind: 'management', key: origin.key, version: structuredClone(stamp), rows: [{
        member: { id: member, alias: 'extra', state: 'available', access: 'read-write' },
        incarnation, path: work.outside, restoreRequired: false, skillsEnabled: false, addedAt: '2026-01-01T00:00:00.000Z',
      }] }
      return ok({ kind: 'execution', binding: asHash('binding'), capabilities: asHash('live'), invocation, origin, mode,
        admission: { ...prior, stamps: [stamp] }, rows: [{ member, incarnation, canonical: work.outside,
          state: 'available', access: 'read-write', grantEpoch: asU64('1'), availabilityEpoch: asU64('1') }] })
    }),
  }
  const peer = {
    generation: identity.generation, profile: identity.profile, facade: transport,
    connected: true, businessReady: true, connection: 1,
    captureConnection() {
      const initial = this.connection
      return () => initial === this.connection
    },
  }
  const registration = vi.fn(() => true)
  const startup = {
    host: peer, identity, retired: false, policyCurrent: () => true, currentRegistration: registration,
    launch: { enhanced: mode === 'enhanced' ? {} : undefined, supervisedEntry: true },
  }
  vi.spyOn(installed, 'installedAuthority').mockImplementation(current => current === ctx ? startup as never : undefined)
  const origin = must(root.rootOriginOf(ctx, session.id))
  const lifecycle = { hold: vi.fn(async () => ok(asU64('1'))), check: () => ok(true as const) }
  const authority = root.createRootAuthorityFacade(ctx, lifecycle)
  const enforcement = createEnforcement({ authority, resolveScope: authority.resolveScope })
  const state = { guard: undefined as ManagedOpsGuard | undefined, current: true, capable: true, available: options.available !== false }
  const precheck = vi.fn((input?: ManagedHostCallOptions) => input?.need?.operation === 'ops' && !state.capable
    ? fail('capability-missing', 'unverified protection') : ok({}))
  const raw = {
    authority, enforcement, precheck, capabilityResolver: {},
    binding: { hostRun: identity.hostRun, capabilityEpoch: asU64('1'), compositionEpoch: asU64('1') },
    runManaged: vi.fn(async () => fail('admission-denied', 'unexpected second frame')),
    ownDispatch() {},
    bindOpsGuard(guard: ManagedOpsGuard) {
      state.guard = guard
      return () => { if (state.guard === guard) state.guard = undefined }
    },
    opsDispatchGuard: () => state.guard,
    ...(mode === 'enhanced' ? { enhanced: {} } : {}),
  }
  const host = raw as unknown as ManagedHost
  requireFeatureAdmission(host)
  let update: ReturnType<typeof installOpsSetting> | undefined
  const settingsService = options.liveSettings
    ? await ctx.plugin({ apply(scope: Context) { update = installOpsSetting(scope) } }) : undefined
  if (options.liveSettings) await ctx.plugin(MultiRootOpsCompatibility, { enabled: true })
  const settings = createInitialSettings({ effectiveMode: mode, values: {
    opsCompatibility: 'preference' in options ? options.preference : !options.liveSettings,
  } })
  const rootsView = vi.fn(async () => fail('unavailable', 'management cannot issue an operation'))
  const composition = must(await createFeatureComposition({
    host, release, sessions: () => root.rootHostSessions(ctx), settings: () => settings, rootsView,
    applyInitialSettings: !(options.skipInitial || options.liveSettings),
    ops: options.liveSettings ? {
      prebuilt: getSharedOpsFeature(ctx).feature,
      ...(typeof options.available === 'boolean' ? { settingsAvailable: options.available } : {}),
    } :
      options.available === 'omitted' ? { release: options.version ?? release } :
        { release: options.version ?? release, get settingsAvailable() { return state.available } },
  }))
  onTestFinished(() => composition.dispose())
  Object.assign(startup, { currentFeatures: () => ok(composition.gate) })
  const args = { file_path: 'local', content: 'in-memory' }
  const invocation = testInvocation({ call: asId('original'), origin, args: sha256Hex(canonicalJson(args)),
    targets: options.deny ? [] : [{ member, components: ['file'] }] })
  const controller = new AbortController()
  const budget = { signal: controller.signal, deadlineMonoMs: performance.now() + 30_000 }
  const exec = { agent: { session }, name: invocation.tool, arguments: args, token: Symbol('call'), callId: invocation.call,
    rootCallId: invocation.call, signal: budget.signal }
  const unused = (): never => { throw new Error('unmounted fixture') }
  const prepare = vi.fn(async (_exec: unknown) => {})
  const around = vi.fn(async (_exec: unknown, body: () => Promise<unknown>) => await body())
  const port: DispatchBinding = {
    hostContext: { tools: { guard: unused }, on: unused },
    installation: unused, services: unused, native: { fs: Object, sandbox: Object },
    resolve: () => ok({ invocation, budget, facts: {
      'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false,
    } }),
    prepare, around,
  }
  const source = {
    feature: composition.ops, gate: composition.gate, guard: state.guard!,
    current: () => state.current,
    observe: (frame: OperationView, limit: Budget) => root.takeInstalledOps(host, frame, limit),
  }
  const requirements = [...catalog.defaultRequirements()]
  const returning = { afterFrame: () => {} }
  const withOperation: ManagedHost['runManaged'] = async (call, limit, accept) => {
    const result = await enforcement.withOperation(call, limit, accept)
    if (result.ok) returning.afterFrame()
    return result
  }
  const route = { requirements, release, run: withOperation, ops: () => source }
  const handlers = dispatchHandlers(host, port, route)
  const payload = Object.freeze({ done: true })
  const body = vi.fn(async (): Promise<unknown> => payload)
  const guard = () => handlers.guard(exec)
  const execute = () => handlers.execute(exec, body)
  const run = async () => {
    const denied = guard()
    if (denied) throw new Error(denied)
    return await execute()
  }
  return { mode, ctx, host, raw, state, source, registration, peer, startup, lifecycle, composition, update, settings, settingsService, precheck,
    origin, rootsView, transport, authority, memory, body, payload, guard, execute, run, prepare, around, leaveFirst,
    invocation, exec, budget, controller, handlers, port, route, returning, requirements, enforcement, display: () => display,
    replaceSession: () => { session = { ...session, header: { ...session.header } } } }
}

describe.each(['native', 'enhanced'] as const)('%s managed OPS on the original tool', mode => {
  it('checks the actual operation and its result without a second admission', async () => {
    const f = await fixture(mode)
    const gate = vi.spyOn(f.composition.gate, 'run')
    expect(await f.run()).toBe(f.payload)
    expect(f.body).toHaveBeenCalledOnce()
    expect(f.memory.state.calls).toHaveLength(1)
    expect(f.lifecycle.hold).toHaveBeenCalledOnce()
    expect(f.transport.admitExecution).toHaveBeenCalledOnce()
    expect(f.transport.admit).not.toHaveBeenCalled()
    expect(f.raw.runManaged).not.toHaveBeenCalled()
    expect(f.rootsView).not.toHaveBeenCalled()
    const wire = f.memory.state.calls[0]!
    expect(wire.call).not.toBe(f.invocation.call)
    expect(gate.mock.calls.map(([req]) => req.operation)).toEqual(['write', 'write.result'])
    expect(gate.mock.calls[0]![0].callId).toBe(wire.call)
    expect(gate.mock.calls[1]![0]).not.toHaveProperty('callId')
    expect(gate.mock.calls[0]![1]).toBe(gate.mock.calls[1]![1])
    expect(gate.mock.calls[0]![1].signal).toBe(f.controller.signal)
    expect(f.transport.management).toHaveBeenCalledExactlyOnceWith(expect.anything(), gate.mock.calls[0]![1])
    expect(f.precheck.mock.calls.some(([check]) => check?.need?.operation === 'ops'
      && check.need.all.some(id => id === 'ops.guard') && check.correlation === wire.call)).toBe(true)
    expect(f.composition.ops.activeCallCount()).toBe(0)
    expect(activeOperationFrame()).toBeUndefined()
  })

  it('does not infer a live Settings service from the release or a protected preferences update', async () => {
    const f = await fixture(mode, { available: 'omitted' })
    expect(f.composition.ops.status().settingsField.published).toBe(false)
    expect(f.composition.ops.isEnabled()).toBe(false)
    must(await f.composition.protectedRequest({ op: 'settings.apply', body: {
      baseVersion: f.settings.version, values: { opsCompatibility: true },
    } }))
    expect(f.composition.ops.isEnabled()).toBe(false)
    expect(await f.run()).toBe(f.payload)
    expect(f.transport.management).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
  })

  it('keeps the independent live Settings owner during an unrelated preference update', async () => {
    const f = await fixture(mode, { liveSettings: true })
    const token = f.composition.ops.captureToken()
    expect(token).toBeDefined()
    must(await f.composition.protectedRequest({ op: 'settings.apply', body: {
      baseVersion: f.settings.version, values: { instructionsBudget: 4096 },
    } }))
    expect(f.composition.settings().values.instructionsBudget).toBe(4096)
    expect(f.composition.settings().values.opsCompatibility).toBe(f.settings.values.opsCompatibility)
    expect(f.composition.ops.captureToken()).toBe(token)
    f.update!(false)
    expect(f.composition.ops.isEnabled()).toBe(false)
    expect(await f.run()).toBe(f.payload)
    expect(f.body).toHaveBeenCalledOnce()
  })

  it('preserves the real shared token on the owner path and observes explicit close, reopen and Settings disposal', async () => {
    const f = await fixture(mode, { liveSettings: true })
    const token = f.composition.ops.captureToken()
    expect(token).toBeDefined()
    const gates = vi.spyOn(f.composition.gate, 'run')
    expect(await f.run()).toBe(f.payload)
    expect(gates.mock.calls.map(([req]) => req.operation)).toEqual(['write', 'write.result'])
    expect(f.transport.management).toHaveBeenCalledOnce()
    f.update!(false)
    expect(f.ctx.get('multiRootOpsCompatibility')?.enabled).toBe(false)
    expect(f.composition.ops.captureToken()).toBeUndefined()
    f.update!(true)
    expect(f.composition.ops.captureToken()).toBeDefined()
    expect(f.composition.ops.captureToken()).not.toBe(token)
    await f.settingsService!.dispose()
    expect(f.composition.ops.captureToken()).toBeUndefined()
    expect(f.composition.ops.status().settingsField.published).toBe(false)
    expect(f.ctx.get('settings')).toBeUndefined()
    expect(f.ctx.get('multiRootOpsCompatibility')?.enabled).toBe(false)
  })

  it.each([true, false])('refuses to report a shared OPS write of %s when this composition has no config writer', async value => {
    const f = await fixture(mode, { liveSettings: true })
    const before = f.composition.settings()
    const token = f.composition.ops.captureToken()
    const reply = await f.composition.protectedRequest({ op: 'settings.apply', body: {
      baseVersion: before.version, values: { opsCompatibility: value, instructionsBudget: 1024 },
    } })
    expect(reply).toMatchObject({ ok: false, error: { code: 'ops-settings-unavailable' } })
    expect(f.composition.settings()).toBe(before)
    expect(f.composition.ops.captureToken()).toBe(token)
    expect(await f.composition.protectedRequest({ op: 'settings.apply', body: {
      baseVersion: '0', values: { opsCompatibility: value },
    } })).toMatchObject({ ok: false, error: { code: 'SETTINGS_CONFLICT' } })
    expect(await f.composition.applySettings({ ...before, values: { ...before.values, opsCompatibility: true } }))
      .toMatchObject({ ok: false, error: { code: 'ops-settings-unavailable' } })
    expect(f.composition.settings()).toBe(before)
    expect(f.composition.ops.captureToken()).toBe(token)
  })

  it('does not roll back an independent live change while a different preference fails', async () => {
    const f = await fixture(mode, { liveSettings: true })
    f.update!(false)
    let token: unknown
    const failSave = vi.spyOn(f.composition.review, 'applySettings').mockImplementationOnce(async () => {
      f.update!(true)
      token = f.composition.ops.captureToken()
      return fail('storage-failed', 'preference not saved')
    })
    expect(await f.composition.protectedRequest({ op: 'settings.apply', body: {
      baseVersion: f.settings.version, values: { instructionsBudget: 1024 },
    } })).toMatchObject({ ok: false, error: { code: 'storage-failed' } })
    expect(failSave).toHaveBeenCalledTimes(2)
    expect(f.composition.settings()).toBe(f.settings)
    expect(token).toBeDefined()
    expect(f.composition.ops.captureToken()).toBe(token)
  })

  it('keeps explicit true and false effective on the composition-owned Settings route', async () => {
    const f = await fixture(mode, { preference: false, available: true })
    for (const value of [true, false]) {
      const previous = f.composition.settings()
      must(await f.composition.protectedRequest({ op: 'settings.apply', body: {
        baseVersion: previous.version, values: { opsCompatibility: value },
      } }))
      expect(f.composition.settings().version).not.toBe(previous.version)
      expect(f.composition.ops.isEnabled()).toBe(value)
    }
  })

  it('uses current Settings availability for an owned rollback, without restoring a released service', async () => {
    const f = await fixture(mode)
    expect(f.composition.ops.isEnabled()).toBe(true)
    const failSave = vi.spyOn(f.composition.review, 'applySettings').mockImplementationOnce(async () => {
      f.state.available = false
      return fail('storage-failed', 'preference not saved')
    })
    expect(await f.composition.protectedRequest({ op: 'settings.apply', body: {
      baseVersion: f.settings.version, values: { instructionsBudget: 1024 },
    } })).toMatchObject({ ok: false, error: { code: 'storage-failed' } })
    expect(failSave).toHaveBeenCalledTimes(2)
    expect(f.composition.settings()).toBe(f.settings)
    expect(f.composition.ops.isEnabled()).toBe(false)
    expect(f.composition.ops.status().settingsField.published).toBe(false)
  })

  it.each([
    ['unsupported host', { version: '0.1.13' }],
    ['service unavailable', { available: false }],
    ['default', { preference: undefined }],
    ['explicit false', { preference: false }],
    ['not boolean', { preference: 'true' }],
  ] as const)('keeps native enforcement without OPS for %s', async (_, options) => {
    const f = await fixture(mode, options)
    f.state.capable = false
    const gate = vi.spyOn(f.composition.gate, 'run')
    expect(f.composition.ops.isEnabled()).toBe(false)
    expect(await f.run()).toBe(f.payload)
    expect(gate).not.toHaveBeenCalled()
    expect(f.around).toHaveBeenCalledOnce()
    expect(f.memory.state.calls).toHaveLength(1)
    expect(f.transport.management).not.toHaveBeenCalled()
    expect(f.precheck.mock.calls.some(([check]) => check?.need?.operation === 'ops')).toBe(false)
  })

  it('retains the original Authority refusal when OPS is disabled', async () => {
    const f = await fixture(mode, { preference: false })
    f.transport.admitExecution.mockResolvedValueOnce(fail('admission-denied', 'denied'))
    await expect(f.run()).rejects.toThrow('admission-denied')
    expect(f.transport.admitExecution).toHaveBeenCalledOnce()
    expect(f.around).not.toHaveBeenCalled()
    expect(f.body).not.toHaveBeenCalled()
  })

  it('refuses a deny boundary before entering the tool or the result review', async () => {
    const f = await fixture(mode, { deny: true })
    await expect(f.run()).rejects.toThrow('ops-deny-boundary')
    expect(f.memory.state.calls).toHaveLength(1)
    expect(f.body).not.toHaveBeenCalled()
    expect(f.around).not.toHaveBeenCalled()
    expect(f.transport.management).not.toHaveBeenCalled()
  })

  it.each(['requirement', 'ops.guard', 'capability', 'owner'] as const)('requires the installed %s before preparation', async variant => {
    const f = await fixture(mode)
    const at = f.requirements.findIndex(row => row.operation === 'ops')
    expect(at).toBeGreaterThan(-1)
    switch (variant) {
      case 'requirement': f.requirements.splice(at, 1); break
      case 'ops.guard': f.requirements[at] = { ...f.requirements[at], all: ['unrelated'] }; break
      case 'capability': f.state.capable = false; break
      case 'owner': f.state.current = false; break
    }
    const code = variant === 'capability' ? 'capability-missing' : variant === 'owner'
      ? 'stale-authorization' : 'capability-condition-unavailable'
    expect(f.guard()).toBe(code)
    await expect(f.execute()).rejects.toThrow(code)
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    expect(f.body).not.toHaveBeenCalled()
  })

  it.each(['guard', 'resolver', 'enabled', 'generation', 'disabled', 'settings release', 'capability'] as const)(
    'checks %s changes across asynchronous preparation', async variant => {
      const f = await fixture(mode, { liveSettings: true })
      if (variant === 'enabled') f.update!(false)
      f.prepare.mockImplementationOnce(async () => {
        switch (variant) {
          case 'guard': f.state.guard = undefined; break
          case 'resolver': f.raw.capabilityResolver = {}; break
          case 'enabled': f.update!(true); break
          case 'generation': f.update!(false); f.update!(true); break
          case 'disabled': f.update!(false); break
          case 'settings release': await f.settingsService!.dispose(); break
          case 'capability': f.state.capable = false; break
        }
      })
      const code = variant === 'capability' ? 'capability-missing' :
        variant === 'guard' || variant === 'resolver' ? 'stale-authorization' : 'ops-generation-stale'
      await expect(f.run()).rejects.toThrow(code)
      expect(f.prepare).toHaveBeenCalledOnce()
      expect(f.transport.admitExecution).not.toHaveBeenCalled()
      expect(f.body).not.toHaveBeenCalled()
    })

  it.each(['origin copy', 'target copy', 'operation', 'call', 'digest', 'budget copy', 'deadline', 'signal', 'result call', 'result parent'] as const)(
    'confines the two projections to the original tool and budget despite a changed %s', async variant => {
      const f = await fixture(mode, { liveSettings: true })
      const result = variant.startsWith('result')
      const run = f.composition.gate.run
      const probe = vi.spyOn(f.composition.gate, 'run').mockImplementation((request, limit, accept) => {
        if (result !== request.operation.endsWith('.result')) return run(request, limit, accept)
        switch (variant) {
          case 'origin copy': return run({ ...request, origin: { ...request.origin } }, limit, accept)
          case 'target copy': return run({ ...request, targets: structuredClone(request.targets!) }, limit, accept)
          case 'operation': return run({ ...request, operation: 'edit' }, limit, accept)
          case 'digest': return run({ ...request, argsHash: asHash('other') }, limit, accept)
          case 'call':
          case 'result call': return run({ ...request, callId: f.invocation.call }, limit, accept)
          case 'result parent': return run({ ...request, parent: f.invocation.call }, limit, accept)
          case 'budget copy': return run(request, { ...limit }, accept)
          case 'deadline': return run(request, { ...limit, deadlineMonoMs: limit.deadlineMonoMs + 1 }, accept)
          case 'signal': return run(request, { ...limit, signal: new AbortController().signal }, accept)
        }
      })
      await expect(f.run()).rejects.toThrow('stale-authorization')
      expect(probe).toHaveBeenCalledTimes(result ? 2 : 1)
      expect(f.memory.state.calls).toHaveLength(1)
      expect(f.body).toHaveBeenCalledTimes(result ? 1 : 0)
      expect(f.transport.management).not.toHaveBeenCalled()
      expect(f.composition.ops.activeCallCount()).toBe(0)
    })

  it('does not let a second same-named frame accept the first projection', async () => {
    const f = await fixture(mode)
    const other = createTestAuthority()
    const second = createEnforcement({ authority: other.authority, resolveScope: () => ok(directScope({ primary: 'unused' })) })
    const run = f.composition.gate.run
    const frames: unknown[] = []
    vi.spyOn(f.composition.gate, 'run').mockImplementationOnce(async (request, limit, accept) => {
      const frame = activeOperationFrame()!
      frames.push(frame)
      return await second.withOperation(frame.invocation, limit, async () => {
        frames.push(activeOperationFrame())
        return await run(request, limit, accept)
      })
    })
    await expect(f.run()).rejects.toThrow('stale-authorization')
    expect(frames).toHaveLength(2)
    expect(frames[0]).not.toBe(frames[1])
    expect(f.memory.state.calls).toHaveLength(1)
    expect(other.state.calls).toHaveLength(1)
    expect(f.around).not.toHaveBeenCalled()
    expect(f.body).not.toHaveBeenCalled()
  })

  it('keeps the body and descendants out of both projection slots and expires the active frame', async () => {
    const f = await fixture(mode)
    const gate = vi.spyOn(f.composition.gate, 'run')
    const accept = vi.fn(async () => ok(true))
    const observed: unknown[] = []
    const entered: unknown[] = []
    const read = f.transport.management.getMockImplementation()!
    f.transport.management.mockImplementationOnce((origin, budget) => {
      observed.push(activeOperationFrame())
      return read(origin, budget)
    })
    const attempt = async () => {
      const [request, budget] = gate.mock.calls[0]!
      return await f.composition.gate.run(request, budget, accept)
    }
    const released = Promise.withResolvers<void>()
    let pending: Promise<void> | undefined
    f.body.mockImplementationOnce(async () => {
      const frame = activeOperationFrame()!
      observed.push(frame)
      entered.push(f.composition.ops.activeCallCount(), root.takeInstalledOps(f.host, frame, gate.mock.calls[0]![1]),
        f.handlers.guard({ ...f.exec }), await attempt(), await f.composition.gate.probe(frame.invocation.origin))
      pending = released.promise.then(async () => { entered.push(await attempt()) })
      return f.payload
    })
    try { expect(await f.run()).toBe(f.payload) } finally { released.resolve(); await pending }
    const denied = expect.objectContaining({ ok: false })
    expect(entered).toEqual([1, denied, 'stale-authorization', denied, denied, denied])
    expect(observed).toHaveLength(2)
    expect(observed[0]).toBeDefined()
    expect(observed[0]).toBe(observed[1])
    expect(accept).not.toHaveBeenCalled()
    expect(f.rootsView).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
    await expect(f.execute()).rejects.toThrow('stale-authorization')
    expect(f.body).toHaveBeenCalledOnce()
    expect(activeOperationFrame()).toBeUndefined()
  })

  it('does not grant a second dispatch from inside the result review', async () => {
    const f = await fixture(mode)
    const read = f.transport.management.getMockImplementation()!
    const release = Promise.withResolvers<void>()
    let inherited: Promise<unknown> | undefined
    let nested: unknown
    f.transport.management.mockImplementationOnce((origin, budget) => {
      nested = f.handlers.guard({ ...f.exec })
      inherited = release.promise.then(() => f.handlers.guard({ ...f.exec }))
      return read(origin, budget)
    })
    expect(await f.run()).toBe(f.payload)
    expect(f.transport.management).toHaveBeenCalledOnce()
    release.resolve()
    expect(nested).toBe('stale-authorization')
    expect(await inherited).toBe('stale-authorization')
    expect(f.memory.state.calls).toHaveLength(1)
    const independent = { ...f.exec, token: Symbol('independent') }
    expect(f.handlers.guard(independent)).toBeUndefined()
    expect(await f.handlers.execute(independent, f.body)).toBe(f.payload)
    expect(f.memory.state.calls).toHaveLength(2)
    expect(f.memory.state.calls[0]!.call).not.toBe(f.memory.state.calls[1]!.call)
    expect(f.body).toHaveBeenCalledTimes(2)
  })

  it.each(['version', 'incarnation', 'path', 'access', 'state', 'restore', 'member', 'key', 'unavailable'] as const)(
    'requires a fresh read-only result check and refuses a changed %s', async variant => {
      const f = await fixture(mode)
      f.body.mockImplementationOnce(async () => {
        const { version, rows, key } = f.display()
        const row = rows[0]!
        switch (variant) {
          case 'version': Object.assign(version, { rev: asU64('2') }); break
          case 'incarnation': Object.assign(row, { incarnation: asId(randomUUID()) }); break
          case 'path': Object.assign(row, { path: row.path + '-changed' }); break
          case 'access': Object.assign(row.member, { access: 'read-only' }); break
          case 'state': Object.assign(row.member, { state: 'redirected' }); break
          case 'restore': Object.assign(row, { restoreRequired: true }); break
          case 'member': Object.assign(row.member, { id: asId(randomUUID()) }); break
          case 'key': Object.assign(key, { primarySpelling: 'other' }); break
          case 'unavailable': f.transport.management.mockResolvedValueOnce(fail('authority-unavailable', 'unavailable')); break
        }
        return f.payload
      })
      await expect(f.run()).rejects.toThrow('stale-authorization')
      expect(f.body).toHaveBeenCalledOnce()
      expect(f.memory.state.calls).toHaveLength(1)
      expect(f.transport.management).toHaveBeenCalledOnce()
      expect(f.composition.ops.activeCallCount()).toBe(0)
      expect(activeOperationFrame()).toBeUndefined()
    })

  it.each(['session', 'registration', 'connection', 'guard', 'capability', 'current', 'signal', 'arguments', 'token'] as const)(
    'drops a pending result after a late change to %s at the Authority read', async variant => {
      const f = await fixture(mode, { liveSettings: true })
      const read = f.transport.management.getMockImplementation()!
      f.transport.management.mockImplementationOnce(async (origin, budget) => {
        const value = await read(origin, budget)
        switch (variant) {
          case 'session': f.replaceSession(); break
          case 'registration': f.registration.mockReturnValue(false); break
          case 'connection': f.peer.connection++; break
          case 'guard': f.state.guard = undefined; break
          case 'capability': f.state.capable = false; break
          case 'current': f.state.current = false; break
          case 'signal': f.exec.signal = new AbortController().signal; break
          case 'arguments': f.exec.arguments.content = 'changed'; break
          case 'token': f.update!(false); f.update!(true); break
        }
        return value
      })
      const code = variant === 'session' ? 'session-stale' : variant === 'connection' ? 'authority-changed' :
        variant === 'token' ? 'ops-generation-stale' : variant === 'capability' ? 'capability-missing' : 'stale-authorization'
      await expect(f.run()).rejects.toThrow(code)
      expect(f.transport.management).toHaveBeenCalledOnce()
      expect(f.memory.state.calls).toHaveLength(1)
      expect(f.body).toHaveBeenCalledOnce()
      expect(f.composition.ops.activeCallCount()).toBe(0)
    })

  it.each(['generation', 'cancellation', 'final registration', 'final capability', 'final generation', 'final cancellation'] as const)(
    'vetoes pending delivery after review on %s without repeating the body', async variant => {
      const f = await fixture(mode, { liveSettings: true })
      const afterFrame = variant.startsWith('final')
      const run = f.composition.gate.run
      const observed: unknown[] = []
      const change = () => {
        observed.push(!!activeOperationFrame())
        if (variant.endsWith('generation')) { f.update!(false); f.update!(true) }
        if (variant.endsWith('cancellation')) f.controller.abort()
        if (variant.endsWith('registration')) f.registration.mockReturnValue(false)
        if (variant.endsWith('capability')) f.state.capable = false
      }
      f.returning.afterFrame = () => { if (afterFrame) change() }
      vi.spyOn(f.composition.gate, 'run').mockImplementation(async (request, limit, accept) => {
        const value = await run(request, limit, accept)
        if (request.operation === 'write.result') {
          observed.push(value.ok)
          if (!afterFrame) change()
        }
        return value
      })
      const delivered = vi.fn()
      const code = variant.endsWith('generation') ? 'ops-generation-stale' :
        variant.endsWith('cancellation') ? 'cancelled' :
          variant.endsWith('registration') ? 'stale-authorization' : 'capability-missing'
      await expect(f.run().then(delivered)).rejects.toThrow(code)
      expect(observed).toEqual([true, !afterFrame])
      expect(delivered).not.toHaveBeenCalled()
      expect(f.memory.state.calls).toHaveLength(1)
      expect(f.transport.management).toHaveBeenCalledOnce()
      expect(f.body).toHaveBeenCalledOnce()
      expect(f.composition.ops.activeCallCount()).toBe(0)
      expect(activeOperationFrame()).toBeUndefined()
    })

  it.each(['AAA', 'BBB', 'ABA'] as const)('accepts independent calls in live Sessions %s with one shared Settings owner', async sequence => {
    const f = await fixture(mode, { liveSettings: true })
    const first = f.exec.agent.session
    const second = { id: asId(randomUUID()), header: { cwd: first.header.cwd } }
    const both = [first, second]
    Object.assign(f.ctx.get('sessions')!, {
      get: (id: string) => both.find(s => s.id === id),
      list: () => both,
    })
    const origins = both.map(s => must(root.rootOriginOf(f.ctx, s.id)))
    expect(origins[0]!.hostRun).toBe(origins[1]!.hostRun)
    expect(origins[0]!.session).not.toBe(origins[1]!.session)
    expect(origins[0]!.epoch).not.toBe(origins[1]!.epoch)
    const unwrap = (service: object) => Reflect.get(service, symbols.original) ?? service
    const settings = f.ctx.get('settings')
    const owner = f.ctx.get('multiRootOpsCompatibility')!
    const ops = f.composition.ops
    const binding = f.host.binding
    const tokens: unknown[] = []
    expect(owner.enabled).toBe(true)
    expect(getSharedOpsFeature(f.ctx).feature).toBe(ops)
    const observations: unknown[] = []
    let records: string[] = []
    const mark = (phase: string, result?: Result<unknown>) => {
      const token = ops.captureToken()
      if (!tokens.includes(token)) tokens.push(token)
      const code = result === undefined ? '' : result.ok ? '/ok' : '/' + result.error.code
      records.push(phase + '/t' + tokens.indexOf(token) + '/g' + ops.status().generation + '/n' + ops.activeCallCount() + code)
    }
    const original = f.source.guard
    const traced: ManagedOpsGuard = async (input, limit, enter) => {
      mark('guard')
      const value = await original(input, limit, async () => {
        mark('entered')
        const completed = await enter()
        mark('return', completed)
        return completed
      })
      mark('guarded', value)
      return value
    }
    f.source.guard = f.state.guard = traced
    const run = f.composition.gate.run
    vi.spyOn(f.composition.gate, 'run').mockImplementation((request, limit, accept) => run(request, limit, async view => {
      mark(request.operation)
      const result = await accept(view)
      mark(request.operation + 'Returned', result)
      return result
    }))
    const current = f.source.current
    f.source.current = () => { mark('current'); return current() }
    const calls = new Map<object, { invocation: Invocation; budget: Budget }>()
    const handlers = dispatchHandlers(f.host, {
      ...f.port,
      resolve(exec) {
        const facts = must(f.port.resolve(exec)).facts
        return ok({ ...calls.get(exec)!, facts })
      },
    }, f.route)
    const results: unknown[] = []
    for (const [index, label] of [...sequence].entries()) {
      const which = label === 'A' ? 0 : 1
      const session = both[which]!
      const call = asId('call-' + index)
      const invocation = { ...f.invocation, origin: origins[which]!, call }
      const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 30_000 }
      const exec = { ...f.exec, agent: { session }, callId: call, rootCallId: call, token: Symbol('call'), signal: budget.signal }
      calls.set(exec, { invocation, budget })
      records = []
      const body = vi.fn(async () => { mark('body'); return f.payload })
      const prior = ops.captureToken()
      const reviews = f.transport.management.mock.calls.length
      const before = f.memory.state.calls.length
      expect(activeOperationFrame()).toBeUndefined()
      expect(ops.activeCallCount()).toBe(0)
      mark('dispatch')
      const denial = handlers.guard(exec)
      mark('prepared')
      let result = denial ?? 'ok'
      if (!denial) {
        try {
          if (await handlers.execute(exec, body) !== f.payload) result = 'unexpected-result'
        } catch (error) {
          result = error instanceof Error ? error.message : 'unknown'
        }
      }
      mark('returned')
      expect(both.map(s => must(root.rootOriginOf(f.ctx, s.id)))).toEqual(origins)
      expect(f.ctx.get('settings') === settings).toBe(true)
      expect(unwrap(f.ctx.get('multiRootOpsCompatibility')!) === unwrap(owner)).toBe(true)
      expect(owner.enabled).toBe(true)
      expect(owner.token === ops.captureToken()).toBe(true)
      expect(f.host.binding).toBe(binding)
      expect(f.composition.settings()).toBe(f.settings)
      expect(f.composition.disposed).toBe(false)
      expect(f.peer.connection).toBe(1)
      expect(f.state.guard).toBe(traced)
      expect(budget.signal.aborted).toBe(false)
      expect(activeOperationFrame()).toBeUndefined()
      expect(ops.activeCallCount()).toBe(0)
      const outcome = { result, calls: body.mock.calls.length, admissions: f.memory.state.calls.length - before,
        reviews: f.transport.management.mock.calls.length - reviews }
      results.push(outcome)
      observations.push({ label, ...outcome, changed: prior !== ops.captureToken(), records })
    }
    console.info('G2b3a-observed ' + JSON.stringify({ mode, sequence, observations }))
    expect(new Set(f.memory.state.calls.map(c => c.call)).size).toBe(3)
    expect(f.lifecycle.hold).toHaveBeenCalledTimes(3)
    expect(results).toEqual(Array.from(sequence, () => ({ result: 'ok', calls: 1, admissions: 1, reviews: 1 })))
  })

  it.each(['other live Session', 'same-name replacement', 'replacement then old object returns'] as const)(
    'keeps entered results bound to their Session during %s', async variant => {
      const f = await fixture(mode, { liveSettings: true, realSessions: true })
      const first = f.exec.agent.session as unknown as Session
      const make = (id: SessionId): Session => prepareTestSession(f.ctx.sessions, id, { meta: { cwd: first.header.cwd } })
      const enter = (session: Session) => {
        const leave = f.ctx.sessions.enter(session)
        onTestFinished(leave)
        f.ctx.sessions.announce(session)
        return leave
      }
      const other = make(SessionId(randomUUID()))
      enter(other)
      const initial = must(root.rootOriginOf(f.ctx, first.id))
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      f.body.mockImplementationOnce(async () => {
        entered.resolve()
        await finish.promise
        return f.payload
      })
      const ops = f.composition.ops
      const token = ops.captureToken()
      const runOther = async (session: typeof first) => {
        const origin = must(root.rootOriginOf(f.ctx, session.id))
        const call = asId(randomUUID())
        const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 30_000 }
        const invocation = { ...f.invocation, call, origin }
        const exec = { ...f.exec, agent: { session }, callId: call, rootCallId: call, token: Symbol('independent'), signal: budget.signal }
        const handlers = dispatchHandlers(f.host, {
          ...f.port, resolve: raw => ok({ ...must(f.port.resolve(raw)), invocation, budget }),
        }, f.route)
        const body = vi.fn(async () => ({ active: ops.activeCallCount() }))
        expect(handlers.guard(exec)).toBeUndefined()
        expect(await handlers.execute(exec, body)).toEqual({ active: 2 })
        expect(body).toHaveBeenCalledOnce()
        expect(ops.activeCallCount()).toBe(1)
      }
      const firstResult = f.run().then(result => result, error => error.message)
      await entered.promise
      try {
        expect(ops.activeCallCount()).toBe(1)
        await runOther(other)
        if (variant !== 'other live Session') {
          expect(() => f.ctx.sessions.enter(first)).toThrow()
          f.leaveFirst!()
          expect(f.ctx.sessions.get(first.id)).toBeUndefined()
          expect(f.transport.unbindOrigin).toHaveBeenCalledOnce()
          expect(f.transport.unbindOrigin.mock.calls[0]![0].epoch).toBe(initial.epoch)
          const replacement = make(first.id)
          const leave = enter(replacement)
          const next = must(root.rootOriginOf(f.ctx, first.id))
          expect(next.epoch).not.toBe(initial.epoch)
          await runOther(replacement)
          if (variant === 'replacement then old object returns') {
            leave()
            enter(first)
            expect(f.transport.unbindOrigin).toHaveBeenCalledTimes(2)
            expect([next.epoch, initial.epoch]).not.toContain(must(root.rootOriginOf(f.ctx, first.id)).epoch)
          }
          expect(root.resolveRootLiveSession(f.ctx, initial)).toMatchObject({ error: { code: 'session-stale' } })
        }
      } finally {
        finish.resolve()
        await firstResult
      }
      expect(ops.captureToken()).toBe(token)
      expect(f.body).toHaveBeenCalledOnce()
      expect(f.memory.state.calls).toHaveLength(variant === 'other live Session' ? 2 : 3)
      expect(ops.activeCallCount()).toBe(0)
      if (variant === 'other live Session') expect(await firstResult).toBe(f.payload)
      else expect(await firstResult).toBe('session-stale')
    })

  it('keeps concurrent full identities separate and never revives a replaced call or its old activity', async () => {
    const f = await fixture(mode, { liveSettings: true })
    const ops = f.composition.ops
    const a = featureScope({ mode, session: 'A', sessionEpoch: 'first' })
    const b = featureScope({ mode, session: 'B', sessionEpoch: 'independent' })
    const next = featureScope({ mode, session: 'A', sessionEpoch: 'next' })
    const enter = (scope: typeof a) => must(ops.enterCall({ scope, origin: scope.origin,
      tool: 'write', trustedDispatch: true, capabilityProven: true, protectionReady: true }))
    const old = enter(a)
    const independent = enter(b)
    const token = ops.captureToken()
    expect(old.token).toBe(independent.token)
    expect(old.scopeIdentity).not.toBe(independent.scopeIdentity)
    expect(ops.beforeResultStore(old, b).ok).toBe(false)
    expect(ops.beforeResultStore(independent, a).ok).toBe(false)
    expect(ops.beforeResultStore(old, a).ok).toBe(true)
    const current = enter(next)
    expect(ops.activeCallCount()).toBe(3)
    const activity = (origin: typeof a.origin, scope: typeof a) => ops.observeActivity({
      origin, scope, token, trustedDispatch: true, activityId: 'same-activity-name',
      fingerprint: asHash('fingerprint'), snapshotDigest: asHash('snapshot'),
      liveEvidence: true, complete: true, result: f.payload,
    })
    expect(activity(a.origin, a).observation.eligible).toBe(false)
    expect(activity(a.origin, next).observation.eligible).toBe(false)
    expect(activity(a.origin, b).observation.eligible).toBe(false)
    expect(activity(b.origin, b).observation.eligible).toBe(true)
    expect(activity(next.origin, next).observation.eligible).toBe(true)
    expect(activity(a.origin, b).result).toBe(f.payload)
    expect(ops.beforeResultStore(old, next).ok).toBe(false)
    expect(ops.beforeResultStore(old, a)).toMatchObject({ ok: false, error: { code: 'ops-generation-stale' } })
    expect(ops.beforeResultStore(old).ok).toBe(false)
    expect(ops.beforeResultStore(independent, b).ok).toBe(true)
    expect(ops.beforeResultStore(current, next).ok).toBe(true)
    expect(ops.captureToken()).toBe(token)
    for (const call of [current, independent, old]) ops.completeCall(call)
    expect(ops.activeCallCount()).toBe(0)
    expect(ops.beforeResultStore(old, a)).toMatchObject({ ok: false, error: { code: 'ops-generation-stale' } })
  })

  it('refuses mismatched guard and activity origins without consuming a valid call or changing its result', async () => {
    const f = await fixture(mode, { liveSettings: true })
    const ops = f.composition.ops
    const a = featureScope({ mode, session: 'A', sessionEpoch: 'first' })
    const b = featureScope({ mode, session: 'B', sessionEpoch: 'second' })
    const input = { scope: a, origin: a.origin, trustedDispatch: true, tool: 'write' }
    const handle = must(ops.enterCall(input))
    const token = ops.captureToken()
    const item = { token, activityId: 'fixture', complete: true, liveEvidence: true, result: f.payload,
      fingerprint: asHash('fingerprint'), snapshotDigest: asHash('snapshot') }
    for (const scope of [b, { ...a, origin: b.origin }, { ...a, sessionEpoch: b.sessionEpoch }]) {
      const activity = ops.observeActivity({ ...item, origin: a.origin, scope })
      expect(activity.result).toBe(f.payload)
      expect(activity.observation.eligible).toBe(false)
      expect(ops.guardBeforeBody({ ...input, scope }).allowed).toBe(false)
      expect(ops.beforeResultStore(handle, scope).ok).toBe(false)
    }
    expect(ops.observeActivity({ ...item, scope: a, liveEvidence: false }).observation.eligible).toBe(false)
    expect(ops.captureToken()).toBe(token)
    expect(ops.beforeResultStore(handle, a).ok).toBe(true)
    ops.completeCall(handle)
  })

  it.each(['mode', 'sessionMode', 'opsGeneration', 'hostRun', 'settings', 'close'] as const)(
    'does not retain protection after a real %s change', async variant => {
      const f = await fixture(mode)
      const ops = f.composition.ops
      const first = featureScope({ mode })
      const initial = must(ops.enterCall({ scope: first, trustedDispatch: true, tool: 'write' }))
      const token = ops.captureToken()
      switch (variant) {
        case 'mode': ops.guardBeforeBody({ scope: { ...first, mode: mode === 'native' ? 'enhanced' : 'native' }, trustedDispatch: true }); break
        case 'sessionMode': ops.guardBeforeBody({ scope: { ...first, sessionMode: 'danger-full-access' }, trustedDispatch: true }); break
        case 'opsGeneration': ops.guardBeforeBody({ scope: { ...first, opsGeneration: 'changed' }, trustedDispatch: true }); break
        case 'hostRun': ops.guardBeforeBody({ scope: featureScope({ mode, hostRun: 'other-host' }), trustedDispatch: true }); break
        case 'settings': ops.setEnabled(false); ops.setEnabled(true); break
        case 'close': ops.close(); break
      }
      expect(ops.captureToken()).not.toBe(token)
      expect(ops.activeCallCount()).toBe(1)
      expect(ops.checkReviewToken(token).ok).toBe(false)
      expect(ops.checkToken(token).ok).toBe(false)
      expect(ops.beforeResultStore(initial, first).ok).toBe(false)
      ops.completeCall(initial)
      expect(ops.activeCallCount()).toBe(0)
    })

  it.each([true, false])('does not take ownership of a shared service reporting availability %s on unrelated preferences', async available => {
    const f = await fixture(mode, { liveSettings: true, available })
    const token = f.composition.ops.captureToken()
    expect(token).toBeDefined()
    const saved = must(await f.composition.protectedRequest({ op: 'settings.apply', body: {
      baseVersion: f.settings.version, values: { instructionsBudget: 8192 },
    } }))
    expect(saved).toMatchObject({ view: { version: '2' } })
    expect(f.composition.settings().values.instructionsBudget).toBe(8192)
    expect(f.composition.ops.captureToken()).toBe(token)
    f.update!(false)
    expect(f.composition.ops.captureToken()).toBeUndefined()
    f.update!(true)
    expect(f.composition.ops.captureToken()).not.toBe(token)
    await f.settingsService!.dispose()
    expect(f.composition.ops.isEnabled()).toBe(false)
  })

  it.each([true, false])('preserves a live config change during rollback with shared availability %s', async available => {
    const f = await fixture(mode, { liveSettings: true, available })
    const token = f.composition.ops.captureToken()
    let replacement: unknown
    const save = vi.spyOn(f.composition.review, 'applySettings').mockImplementationOnce(async () => {
      f.update!(false)
      f.update!(true)
      replacement = f.composition.ops.captureToken()
      return fail('storage-failed', 'preference not saved')
    })
    expect(await f.composition.protectedRequest({ op: 'settings.apply', body: {
      baseVersion: f.settings.version, values: { instructionsBudget: 1024 },
    } })).toMatchObject({ ok: false, error: { code: 'storage-failed' } })
    expect(save).toHaveBeenCalledTimes(2)
    expect(f.composition.settings()).toBe(f.settings)
    expect(replacement).toBeDefined()
    expect(replacement).not.toBe(token)
    expect(f.composition.ops.captureToken()).toBe(replacement)
  })

  it.each([[true, true], [true, false], [false, true], [false, false]] as const)(
    'does not infer a config writer from shared availability %s on an explicit OPS patch of %s', async (available, value) => {
      const f = await fixture(mode, { liveSettings: true, available })
      const before = f.composition.settings()
      const token = f.composition.ops.captureToken()
      const patch = (baseVersion: string, opsCompatibility: unknown) => f.composition.protectedRequest({
        op: 'settings.apply', body: { baseVersion, values: { opsCompatibility, instructionsBudget: 600 } },
      })
      expect(await patch('0', value)).toMatchObject({ ok: false, error: { code: 'SETTINGS_CONFLICT' } })
      expect(await patch(before.version, 'true')).toMatchObject({ ok: false, error: { code: 'invalid-arguments' } })
      expect(await patch(before.version, value)).toMatchObject({ ok: false, error: { code: 'ops-settings-unavailable' } })
      expect(await f.composition.protectedRequest({ op: 'settings.apply', body: {
        baseVersion: before.version, values: { instructionsBudget: 600, opsCompatibility: value },
      } })).toMatchObject({ ok: false, error: { code: 'ops-settings-unavailable' } })
      expect(f.composition.settings()).toBe(before)
      expect(f.composition.ops.captureToken()).toBe(token)
      expect(await f.composition.applySettings({ ...before, values: { ...before.values, opsCompatibility: true } }))
        .toMatchObject({ ok: false, error: { code: 'ops-settings-unavailable' } })
      expect(f.composition.settings()).toBe(before)
      expect(f.composition.ops.captureToken()).toBe(token)
    })

  it('retains the C1 refusal when a second same-name object appears before disposal', async () => {
    const f = await fixture(mode, { liveSettings: true })
    expect(await f.run()).toBe(f.payload)
    f.replaceSession()
    const replacement = must(root.rootOriginOf(f.ctx, f.origin.session))
    expect(replacement.epoch).not.toBe(f.origin.epoch)
    expect(root.resolveRootLiveSession(f.ctx, replacement)).toMatchObject({ error: { code: 'session-stale' } })
    const invocation = { ...f.invocation, origin: replacement, call: asId(randomUUID()) }
    expect(await f.authority.admit(invocation, f.budget)).toMatchObject({ error: { code: 'session-stale' } })
    expect(f.transport.unbindOrigin).not.toHaveBeenCalled()
    expect(f.memory.state.calls).toHaveLength(1)
    expect(f.body).toHaveBeenCalledOnce()
  })

  it('retires only the bound Session when its next epoch first appears at the result check', async () => {
    const f = await fixture(mode, { liveSettings: true })
    const ops = f.composition.ops
    const a = featureScope({ mode, session: 'A', sessionEpoch: 'first' })
    const next = featureScope({ mode, session: 'A', sessionEpoch: 'next' })
    const b = featureScope({ mode, session: 'B', sessionEpoch: 'independent' })
    const enter = (scope: typeof a) => must(ops.enterCall({ scope, origin: scope.origin,
      trustedDispatch: true, tool: 'write', capabilityProven: true, protectionReady: true }))
    const original = enter(a)
    const sibling = enter(a)
    const independent = enter(b)
    const token = ops.captureToken()
    const stale = { ok: false, error: { code: 'ops-generation-stale' } }

    expect(ops.beforeResultStore({ ...original }, next)).toMatchObject(stale)
    expect(ops.beforeResultStore(independent, next)).toMatchObject(stale)
    expect(ops.beforeResultStore(original, { ...next, origin: a.origin })).toMatchObject(stale)
    expect(ops.beforeResultStore(original, a).ok).toBe(true)
    expect(ops.beforeResultStore(sibling, a).ok).toBe(true)
    expect(ops.beforeResultStore(independent, b).ok).toBe(true)
    expect(ops.beforeResultStore(original, next)).toMatchObject(stale)
    expect(ops.beforeResultStore(independent, b).ok).toBe(true)
    expect.soft(ops.beforeResultStore(original, a)).toMatchObject(stale)
    expect.soft(ops.beforeResultStore(sibling)).toMatchObject(stale)
    expect.soft(ops.beforeResultStore(original)).toMatchObject(stale)
    expect(ops.captureToken()).toBe(token)
    expect(ops.activeCallCount()).toBe(3)
    for (const handle of [original, independent, sibling]) ops.completeCall(handle)
    expect(ops.activeCallCount()).toBe(0)
  })
})
