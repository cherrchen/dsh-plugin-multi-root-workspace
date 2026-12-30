import AgentRegistry from '@deepseek-ai/dsh-agent'
import Presets from '@deepseek-ai/dsh-permission-presets'
import Approval from '@deepseek-ai/dsh-user-approval'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { type AuthorityControlFacade, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { expect, it, onTestFinished } from 'vitest'
import { getProductionRuntime } from '../../src/production/runtime.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import { rootSessionEpoch } from '../../src/production/root-gate.ts'
import { watchFullTransitions } from '../../src/production/full-transition.ts'
import { createTestSession } from '../support/session.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'
import { mountDshNativeWorld } from '../support/lifecycle-fixtures.ts'
import { asId, asHash, createTestAuthority, directScope, testBudget, testInvocation } from '../support/execution-fixtures.ts'

const full = 'danger-full-access'
function enter(session: Session) { session.append('sandbox/mode', { mode: full }) }

// Cordis wraps errors raised during synchronous listener collection.
function veto(action: () => void) {
  try { action() } catch (error) {
    const causes = error instanceof AggregateError ? error.errors : [error]
    expect(causes).toMatchObject([{ code: 'session-full-veto' }])
    return
  }
  throw new Error('Full transition was accepted')
}

async function fixture(standing = true) {
  const dir = createFixtureWorkspace('full-transition')
  onTestFinished(() => dir.dispose())
  const world = await mountDshNativeWorld(dir.workspace)
  onTestFinished(() => world.dispose())
  const { ctx } = world
  const a = world.session as Session
  const b = createTestSession(ctx, SessionId('other'), { meta: { cwd: dir.workspace } })
  const agents = await ctx.plugin(AgentRegistry)
  onTestFinished(() => agents.dispose())
  ctx.provide('shell', { sandboxMode: 'workspace-write' } as never)
  const approval = await ctx.plugin(Approval, { policy: 'ask' })
  onTestFinished(() => approval.dispose())
  const presets = await ctx.plugin(Presets, { defaultPreset: 'workspace-write', presets: {
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    unrestricted: { sandbox: full, approval: 'never' },
  } })
  onTestFinished(() => presets.dispose())
  const { profile, artifact, install } = productionIdentity(ctx)
  const origin = { hostRun: profile.run, session: asId(a.id), epoch: rootSessionEpoch(a) }
  const scope = directScope({ primary: dir.workspace, deniedRoots: [dir.outside], mode: 'native' })
  const authority = createTestAuthority()
  const result = createManagedHost({
    profile, artifact, install, mode: 'native', hostKind: 'web', providers: world,
    authority: { ...authority.authority, role: 'owner', generation: '1' } as AuthorityControlFacade,
    scopeResolver: () => ok(scope), budget: testBudget(),
    protection: standing ? [{ origin, key: scope.key, restriction: asHash('deny'), state: 'effective', version: null }] : [],
  })
  if (!result.ok) throw new Error(result.error.code)
  const host = result.value
  onTestFinished(() => host.dispose())
  watchFullTransitions(ctx, host)
  return { ctx, host, a, b, origin }
}

it('vetoes the first preset record and direct Full only for the protected live Session', async () => {
  const { ctx, a, b, host } = await fixture()
  const before = a.snapshotEvents()
  const protection = host.currentState().protection
  const prior = ctx.permissionPresets.current(a)
  veto(() => ctx.permissionPresets.set(a, 'unrestricted'))
  // Newer upstream Remote handlers flatten listener errors into the message.
  const service = ctx.permissionPresets
  if ('setPreset' in service && typeof service.setPreset === 'function') {
    expect(() => service.setPreset({ sessionId: a.id, preset: 'unrestricted' })).toThrow('session-full-veto')
  }
  expect(ctx.permissionPresets.current(a)).toBe(prior)
  veto(() => enter(a))
  expect(a.snapshotEvents()).toEqual(before)
  expect(ctx.sandboxPolicy.resolve({ session: a }).mode).toBe('workspace-write')
  expect(host.currentState().protection).toEqual(protection)
  ctx.permissionPresets.set(b, 'unrestricted')
  expect(ctx.permissionPresets.current(b)).toBe('unrestricted')
  expect(ctx.sandboxPolicy.resolve({ session: b }).mode).toBe(full)
  host.setAuthorityConnected(false)
  veto(() => enter(a))
  a.append('sandbox/mode', { mode: 'read-only' })
  await host.dispose()
  enter(a)
})

it('keeps overlapping admitted restrictions until the last body returns', async () => {
  const { host, a, origin } = await fixture(false)
  const restricted = (body: () => Promise<void>) => host.enforcement.withOperation(
    testInvocation({ origin }), testBudget(), async () => { await body(); return ok(true) })
  const result = await restricted(async () => {
    expect(await restricted(async () => veto(() => enter(a)))).toEqual(ok(true))
    veto(() => enter(a))
  })
  expect(result).toEqual(ok(true))
  enter(a)
})

it('mounts the check with the production runtime and releases it on explicit retirement', async () => {
  const dir = createFixtureWorkspace('full-runtime')
  onTestFinished(() => dir.dispose())
  const world = await mountDshNativeWorld(dir.workspace)
  onTestFinished(() => world.dispose())
  const result = await getProductionRuntime(world.ctx)
  if (!result.ok) throw new Error(result.error.code)
  const runtime = result.value
  onTestFinished(() => runtime.dispose())
  const host = runtime.managedHost
  const session = world.session as Session
  const origin = { hostRun: host.binding.hostRun, session: asId(session.id), epoch: rootSessionEpoch(session) }
  const row = {
    origin, key: { store: host.profile.store, primarySpelling: dir.workspace },
    restriction: asHash('deny'), state: 'effective' as const, version: null,
  }
  expect(host.applyChange({ protection: [{ ...row, origin: { ...origin, epoch: asId('older') } }] }).ok).toBe(true)
  enter(session)
  session.append('sandbox/mode', { mode: 'workspace-write' })
  expect(host.applyChange({ protection: [row] }).ok).toBe(true)
  veto(() => enter(session))
  expect(host.applyChange({ protection: [] }).ok).toBe(true)
  enter(session)
  expect(host.applyChange({ protection: [row] }).ok).toBe(true)
  // Already Full is a separate admission decision, not a new switch.
  enter(session)
})
