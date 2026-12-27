/** Development-only Authority port replies. No installation, ticket or capability evidence. */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Context, symbols } from '@deepseek-ai/cordis'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import {
  fail, ok, type ExecutionProjection, type ManagementView, type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createManagedHost, mountManagedDispatch, type DispatchBinding, type DispatchPort,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import * as installed from '../../src/production/installed-authority.ts'
import {
  createRootAuthorityFacade, managedSessionOrigin, resolveRootLiveSession, rootOriginOf, rootRootsView,
} from '../../src/production/root-gate.ts'
import { MultiRootScopeService } from '../../src/scope.ts'
import { asU64 } from '../support/application-memory.ts'
import { asHash, asId, asStoreId, createTestAuthority, testBudget, testInvocation } from '../support/execution-fixtures.ts'
import { mountDshNativeWorld } from '../support/lifecycle-fixtures.ts'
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
  const policy = { mode: 'workspace-write', workspaceRoot: workspace }
  ctx.provide('sessions', { get: (id: string) => id === session.id ? session : undefined } as never)
  ctx.provide('sandboxPolicy', { resolve: () => policy } as never)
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
    bindOrigin: vi.fn(async () => ok(true)),
    management: vi.fn(async () => ok(display)),
    admitExecution: vi.fn(async () => ok(execution)),
  }
  const host = {
    profile: identity.profile, generation: identity.generation, facade: transport, connected: true, connection: 1,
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
    ctx, display, execution, transport, host, guard, facade, view, policy, outside, origin, budget, invocation, stamp, replaceSession,
  }
}

describe.each(['native', 'enhanced'] as const)('%s managed projection boundary', mode => {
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
