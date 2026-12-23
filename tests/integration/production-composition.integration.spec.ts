import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { OpsGuardInput } from '@dsh-plugin-multi-root-workspace/features/ops'
import type { HostRequestContext } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import { AUTO_REVIEW_IMPLEMENTATIONS, autoReviewBaseline } from '../../src/compat/auto-review-contract.ts'
import type { Budget, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { MultiRootFileSystem } from '../../src/fs.ts'
import { MultiRootSandboxProvider } from '../../src/sandbox.ts'
import type { Config as ScopeConfig } from '../../src/scope.ts'
import { opsCompatibilityRelease } from '../../src/compat/ops-settings.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { MultiRootOpsCompatibility } from '../../src/ops-compatibility.ts'
import {
  disposeProductionRuntime,
  getProductionRuntime,
  type ProductionRuntime,
} from '../../src/production/runtime.ts'
import { getSharedOpsFeature } from '../../src/production/ops-feature.ts'
import { rootOriginOf, rootSessionEpoch } from '../../src/production/root-gate.ts'
import { mountRegistryStack, type RegistryStack } from '../support/registry-stack.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from '../support/temp-workspace.ts'
import { installOpsSetting } from '../support/ops-settings.ts'
import { SessionStore as Sessions, createTestSession } from '../support/session.ts'

const modernOps = opsCompatibilityRelease(readInstalledVersion('@deepseek-ai/dsh'))

const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length > 0) await cleanup.pop()!()
})

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

function budget(): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: Number.MAX_SAFE_INTEGER }
}

interface ProductionWorld {
  readonly fixture: FixtureWorkspace
  readonly stack: RegistryStack
  readonly ctx: Context
  readonly session: ReturnType<typeof createTestSession>
  readonly runtime: ProductionRuntime
  readonly origin: { readonly session: string; readonly epoch: string; readonly hostRun: string }
}

interface BaseWorld {
  readonly fixture: FixtureWorkspace
  readonly stack: RegistryStack
  readonly ctx: Context
  readonly session: ReturnType<typeof createTestSession>
}

async function mountBaseWorld(options: {
  readonly mode?: 'workspace-write' | 'danger-full-access' | 'read-only'
  readonly scopeConfig?: ScopeConfig
  readonly effectiveCwd?: string
} = {}): Promise<BaseWorld> {
  const fixture = createFixtureWorkspace('production-composition')
  cleanup.push(() => fixture.dispose())
  const stack = await mountRegistryStack(join(fixture.base, 'store'), {}, {
    ...(options.scopeConfig === undefined ? {} : { scopeConfig: options.scopeConfig }),
    beforeGate: async ctx => {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(Sessions)
      await ctx.plugin(SandboxPolicyService, {
        mode: options.mode ?? 'workspace-write',
        workspaceRoot: fixture.workspace,
      })
      await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
      await ctx.plugin(MultiRootSandboxProvider, {})
    },
  })
  cleanup.push(() => stack.dispose())
  stack.ctx.provide('profileContext', {
    name: 'production-composition-test',
    dir: join(fixture.base, 'profile'),
    home: fixture.base,
    installAnchor: join(fixture.base, 'install-anchor/package.json'),
  } as never)
  if (options.effectiveCwd !== undefined) {
    stack.ctx.provide('workingDirectory', { get: () => options.effectiveCwd } as never)
  }
  const session = createTestSession(stack.ctx, SessionId('production-session'), {
    meta: { cwd: fixture.workspace },
  })
  return { fixture, stack, ctx: stack.ctx, session }
}

async function mountWorld(options: {
  readonly mode?: 'workspace-write' | 'danger-full-access' | 'read-only'
  readonly scopeConfig?: ScopeConfig
  readonly effectiveCwd?: string
} = {}): Promise<ProductionWorld> {
  const base = await mountBaseWorld(options)
  const runtime = must(await getProductionRuntime(base.ctx))
  const origin = must(runtime.originOf(base.session.id))
  return { ...base, runtime, origin }
}

describe('root production distribution composition', () => {
  it('reflects a late mode preference without changing the live provider pair', async () => {
    const { ctx, runtime } = await mountWorld()
    const { managedHost, composition } = runtime
    const providers = managedHost.providers
    expect(managedHost.settingsView().desiredMode).toBe('native')
    let desiredMode = 'enhanced'
    ctx.provide('multiRootSkills', { get desiredMode() { return desiredMode } } as never)
    expect(managedHost.settingsView().desiredMode).toBe('enhanced')
    expect(composition.settings().desiredMode).toBe('enhanced')
    expect(managedHost.lifecycleView()).toMatchObject({ effective: 'native', pendingRestart: true })
    desiredMode = 'native'
    expect(composition.settings().desiredMode).toBe('native')
    expect(managedHost.lifecycleView()).toMatchObject({ effective: 'native', pendingRestart: false })
    expect(managedHost.providers.fs).toBe(providers.fs)
    expect(managedHost.providers.sandbox).toBe(providers.sandbox)
  })

  it('creates one shared runtime and OpsFeature per application Context and fails closed on invalid providers', async () => {
    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = join('/tmp', 'production-composition-home')
    try {
      const world = await mountWorld()
      const runtime = world.runtime
      expect(must(await getProductionRuntime(world.ctx))).toBe(runtime)
      expect(runtime.composition.managedHost).toBe(runtime.managedHost)
      expect(runtime.managedHost.binding.providers.fs.implementation).toBe('native')
      expect(runtime.managedHost.binding.providers.sandbox.implementation).toBe('native')
      const rootValue = (value: unknown): unknown =>
        typeof value === 'object' && value !== null ? Reflect.get(value, Symbol.for('cordis.original')) ?? value : value
      expect(runtime.managedHost.providers.fs === world.ctx.get('fs')).toBe(false)
      expect(rootValue(runtime.liveProviders.fs) === rootValue(world.ctx.get('fs'))).toBe(true)
      expect(rootValue(runtime.liveProviders.sandbox) === rootValue(world.ctx.get('sandbox'))).toBe(true)
      expect(runtime.opsFeature).toBe(runtime.composition.ops)

      // Two scoped row contexts resolve the same application root cache.
      const rowA = world.ctx.extend()
      const rowB = world.ctx.extend()
      expect(must(await getProductionRuntime(rowA))).toBe(runtime)
      expect(must(await getProductionRuntime(rowB))).toBe(runtime)
      expect(getSharedOpsFeature(rowA).feature).toBe(runtime.opsFeature)
      expect(getSharedOpsFeature(rowB).feature).toBe(runtime.opsFeature)

      const setEnabled = installOpsSetting(world.ctx, true)
      await world.ctx.plugin(MultiRootOpsCompatibility, { enabled: true })
      const token = world.ctx.multiRootOpsCompatibility.token
      if (modernOps) {
        expect(token).toBeInstanceOf(Object)
        const tokenRecord = token as { readonly id?: unknown; readonly generation?: unknown }
        expect(typeof tokenRecord.id).toBe('string')
        expect(typeof tokenRecord.generation).toBe('number')
        expect(runtime.opsFeature.captureToken()).toBe(token)
        expect(getSharedOpsFeature(rowA).feature.captureToken()).toBe(token)
        setEnabled(false)
        expect(world.ctx.multiRootOpsCompatibility.token).toBeUndefined()
        expect(runtime.opsFeature.isEnabled()).toBe(false)
        setEnabled(true)
        const next = world.ctx.multiRootOpsCompatibility.token
        expect(next).toBeInstanceOf(Object)
        expect(next).not.toBe(token)
        expect(getSharedOpsFeature(rowB).feature.captureToken()).toBe(next)
      } else {
        expect(token).toBeUndefined()
        expect(runtime.opsFeature.isEnabled()).toBe(false)
      }

      // Disposing a row that touched the runtime must not dispose the shared runtime.
      let rowObserved = false
      const rowFiber = await world.ctx.plugin({
        name: 'production-row-consumer',
        async apply(scope: Context) {
          const result = await getProductionRuntime(scope)
          rowObserved = result.ok && result.value === runtime
        },
      })
      await rowFiber.dispose()
      expect(rowObserved).toBe(true)
      expect(runtime.composition.disposed).toBe(false)
      expect(must(await getProductionRuntime(world.ctx))).toBe(runtime)

      // Explicit disposal clears the cache and disposes the owned resources.
      await disposeProductionRuntime(world.ctx)
      expect(runtime.composition.disposed).toBe(true)
      const replacement = must(await getProductionRuntime(world.ctx))
      expect(replacement).not.toBe(runtime)
      expect(replacement.composition.disposed).toBe(false)

      // Missing and partial provider pairs return structured failures.
      const bad = new Context()
      try {
        bad.provide('fs' as never, {
          resolve: async () => undefined,
          writeText: async () => undefined,
          readText: async () => '',
        } as never)
        bad.provide('sandbox' as never, {} as never)
        const failed = await getProductionRuntime(bad)
        expect(failed.ok).toBe(false)
        if (!failed.ok) expect(['provider-brand-mismatch', 'invalid-composition']).toContain(failed.error.code)
      } finally {
        await bad.fiber.dispose()
      }
      const missing = new Context()
      try {
        const failed = await getProductionRuntime(missing)
        expect(failed.ok).toBe(false)
        if (!failed.ok) expect(failed.error.code).toBe('invalid-composition')
      } finally {
        await missing.fiber.dispose()
      }
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
    }
  })

  it('attaches the shared runtime lifetime to the application root, not a caller row', async () => {
    const base = await mountBaseWorld()
    const setEnabled = installOpsSetting(base.ctx, true)
    await base.ctx.plugin(MultiRootOpsCompatibility, { enabled: true })
    let created: ProductionRuntime | undefined
    const rowA = base.ctx.extend()
    const rowB = base.ctx.extend()
    expect(must(await getProductionRuntime(rowA))).toBe(must(await getProductionRuntime(rowB)))
    const rowFiber = await base.ctx.plugin({
      name: 'production-row-creator',
      async apply(scope: Context) {
        const result = await getProductionRuntime(scope)
        if (result.ok) created = result.value
      },
    })
    expect(created).toBeDefined()
    const runtime = created!
    expect(must(await getProductionRuntime(base.ctx))).toBe(runtime)
    expect(runtime.composition.disposed).toBe(false)
    const token = base.ctx.multiRootOpsCompatibility.token
    if (modernOps) {
      expect(token).toBeInstanceOf(Object)
      expect(runtime.opsFeature.captureToken()).toBe(token)
    } else {
      expect(token).toBeUndefined()
    }
    await rowFiber.dispose()
    // Row disposal unregisters its own hooks only; the application-root runtime
    // and the shared OpsFeature state stay alive.
    expect(runtime.composition.disposed).toBe(false)
    expect(must(await getProductionRuntime(base.ctx))).toBe(runtime)
    if (modernOps) {
      expect(base.ctx.multiRootOpsCompatibility.token).toBe(token)
      expect(runtime.opsFeature.captureToken()).toBe(token)
      setEnabled(false)
      expect(base.ctx.multiRootOpsCompatibility.token).toBeUndefined()
      setEnabled(true)
      const next = base.ctx.multiRootOpsCompatibility.token
      expect(next).toBeInstanceOf(Object)
      expect(next).not.toBe(token)
      expect(runtime.opsFeature.captureToken()).toBe(next)
    }
    await disposeProductionRuntime(base.ctx)
    expect(runtime.composition.disposed).toBe(true)
    const replacement = must(await getProductionRuntime(base.ctx))
    expect(replacement).not.toBe(runtime)
  })

  it('derives the FeatureGate scope from the live root Registry/Scope and preserves header-cwd identity', async () => {
    const fixture = createFixtureWorkspace('production-scope')
    cleanup.push(() => fixture.dispose())
    const moved = join(fixture.base, 'moved')
    const extra = join(fixture.base, 'extra')
    mkdirSync(moved)
    mkdirSync(extra)
    const stack = await mountRegistryStack(join(fixture.base, 'store'), {}, {
      beforeGate: async ctx => {
        await ctx.plugin(SessionProjectionRegistry)
        await ctx.plugin(Sessions)
        await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace })
        await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
        await ctx.plugin(MultiRootSandboxProvider, {})
      },
    })
    cleanup.push(() => stack.dispose())
    stack.ctx.provide('profileContext', {
      name: 'production-scope-test',
      dir: join(fixture.base, 'profile'),
      home: fixture.base,
      installAnchor: join(fixture.base, 'install-anchor/package.json'),
    } as never)
    stack.ctx.provide('workingDirectory', { get: () => moved } as never)
    const session = createTestSession(stack.ctx, SessionId('scope-session'), { meta: { cwd: fixture.workspace } })
    await stack.registry.add(fixture.workspace, { path: extra, access: 'read-only' })
    const runtime = must(await getProductionRuntime(stack.ctx))
    const origin = must(runtime.originOf(session.id))
    expect(origin.epoch).toBe(rootSessionEpoch(session))
    expect(must(rootOriginOf(stack.ctx, session.id))).toEqual(origin)
    expect(runtime.sessions()).toEqual(expect.arrayContaining([expect.objectContaining({
      id: session.id,
      epoch: origin.epoch,
      header: { cwd: fixture.workspace },
    })]))

    const scope = must(await runtime.gate.probe(origin))
    expect(scope.origin).toEqual(origin)
    expect(scope.key).toEqual({ store: runtime.store, primarySpelling: fixture.workspace })
    expect(scope.primaryRoot).toBe(canonicalPath(fixture.workspace))
    expect(scope.effectiveCwd).toBe(moved)
    expect(scope.roots).toContainEqual(expect.objectContaining({
      path: canonicalPath(extra),
      access: 'read-only',
      effective: 'read-only',
    }))
    expect(scope.writableRoots).not.toContain(canonicalPath(extra))
    expect(scope.deniedRoots).toContain(canonicalPath(extra))
    expect(scope.registered.some(row => row.path === canonicalPath(extra))).toBe(true)

    expect((await runtime.gate.probe({ ...origin, epoch: 'wrong-epoch' })).ok).toBe(false)
    expect((await runtime.gate.probe({ ...origin, session: 'missing-session' })).ok).toBe(false)
    expect((await runtime.gate.probe({ ...origin, hostRun: 'other-run' })).ok).toBe(false)

    const spy = vi.spyOn(stack.registry, 'withOperation')
    let seenScope: unknown
    let admission: unknown
    const result = await runtime.gate.run({
      origin,
      operation: 'files.list',
      kind: 'read',
    }, budget(), async context => {
      seenScope = context.scope
      admission = context.admission
      return ok('allowed')
    })
    expect(result).toEqual(ok('allowed'))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]?.[1]).toBe('files')
    expect(seenScope).toMatchObject({ primaryRoot: canonicalPath(fixture.workspace), effectiveCwd: moved })
    expect(admission).toMatchObject({
      call: expect.any(String),
      snapshot: expect.stringMatching(/^[0-9a-f]{64}$/u),
      deny: expect.arrayContaining([expect.stringMatching(/^[0-9a-f]{64}$/u)]),
    })
    expect((admission as { rights: readonly { target: { member: string }; access: string }[] }).rights)
      .toContainEqual(expect.objectContaining({ access: 'read' }))

    // Runtime rootsView and the host feature surface use the same root state.
    const hostSession = runtime.sessions().find(candidate => candidate.id === session.id)!
    const hostContext: HostRequestContext = {
      run: runtime.hostRun,
      session: hostSession,
      sessionEpoch: hostSession.epoch,
      primaryRoot: hostSession.header.cwd,
      requestSeq: 1,
      incarnation: hostSession.epoch,
    }
    const view = must(await runtime.rootsView(hostContext))
    expect(view.key).toEqual({ store: runtime.store, primarySpelling: fixture.workspace })
    expect(view.primaryRoot).toBe(canonicalPath(fixture.workspace))
    expect(view.effectiveCwd).toBe(moved)
    expect(view.rows.some(row => row.path === canonicalPath(extra))).toBe(true)
    expect(view.authority).toBe('available')
    writeFileSync(join(fixture.workspace, 'hello.txt'), 'hello')
    const host = runtime.composition.host('web', { kernelTrusted: true })
    const listed = must(await host.feature({
      feature: 'files',
      endpoint: 'files.list',
      sessionId: session.id,
      body: { root: 'primary' },
    }))
    expect(listed.binding.session.id).toBe(session.id)
    const roots = must(await host.roots(session.id))
    expect(roots.primaryRoot).toBe(canonicalPath(fixture.workspace))
    expect(roots.rows.some(row => row.path === canonicalPath(extra))).toBe(true)

    // Scope authority downgrade fails gate probe/run closed before side effects.
    stack.ctx.multiRootScope.setRegistryAuthority(false)
    expect(runtime.managedHost.precheck().ok).toBe(false)
    const probeDenied = await runtime.gate.probe(origin)
    expect(probeDenied.ok).toBe(false)
    if (!probeDenied.ok) expect(probeDenied.error.code).toBe('authority-unavailable')
    const runDenied = await runtime.gate.run({
      origin,
      operation: 'files.list',
      kind: 'read',
    }, budget(), async () => ok('must-not-run'))
    expect(runDenied.ok).toBe(false)
    if (!runDenied.ok) expect(runDenied.error.code).toBe('authority-unavailable')
  })

  it.runIf(modernOps)('routes OPS feature admissions through the root gate and keeps root token semantics', async () => {
    const world = await mountWorld()
    const setEnabled = installOpsSetting(world.ctx, true)
    await world.ctx.plugin(MultiRootOpsCompatibility, { enabled: true })
    const runtime = world.runtime
    expect(runtime.opsFeature.isEnabled()).toBe(true)
    const spy = vi.spyOn(world.stack.registry, 'withOperation')
    let bodyCalls = 0
    const guard: OpsGuardInput = {
      trustedDispatch: true,
      origin: world.origin,
      operation: 'ops_read_files',
      tool: 'ops_read_files',
      kind: 'exec',
    }
    const result = await runtime.composition.runGuardedOps(
      guard,
      budget(),
      async () => { bodyCalls += 1; return ok('ops-body') },
    )
    expect(result).toEqual(ok('ops-body'))
    expect(bodyCalls).toBe(1)
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const call of spy.mock.calls) expect(call[1]).toBe('files')

    setEnabled(false)
    expect(world.ctx.multiRootOpsCompatibility.token).toBeUndefined()
    setEnabled(true)
    const refreshed = world.ctx.multiRootOpsCompatibility.token
    expect(refreshed).toBeInstanceOf(Object)
    expect(runtime.opsFeature.captureToken()).toBe(refreshed)
    expect(runtime.opsFeature.checkToken(refreshed).ok).toBe(true)

    // The root service cleanup closes the package state machine.
    const service = world.ctx.get('multiRootOpsCompatibility')
    expect(service).toBeDefined()
    await world.stack.ctx.fiber.dispose()
    expect(runtime.composition.disposed).toBe(true)
    expect(runtime.opsFeature.status().closed).toBe(true)
    expect(world.ctx.get('multiRootOpsCompatibility')).toBeUndefined()
  })

  it('uses the runtime review feature with hooks registered before applySettings', async () => {
    const world = await mountWorld()
    const review = world.runtime.composition.review
    const release = world.ctx.multiRootCompat.release
    const baseline = autoReviewBaseline(release)
    expect(review.resolveIntegration().status).not.toBe('enabled')
    const enabledSettings = {
      settingsServiceAvailable: true,
      bundleSelected: true,
      loaderEnabled: true,
      componentRowEnabled: true,
      officialConfiguredEnabled: true,
    } as const
    if (baseline !== undefined) {
      const withoutHooks = await review.applySettings(enabledSettings, release)
      expect(withoutHooks.ok).toBe(false)
      const releaseHooks = world.runtime.setAutoReviewHooks({
        loader: {
          async loadImplementation(selected) {
            return { ok: true, value: { baseline: selected, implementation: AUTO_REVIEW_IMPLEMENTATIONS[selected] } }
          },
        },
        forkGate: { async verify() { return { approved: true } } },
      })
      const applied = await review.applySettings(enabledSettings, release)
      expect(applied.ok, applied.ok ? '' : applied.error.message).toBe(true)
      if (applied.ok) expect(applied.value.status).toBe('enabled')
      expect(review.activeBaseline()).toBe(baseline)
      expect(review.activeImplementation()).toBe(AUTO_REVIEW_IMPLEMENTATIONS[baseline])
      const closed = await review.close()
      expect(closed.restored).toBe(true)
      expect(review.resolveIntegration().status).not.toBe('enabled')
      releaseHooks()
      const releaseAgain = world.runtime.setAutoReviewHooks({
        loader: {
          async loadImplementation(selected) {
            return { ok: true, value: { baseline: selected, implementation: AUTO_REVIEW_IMPLEMENTATIONS[selected] } }
          },
        },
        forkGate: { async verify() { return { approved: true } } },
      })
      const reopened = await review.applySettings(enabledSettings, release)
      expect(reopened.ok).toBe(true)
      if (reopened.ok) expect(reopened.value.status).toBe('enabled')
      await review.close()
      releaseAgain()
    }
  })

  it('reflects tool caps and protected home in the derived FeatureScope', async () => {
    const fixture = createFixtureWorkspace('production-caps')
    cleanup.push(() => fixture.dispose())
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    const home = join(fixture.base, 'dsh-home')
    mkdirSync(home)
    const stack = await mountRegistryStack(join(fixture.base, 'store'), {}, {
      scopeConfig: { toolAccess: { edit: 'read-only' }, dshHome: home },
      beforeGate: async ctx => {
        await ctx.plugin(SessionProjectionRegistry)
        await ctx.plugin(Sessions)
        await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: fixture.workspace })
        await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
        await ctx.plugin(MultiRootSandboxProvider, {})
      },
    })
    cleanup.push(() => stack.dispose())
    stack.ctx.provide('profileContext', {
      name: 'production-caps-test',
      dir: join(fixture.base, 'profile'),
      home: fixture.base,
      installAnchor: join(fixture.base, 'install-anchor/package.json'),
    } as never)
    const session = createTestSession(stack.ctx, SessionId('caps-session'), { meta: { cwd: fixture.workspace } })
    await stack.registry.add(fixture.workspace, { path: extra, access: 'read-only' })
    const runtime = must(await getProductionRuntime(stack.ctx))
    const origin = must(runtime.originOf(session.id))
    const scope = must(await runtime.gate.probe(origin))
    expect(scope.toolAccess).toEqual({ edit: 'read-only' })
    expect(scope.writableRoots).toEqual([])
    expect(scope.deniedRoots).toContain(canonicalPath(extra))
    expect(scope.protectedHome).toBe(canonicalPath(home))

    let activeTool: string | undefined
    await runtime.gate.run({ origin, operation: 'ops_write_file', tool: 'edit', kind: 'write' }, budget(), async context => {
      activeTool = context.scope.activeTool
      return ok(true)
    })
    expect(activeTool).toBe('edit')
  })
})
