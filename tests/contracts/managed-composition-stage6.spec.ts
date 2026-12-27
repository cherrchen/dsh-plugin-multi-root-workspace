/** Development-only Authority port replies. No installation, ticket or capability evidence. */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Context, symbols } from '@deepseek-ai/cordis'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import {
  fail, ok, type ExecutionProjection, type ManagementView, type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createManagedHost, mountManagedDispatch, type DispatchBinding, type DispatchPort,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  createManagedFeatureGate, requireFeatureAdmission, type FeatureGateHost,
} from '../../packages/distribution/src/internal/feature-gate.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import * as installed from '../../src/production/installed-authority.ts'
import {
  createRootAuthorityFacade, createRootFeatureGate, managedDisplayAccess, managedSessionOrigin, readInstalledRoots,
  resolveRootLiveSession, rootOriginOf, rootRootsView,
} from '../../src/production/root-gate.ts'
import { createSessionRegistration } from '../../src/production/registration.ts'
import { getProductionRuntime } from '../../src/production/runtime.ts'
import { MultiRootScopeService } from '../../src/scope.ts'
import { asU64 } from '../support/application-memory.ts'
import { asHash, asId, asStoreId, createTestAuthority, testBudget, testInvocation } from '../support/execution-fixtures.ts'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { mountDshNativeWorld, startLifecycleAuthority } from '../support/lifecycle-fixtures.ts'
import { detachedSession } from '../support/session.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'

afterEach(() => { vi.restoreAllMocks() })

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

type Mode = 'native' | 'enhanced'

/**
 * Projection tests stub sessions, sandboxPolicy, installedAuthority, the private transport
 * and the lifecycle guard's registration and check callbacks. The separate dispatch test
 * uses the real DSH tool guard and Cordis tools/execute waterfall.
 */
async function projections(mode: Mode, capped = false) {
  const fixture = createFixtureWorkspace('managed-projections')
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { fixture.dispose() }
  })
  const { workspace, outside } = fixture
  let session = { id: asId(randomUUID()), header: { cwd: workspace } }
  const replaceSession = () => { session = { ...session, header: { ...session.header } } }
  const peer = { id: asId(randomUUID()), header: { cwd: join(fixture.base, 'peer') } }
  mkdirSync(peer.header.cwd, { mode: 0o700 })
  const policy = { mode: 'workspace-write', workspaceRoot: workspace }
  ctx.provide('sessions', { get: (id: string) => id === session.id ? session : id === peer.id ? peer : undefined } as never)
  ctx.provide('sandboxPolicy', { resolve: (input: { session: unknown }) =>
    input.session === peer ? { ...policy, workspaceRoot: peer.header.cwd } : policy } as never)
  await ctx.plugin(MultiRootScopeService, capped ? { toolAccess: { write: 'read-only' } } : {})
  const identity = productionIdentity(ctx)
  const ref = must(rootOriginOf(ctx, session.id))
  const live = must(resolveRootLiveSession(ctx, ref))
  const origin = managedSessionOrigin(ctx, live)
  const member = asId(randomUUID())
  const incarnation = asId(randomUUID())
  const budget = testBudget()
  const invocation = testInvocation({ origin: ref, targets: [{ member, components: ['file'] }] })
  const admission = must(await createTestAuthority().authority.admit(invocation, budget))
  const stamp = { ...admission.stamps[0]!, incarnations: [incarnation] }
  const display: ManagementView = {
    kind: 'management', key: { ...origin.key }, version: { ...stamp },
    rows: [{
      member: { id: member, alias: 'extra', access: 'read-write', state: 'available' },
      incarnation, path: outside, restoreRequired: false, addedAt: '2026-01-01T00:00:00.000Z', skillsEnabled: false,
    }],
  }
  const execution: ExecutionProjection = {
    kind: 'execution', origin, invocation, mode, binding: asHash('binding'), capabilities: asHash('capabilities'),
    admission: { ...admission, stamps: [stamp] },
    rows: [{
      member, incarnation, canonical: outside, access: 'read-write', state: 'available',
      grantEpoch: asU64('1'), availabilityEpoch: asU64('1'),
    }],
  }
  const transport = {
    generation: identity.generation,
    register: vi.fn(async ({ version }: { version: string }) => ok(asU64(String(BigInt(version) + 1n)))),
    bindOrigin: vi.fn(async () => ok(true)),
    management: vi.fn(async () => ok(display)),
    admitExecution: vi.fn(async () => ok(execution)),
    admit: vi.fn(async () => ok({ ...admission, rights: [] })),
  }
  const host = {
    profile: identity.profile, generation: identity.generation, facade: transport, connected: true, businessReady: true, connection: 1,
    captureConnection() {
      const initial = this.connection
      return () => this.connection === initial
    },
  }
  const startup = {
    launch: { enhanced: mode === 'enhanced' ? {} : undefined }, identity, host, limit: 16, retired: false,
    policyCurrent: () => true,
  }
  vi.spyOn(installed, 'installedAuthority').mockImplementation(root => root === ctx ? startup as never : undefined)
  const guard = {
    hold: vi.fn(async () => ok(asU64('1'))),
    check: vi.fn((): Result<true> => ok(true)),
  }
  const facade = createRootAuthorityFacade(ctx, guard)
  const view = (primaryRoot = workspace) => rootRootsView(ctx, {
    run: ref.hostRun, session: live.hostSession, sessionEpoch: ref.epoch, primaryRoot,
    requestSeq: 1, incarnation: asId(randomUUID()),
  })
  return {
    peer: must(rootOriginOf(ctx, peer.id)),
    ctx, startup, display, execution, transport, host, guard, facade, view, policy, outside, origin, budget, invocation, stamp, replaceSession,
  }
}

/** Real per-Key registration state, with simulated acknowledgements and display offers. */
function displayController(f: Awaited<ReturnType<typeof projections>>) {
  const offer = vi.fn(() => true)
  const mode = f.execution.mode
  const managed = {
    binding: {
      hostRun: f.origin.hostRun, authorityGeneration: f.host.generation, profile: f.host.profile, install: asHash('install'),
      compositionHash: f.stamp.composition, compositionEpoch: f.stamp.compositionEpoch, capabilityEpoch: f.stamp.capabilityEpoch,
    },
    enhanced: mode === 'enhanced' ? {} : undefined,
    currentState: () => ({ verified: { enabled: [] } }),
    precheck: () => ok({ effective: mode }),
  }
  const registration = createSessionRegistration(f.ctx, f.host as never, managed as never)
  Object.assign(f.startup, {
    management: { host: managed, canOfferWrite: offer },
    currentRegistration: registration.current,
  })
  return { offer, registration, managed }
}

/** Simulate only the obligation to deny. No Host receives a ticket, Need or approval. */
async function restrictedGates(mode: Mode) {
  const f = await projections(mode)
  const { offer, registration, managed } = displayController(f)
  const origin = f.invocation.origin
  must(await registration.register(origin, f.budget))
  const runManaged = vi.fn(async () => fail('operation-failed', 'unexpected managed execution'))
  const host = Object.assign(managed, { runManaged }) as unknown as FeatureGateHost
  const precheck = vi.spyOn(host, 'precheck')
  const rootsView = vi.fn(async () => f.view())
  const sessions = () => [must(resolveRootLiveSession(f.ctx, origin)).hostSession]
  const options = { host, rootsView, sessions }
  const root = createRootFeatureGate(f.ctx)
  const composition = createManagedFeatureGate(options)
  Object.assign(f.startup, { currentFeatures: () => ok(composition) })
  // Even a gate retained before this Host became restricted must refuse.
  requireFeatureAdmission(host)
  const request = { origin, operation: 'files.local.list', kind: 'read', tool: 'write' }
  const body = vi.fn(async () => ok(true))
  return { f, offer, origin, root, composition, options, request, body, runManaged, precheck, rootsView }
}

describe.each(['native', 'enhanced'] as const)('%s managed projection boundary', mode => {
  it('never consults a compatibility Registry while installed features are unattached', async () => {
    const f = await projections(mode)
    const legacy = {
      available: true,
      snapshotView: vi.fn(async () => ({ roots: [], revision: 0, available: true })),
      withOperation: vi.fn(async () => fail('operation-failed', 'unexpected compatibility call')),
    }
    f.ctx.provide('multiRootRegistry', legacy as never)
    const gate = createRootFeatureGate(f.ctx)
    const body = vi.fn(async () => ok(true))
    const probe = await gate.probe(f.invocation.origin)
    const run = await gate.run({ origin: f.invocation.origin, operation: 'files.list', kind: 'read' }, f.budget, body)
    expect(legacy.snapshotView).not.toHaveBeenCalled()
    expect(legacy.withOperation).not.toHaveBeenCalled()
    expect(body).not.toHaveBeenCalled()
    expect(probe).toMatchObject({ ok: false, error: { code: 'authority-unavailable' } })
    expect(run).toMatchObject({ ok: false, error: { code: 'authority-unavailable' } })
  })

  it.each(['root', 'composition'] as const)('blocks %s probe before projecting a management row into a feature scope', async entry => {
    const gates = await restrictedGates(mode)
    const { f, origin, rootsView, runManaged, offer } = gates
    expect(must(await f.view()).rows[0]?.effectiveAccess).toBe('read-write')
    expect(await gates[entry].probe(origin)).toMatchObject({ ok: false, error: {
      code: 'admission-required', contract: 'TGT-LOCAL-AUTH', scope: 'operation',
    } })
    expect(rootsView).not.toHaveBeenCalled()
    expect(f.transport.management).toHaveBeenCalledTimes(1)
    expect(offer).toHaveBeenCalledTimes(1)
    expect(f.transport.register).toHaveBeenCalledTimes(1)
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    expect(f.transport.admit).not.toHaveBeenCalled()
    expect(runManaged).not.toHaveBeenCalled()
  })

  it.each(['root', 'composition'] as const)('blocks %s run without an operation Need before admission or body', async entry => {
    const gates = await restrictedGates(mode)
    const { f, request, body, rootsView, runManaged } = gates
    expect(await gates[entry].run(request, f.budget, body)).toMatchObject({
      ok: false, error: { code: 'capability-condition-unavailable' },
    })
    expect(rootsView).not.toHaveBeenCalled()
    expect(f.transport.bindOrigin).not.toHaveBeenCalled()
    expect(f.transport.management).not.toHaveBeenCalled()
    expect(f.transport.register).toHaveBeenCalledTimes(1)
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    expect(f.transport.admit).not.toHaveBeenCalled()
    expect(runManaged).not.toHaveBeenCalled()
    expect(body).not.toHaveBeenCalled()
  })

  it('preserves the first refusal on both restricted gates and isolates a separate Host', async () => {
    const { f, root, composition, origin, options, precheck, rootsView, body, request, runManaged } = await restrictedGates(mode)
    for (const gate of [root, composition, createManagedFeatureGate(options)]) {
      precheck.mockReturnValue(fail('authority-unavailable', 'not connected'))
      expect(await gate.probe(origin)).toMatchObject({ ok: false, error: { code: 'authority-unavailable' } })
      expect(await gate.run(request, f.budget, body)).toMatchObject({ ok: false, error: { code: 'authority-unavailable' } })
      precheck.mockReturnValue(ok({ effective: mode } as never))
      const stale = { ...origin, epoch: asId(randomUUID()) }
      expect(await gate.probe(stale)).toMatchObject({ ok: false, error: { code: 'session-stale' } })
      expect(await gate.run({ ...request, origin: stale }, f.budget, body)).toMatchObject({
        ok: false, error: { code: 'session-stale' },
      })
      expect(await gate.run(request, { ...f.budget, signal: AbortSignal.abort() }, body)).toMatchObject({
        ok: false, error: { code: 'cancelled' },
      })
      expect(await gate.probe(origin)).toMatchObject({ ok: false, error: { code: 'admission-required' } })
    }
    expect(rootsView).not.toHaveBeenCalled()
    expect(runManaged).not.toHaveBeenCalled()
    expect(body).not.toHaveBeenCalled()
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    const ordinary = await projections(mode)
    const separate = displayController(ordinary)
    const ref = ordinary.invocation.origin
    const other = createManagedFeatureGate({
      host: separate.managed as never,
      sessions: () => [must(resolveRootLiveSession(ordinary.ctx, ref)).hostSession],
      rootsView: async () => ordinary.view(),
    })
    expect(must(await other.probe(ref)).origin).toEqual(ref)
    expect(ordinary.transport.management).toHaveBeenCalledTimes(1)
    expect(ordinary.transport.admitExecution).not.toHaveBeenCalled()
  })

  it.each(['absent', 'wrong version'] as const)('does not treat a different Key’s run version as a live grant domain (%s)', async state => {
    const f = await projections(mode)
    const { offer, registration } = displayController(f)
    expect(must(await registration.register(f.peer, f.budget))).toBe('1')
    if (state === 'wrong version') expect(must(await registration.register(f.invocation.origin, f.budget))).toBe('2')
    // An unregistered Key may carry the run version of the other Key.
    expect(f.display.version.registration).toBe('1')
    expect(must(await f.view()).rows[0]).toMatchObject({ access: 'read-write', effectiveAccess: 'unavailable' })
    expect(offer).not.toHaveBeenCalled()
    expect(f.transport.register).toHaveBeenCalledTimes(state === 'absent' ? 1 : 2)
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
  })

  it.each(['connection', 'session', 'key', 'copy'] as const)('withholds a display offer on %s drift before consumption', async change => {
    const f = await projections(mode)
    const { offer, registration } = displayController(f)
    let origin = f.invocation.origin
    must(await registration.register(origin, f.budget))
    let view = must(await readInstalledRoots(f.ctx, origin, f.budget, 'management'))
    if (change === 'connection') f.host.connection++
    if (change === 'session') {
      f.replaceSession()
      origin = must(rootOriginOf(f.ctx, origin.session))
    }
    if (change === 'key') view.key = { ...view.key, primarySpelling: f.outside }
    if (change === 'copy') view = structuredClone(view)
    expect(managedDisplayAccess(f.ctx, origin, view)).toEqual(['unavailable'])
    expect(offer).not.toHaveBeenCalled()
    expect(f.transport.register).toHaveBeenCalledTimes(1)
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
  })

  it('shows write availability only from the current management controller and grant', async () => {
    const f = await projections(mode)
    const { offer, registration } = displayController(f)
    expect(must(await registration.register(f.invocation.origin, f.budget))).toBe('1')
    // Advancing the run for a different Key does not invalidate the original domain version.
    expect(must(await registration.register(f.peer, f.budget))).toBe('2')
    const view = must(await f.view())
    expect(view.rows[0]?.effectiveAccess).toBe('read-write')
    expect(view.writableRoots).toEqual([])
    expect(offer).toHaveBeenCalledWith(f.origin.session)
    f.display.rows[0]!.restoreRequired = true
    expect(must(await f.view()).rows[0]?.effectiveAccess).toBe('unavailable')
    f.display.rows[0]!.restoreRequired = false
    offer.mockReturnValue(false)
    expect(must(await f.view()).rows[0]?.effectiveAccess).toBe('unavailable')
    offer.mockReturnValue(true)
    f.display.version.capabilityEpoch = asU64('2')
    expect(must(await f.view()).rows[0]?.effectiveAccess).toBe('unavailable')
    f.display.version.capabilityEpoch = f.stamp.capabilityEpoch
    for (const access of ['inherit', 'read-only'] as const) {
      f.display.rows[0]!.member.access = access
      expect(must(await f.view()).rows[0]).toMatchObject({ access, effectiveAccess: 'unavailable' })
    }
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
  })

  it.each(['profile', 'facade'] as const)('discards a management reply after the %s is replaced', async change => {
    const f = await projections(mode)
    f.transport.management.mockImplementationOnce(async () => {
      if (change === 'profile') f.host.profile = { ...f.host.profile, bindingEpoch: asU64('2') }
      else f.host.facade = { ...f.transport }
      return ok(f.display)
    })
    expect(await f.view()).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
  })

  it.each(['profile', 'call'] as const)('refuses an execution projection with a different %s', async field => {
    const f = await projections(mode)
    f.transport.admitExecution.mockImplementationOnce(async () => {
      if (field === 'profile') f.host.profile = { ...f.host.profile, bindingEpoch: asU64('2') }
      else f.execution.admission.call = asId(randomUUID())
      return ok(f.execution)
    })
    expect(await f.facade.admit(f.invocation, f.budget)).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
  })

  it.each(['register', 'bind', 'reply', 'consume'] as const)('rechecks installed protection at %s', async step => {
    const f = await projections(mode)
    const expire = () => { f.startup.policyCurrent = () => false }
    if (step === 'register') f.guard.hold.mockImplementationOnce(async () => {
      expire()
      return ok(asU64('1'))
    })
    if (step === 'bind') f.transport.bindOrigin.mockImplementationOnce(async () => {
      expire()
      return ok(true)
    })
    if (step === 'reply') f.transport.admitExecution.mockImplementationOnce(async () => {
      expire()
      return ok(f.execution)
    })
    const result = await f.facade.admit(f.invocation, f.budget)
    const denied = { ok: false, error: { code: 'authority-unavailable' } }
    if (step === 'consume') {
      expire()
      expect(f.facade.resolveScope({ invocation: f.invocation, admission: must(result) })).toMatchObject(denied)
    } else expect(result).toMatchObject(denied)
    expect(f.transport.bindOrigin).toHaveBeenCalledTimes(step === 'register' ? 0 : 1)
    expect(f.transport.admitExecution).toHaveBeenCalledTimes(step === 'register' || step === 'bind' ? 0 : 1)
  })

  it.each(['connection', 'call'] as const)('rejects an unrelated SSH admission after a %s change', async change => {
    const f = await projections(mode)
    const invocation = {
      ...f.invocation, tool: 'remote_bash', kind: 'execute', targets: [],
      env: { kind: 'ssh' as const, environment: asId(randomUUID()), binding: asHash('binding'), deployment: asId(randomUUID()) },
    }
    f.transport.admit.mockImplementationOnce(async () => {
      if (change === 'connection') f.host.connection++
      return ok({ ...f.execution.admission, call: change === 'call' ? asId(randomUUID()) : invocation.call, rights: [] })
    })
    expect(await f.facade.admit(invocation, f.budget)).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
    expect(f.transport.admit).toHaveBeenCalledTimes(1)
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
  })

  it('derives the display key from the session and never promotes membership into an execution right', async () => {
    const f = await projections(mode)
    expect(await f.view(f.outside)).toMatchObject({ ok: false, error: { code: 'session-stale' } })
    expect(f.transport.bindOrigin).not.toHaveBeenCalled()
    const view = must(await f.view())
    expect(view).toMatchObject({
      mode, key: f.origin.key, rows: [{ id: f.execution.rows[0]!.member, path: f.outside }], writableRoots: [],
    })
    expect(f.transport.bindOrigin).toHaveBeenCalledWith(f.origin, expect.anything())
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    const unguarded = createRootAuthorityFacade(f.ctx)
    expect(await unguarded.admit(f.invocation, f.budget)).toMatchObject({ ok: false, error: { code: 'authority-unavailable' } })
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    const admission = must(await f.facade.admit(f.invocation, f.budget))
    const input = { invocation: f.invocation, admission }
    expect(must(f.facade.resolveScope(input))).toMatchObject({
      mode, key: f.origin.key, writableRoots: [f.outside], dispatchCallId: f.invocation.call,
    })
    expect(f.facade.resolveScope(input)).toMatchObject({ ok: false, error: { code: 'stale-authorization' } })
    expect(f.guard.hold).toHaveBeenCalledWith(f.invocation.origin, f.budget)
    expect(f.transport.admitExecution).toHaveBeenCalledTimes(1)
  })

  it('refuses a projected write under the live tool cap, preserving the stored membership', async () => {
    const f = await projections(mode, true)
    const admission = must(await f.facade.admit(f.invocation, f.budget))
    expect(f.facade.resolveScope({ invocation: f.invocation, admission })).toMatchObject({
      ok: false, error: { code: 'admission-denied' },
    })
    expect(must(await f.view()).rows[0]).toMatchObject({ access: 'read-write' })
  })

  it.each(['connection', 'store', 'generation', 'run'] as const)('discards a management reply after a %s mismatch', async field => {
    const f = await projections(mode)
    f.transport.management.mockImplementationOnce(async () => {
      if (field === 'connection') f.host.connection++
      if (field === 'store') f.display.key = { ...f.display.key, store: asStoreId('another-store') }
      if (field === 'generation') f.display.version.gen = asU64('2')
      if (field === 'run') f.display.version.hostRun = asId(randomUUID())
      return ok(f.display)
    })
    expect(await f.view()).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
    expect(f.transport.management).toHaveBeenCalledTimes(1)
  })

  it.each(['connection', 'mode', 'registration', 'generation', 'run'] as const)('discards an execution reply after a %s mismatch', async field => {
    const f = await projections(mode)
    f.transport.admitExecution.mockImplementationOnce(async () => {
      if (field === 'connection') f.host.connection++
      if (field === 'mode') f.execution.mode = mode === 'native' ? 'enhanced' : 'native'
      if (field === 'registration') f.stamp.registration = asU64('2')
      if (field === 'generation') f.stamp.gen = asU64('2')
      if (field === 'run') f.stamp.hostRun = asId(randomUUID())
      return ok(f.execution)
    })
    expect(await f.facade.admit(f.invocation, f.budget)).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
    expect(f.transport.admitExecution).toHaveBeenCalledTimes(1)
  })

  it.each(['management', 'execution'] as const)('discards a %s reply if a new Session reuses the ID and cwd', async phase => {
    const f = await projections(mode)
    const stale = { ok: false, error: { code: 'session-stale' } }
    if (phase === 'management') {
      f.transport.management.mockImplementationOnce(async () => {
        f.replaceSession()
        return ok(f.display)
      })
      expect(await f.view()).toMatchObject(stale)
      expect(f.transport.management).toHaveBeenCalledTimes(1)
    } else {
      f.transport.admitExecution.mockImplementationOnce(async () => {
        f.replaceSession()
        return ok(f.execution)
      })
      expect(await f.facade.admit(f.invocation, f.budget)).toMatchObject(stale)
      expect(f.transport.admitExecution).toHaveBeenCalledTimes(1)
    }
    expect(must(rootOriginOf(f.ctx, f.origin.session)).epoch).not.toBe(f.origin.epoch)
  })

  it('rejects the old connection before binding if registration races a reconnect', async () => {
    const f = await projections(mode)
    f.guard.hold.mockImplementationOnce(async () => {
      f.host.connection++
      return ok(asU64('1'))
    })
    expect(await f.facade.admit(f.invocation, f.budget)).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
    expect(f.transport.bindOrigin).not.toHaveBeenCalled()
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
  })

  it.each([
    ['delay', 'stale-authorization'], ['connection', 'authority-changed'], ['timeout', 'timeout'],
    ['policy', 'session-stale'], ['guard', 'invalid-composition'],
  ] as const)('rechecks %s before consuming the original scope', async (change, code) => {
    const f = await projections(mode)
    const admission = must(await f.facade.admit(f.invocation, f.budget))
    if (change === 'delay') await Promise.resolve()
    if (change === 'connection') f.host.connection++
    if (change === 'timeout') f.budget.deadlineMonoMs = 0
    if (change === 'policy') f.policy.mode = 'read-only'
    if (change === 'guard') f.guard.check.mockReturnValueOnce(fail('invalid-composition', 'guard detached'))
    const input = { admission, invocation: f.invocation }
    expect(f.facade.resolveScope(input)).toMatchObject({ ok: false, error: { code } })
    expect(f.facade.resolveScope(input)).toMatchObject({ ok: false, error: { code: 'stale-authorization' } })
  })
})

// Real SQLite transport and DSH providers with a fixture startup and a
// display-only Session. No inherited approval, installed ticket or execution.
it('keeps the cached root gate closed without proof while reading the same SQLite Owner', async () => {
  const base = authorityFixtureDirectory('facade')
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const primary = join(base, 'primary')
  const endpointDirectory = join(base, 'ipc')
  mkdirSync(primary, { mode: 0o700 })
  mkdirSync(endpointDirectory, { mode: 0o700 })
  const world = await mountDshNativeWorld(primary, { withSession: false })
  onTestFinished(() => world.dispose())
  const { ctx } = world
  const cached = createRootFeatureGate(ctx)
  const identity = productionIdentity(ctx)
  const auth = await startLifecycleAuthority({
    primaryRoot: primary, endpointDirectory, root: join(base, 'state'),
    profileId: identity.profile.id, store: identity.store, run: identity.hostRun,
    anchor: identity.profile.anchor, bindingEpoch: identity.profile.bindingEpoch,
  })
  onTestFinished(() => auth.dispose())
  expect(auth.authorityHost.role).toBe('owner')
  const startup = {
    launch: { hostKind: 'web' }, identity, host: auth.authorityHost, limit: 16,
    retired: false, policyCurrent: () => true,
  }
  vi.spyOn(installed, 'installedAuthority').mockImplementation(root => root === ctx ? startup as never : undefined)
  const runtime = must(await getProductionRuntime(ctx))
  try {
    const id = SessionId(randomUUID())
    const session = detachedSession(id, [], { id, cwd: primary, version: SESSION_FORMAT_VERSION, createdAt: 0, isSeeded: false })
    ctx.provide('sessions', { get: (id: string) => id === session.id ? session : undefined } as never)
    const origin = must(runtime.originOf(session.id))
    const read = vi.spyOn(auth.facade, 'management')
    const execute = vi.spyOn(auth.facade, 'admitExecution')
    const view = must(await runtime.rootsView({
      run: origin.hostRun, session: { id: origin.session, header: { cwd: primary }, live: true, epoch: origin.epoch },
      sessionEpoch: origin.epoch, requestSeq: 1, incarnation: asId(randomUUID()), primaryRoot: primary,
    }))
    expect(view).toMatchObject({ key: auth.key, version: { hostRun: identity.hostRun, gen: auth.authorityHost.generation }, writableRoots: [] })
    const body = vi.fn(async () => ok(true))
    const denied = { ok: false, error: { code: 'capability-missing' } }
    expect(await cached.probe(origin)).toMatchObject(denied)
    expect(await runtime.gate.run({ origin, operation: 'files.local.list', kind: 'read' }, auth.budget, body)).toMatchObject(denied)
    expect(read).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
    expect(body).not.toHaveBeenCalled()
    expect(runtime.managedHost.currentState().ready).toBe(false)
  } finally { await runtime.dispose() }
})

const release = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')

it.runIf(release === '0.2.2-rc.5' || release === '0.2.3-alpha.4')(
  'keeps the real DSH guard and dispatch closed on missing evidence, loss of authority and provider replacement',
  async () => {
    const fixture = createFixtureWorkspace('managed-guard')
    onTestFinished(() => fixture.dispose())
    const world = await mountDshNativeWorld(fixture.workspace, { withSession: false })
    onTestFinished(() => world.dispose())
    const { ctx } = world
    const prompt = await ctx.plugin(SystemPrompt)
    onTestFinished(() => prompt.dispose())
    const tools = await ctx.plugin(Tools)
    onTestFinished(() => tools.dispose())
    const { profile, artifact, install } = productionIdentity(ctx)
    const live = { fs: world.fs, sandbox: world.sandbox, tools: Reflect.get(ctx.tools, symbols.original) ?? ctx.tools }
    const mandatory = ['identity.origin', 'composition.guard', 'authority.live', 'store.private', 'admission.ordered', 'dispatch.bound']
    let connected = true
    const host = must(createManagedHost({
      profile, artifact, install, mode: 'native', hostKind: 'web', providers: live,
      authorityConnected: true, role: 'follower', authorityLive: () => connected,
      budget: testBudget(), mandatoryCapabilities: mandatory,
    }))
    onTestFinished(() => host.dispose())
    const resolve = vi.fn(() => fail<never>('admission-denied', 'unexpected operation resolution'))
    // Resolve the actual Host services at the DSH anchor, as in the supervised binding.
    const hostRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
    const installedVersion = (name: string): string | undefined => {
      const pkg = hostRequire(name + '/package.json')
      return pkg.name === name && typeof pkg.version === 'string' ? pkg.version : undefined
    }
    const port: DispatchBinding = {
      hostContext: ctx as unknown as DispatchPort,
      services: () => live,
      installation: () => ({
        required: ['fs', 'sandbox', 'tools'], allowlist: [release!],
        versions: {
          fs: installedVersion('@deepseek-ai/dsh-fs-sandbox'), sandbox: installedVersion('@deepseek-ai/dsh-sandbox-local'),
          tools: installedVersion('@deepseek-ai/dsh-tools'),
        },
      }),
      native: { fs: SandboxedFileSystem, sandbox: LocalSandboxProvider },
      catalog: { schema: 1, contexts: [profile.id], definitions: [], rules: [], evidence: [] },
      context: profile.id, resolve,
    }
    expect(port.installation().versions).toEqual({ fs: release, sandbox: release, tools: release })
    const absent = mountManagedDispatch(host, { ...port, hostContext: { tools: {} } as DispatchPort })
    expect(absent).toMatchObject({ ok: false, error: { code: 'native-contract-unsupported' } })
    must(mountManagedDispatch(host, port))
    const body = vi.fn(async () => undefined)
    const waterfall = ctx.waterfall.bind(ctx) as (...args: unknown[]) => Promise<unknown>
    const denied = async (code: string) => {
      const exec = { name: 'write', callId: randomUUID() }
      const refusal: unknown = ctx.tools.checkGuards(exec as never)
      expect(typeof refusal === 'string' ? refusal : (refusal as { reason?: string })?.reason).toBe(code)
      await expect(waterfall('tools/execute', exec, body)).rejects.toThrow(code)
      expect(body).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
      expect(host.currentState()).toMatchObject({ ready: false, refusal: { code } })
    }
    expect(host.currentState().verified.missingMandatory).toEqual(mandatory)
    await denied('capability-missing')
    connected = false
    await denied('authority-unavailable')
    connected = true
    live.sandbox = {}
    await denied('invalid-composition')
    live.sandbox = world.sandbox
    await denied('invalid-composition')
    expect(mountManagedDispatch(host, port)).toMatchObject({ ok: false, error: { code: 'invalid-composition' } })
  },
)
