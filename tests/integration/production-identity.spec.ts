import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { planProfileInstallation, provisionAuthorityStore } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { installedAuthority, stageAuthorityLaunch } from '../../src/production/installed-authority.ts'
import { createRootAuthorityFacade, readInstalledRoots } from '../../src/production/root-gate.ts'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { MultiRootFileSystem } from '../../src/fs.ts'
import { MultiRootSandboxProvider } from '../../src/sandbox.ts'
import { asId, testInvocation } from '../support/execution-fixtures.ts'
import { getSharedOpsFeature } from '../../src/production/ops-feature.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import { disposeProductionRuntime, getProductionRuntime } from '../../src/production/runtime.ts'
import { rootOriginOf, resolveRootLiveSession } from '../../src/production/root-gate.ts'
import { mountRegistryStack } from '../support/registry-stack.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'
import { SessionStore, prepareTestSession } from '../support/session.ts'

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

const stale = { ok: false, error: { code: 'session-stale' } }
const id = SessionId('same-id')

async function mount() {
  const fixture = createFixtureWorkspace('identity')
  cleanup.push(() => fixture.dispose())
  const stack = await mountRegistryStack(join(fixture.base, 'store'), {}, {
    beforeGate: async ctx => {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace })
      await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
      await ctx.plugin(MultiRootSandboxProvider, {})
    },
  })
  cleanup.push(() => stack.dispose())
  const { ctx } = stack
  const runtime = must(await getProductionRuntime(ctx))
  const enter = (session = prepareTestSession(ctx.sessions, id, { meta: { cwd: fixture.workspace } })) => {
    const leave = ctx.sessions.enter(session)
    cleanup.push(leave)
    ctx.sessions.announce(session)
    return { session, leave, origin: must(runtime.originOf(id)) }
  }
  return { ctx, runtime, enter }
}

it('keeps a single run per application root and isolates identical profile instances', async () => {
  const left = new Context()
  const right = new Context()
  cleanup.push(() => left.fiber.dispose(), () => right.fiber.dispose())
  const a = productionIdentity(left)
  const b = productionIdentity(right)
  expect(productionIdentity(left.extend())).toBe(a)
  expect(b.store).toBe(a.store)
  expect(b.profile.id).toBe(a.profile.id)
  expect(b.install).toBe(a.install)
  expect(b.profile.run).toBe(b.hostRun)
  expect(b.hostRun).not.toBe(a.hostRun)
  expect(b.connection).not.toBe(a.connection)
})

it('preserves the profile locator across launch cwd, display name and installation changes', () => {
  const fixture = createFixtureWorkspace('locator')
  cleanup.push(() => fixture.dispose())
  const identity = (dir: string, suffix: string) => {
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    ctx.provide('profileContext', {
      dir, name: suffix, cwd: join(fixture.base, suffix), installAnchor: join(fixture.base, suffix, 'package.json'),
    } as never)
    return productionIdentity(ctx)
  }
  const a = identity(fixture.workspace, 'a')
  const b = identity(fixture.workspace, 'b')
  expect(b.profile.id).toBe(a.profile.id)
  expect(b.store).toBe(a.store)
  expect(b.hostRun).not.toBe(a.hostRun)
  expect(b.install).not.toBe(a.install)
  expect(identity(join(fixture.base, 'another'), 'b').store).not.toBe(b.store)
})

it('rotates the HostRun before concurrent recreation and rejects the disposed runtime origin', async () => {
  const { ctx, runtime, enter } = await mount()
  const { origin } = enter()
  const closing = disposeProductionRuntime(ctx)
  const next = must(await getProductionRuntime(ctx))
  await closing
  expect(next.store).toBe(runtime.store)
  expect(getSharedOpsFeature(ctx).feature).toBe(next.opsFeature)
  expect(next.hostRun).not.toBe(runtime.hostRun)
  expect(productionIdentity(ctx)).toBe(next.identity)
  expect(await next.gate.probe(origin)).toMatchObject(stale)
  expect(runtime.originOf(id)).toMatchObject(stale)
  const current = must(next.originOf(id))
  expect((await next.gate.probe(current)).ok).toBe(true)
  expect(await runtime.gate.probe(current)).toMatchObject(stale)
  expect(runtime.sessions()).toEqual([])
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 30_000 }
  let entries = 0
  expect(await runtime.gate.run({ origin: current, operation: 'files.list', kind: 'read' }, budget, async () => ok(++entries))).toMatchObject(stale)
  expect(entries).toBe(0)
  const live = must(resolveRootLiveSession(ctx, current))
  const originForList = { ...current, key: { store: next.store, primarySpelling: live.sessionCwd },
    agent: current.session, cwd: live.effectiveCwd, policy: next.identity.config }
  expect(await runtime.authority.list(originForList, budget)).toMatchObject(stale)
  expect((await next.authority.list(originForList, budget)).ok).toBe(true)
})

it('removes a failed composition identity before retry', async () => {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  const initial = productionIdentity(ctx)
  expect((await getProductionRuntime(ctx)).ok).toBe(false)
  expect(productionIdentity(ctx).hostRun).not.toBe(initial.hostRun)
})

it('expires old Session references on disposal, re-entry and reuse of the same id', async () => {
  const { ctx, runtime, enter } = await mount()
  const first = enter()
  expect(must(rootOriginOf(ctx.extend(), id))).toEqual(first.origin)
  expect(runtime.sessions()).toContainEqual(expect.objectContaining({ id, epoch: first.origin.epoch }))
  expect(resolveRootLiveSession(ctx, first.origin).ok).toBe(true)
  first.leave()
  expect(runtime.originOf(id)).toMatchObject(stale)
  const next = enter()
  expect(next.origin.epoch).not.toBe(first.origin.epoch)
  expect(resolveRootLiveSession(ctx, first.origin)).toMatchObject(stale)
  expect(resolveRootLiveSession(ctx, next.origin).ok).toBe(true)
  next.leave()
  const last = enter(first.session)
  expect(last.origin.epoch).not.toBe(first.origin.epoch)
  expect(resolveRootLiveSession(ctx, first.origin)).toMatchObject(stale)
  expect(resolveRootLiveSession(ctx, last.origin).ok).toBe(true)
})

it('checks the Session again after queued admission and snapshot reads', async () => {
  const { runtime, enter } = await mount()
  const first = enter()
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 30_000 }
  let bodies = 0
  const queued = runtime.gate.run({ origin: first.origin, operation: 'files.list', kind: 'read' }, budget, async () => ok(++bodies))
  const probe = runtime.gate.probe(first.origin)
  first.leave()
  enter()
  expect(await queued).toMatchObject(stale)
  expect(await probe).toMatchObject(stale)
  expect(bodies).toBe(0)
})

it('captures the queued call and consumes an admission on the first scope request', async () => {
  const { runtime, enter } = await mount()
  const { origin } = enter()
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 30_000 }
  const request = { origin, operation: 'files.list', kind: 'read', callId: asId('initial') }
  const queued = runtime.gate.run(request, budget, async context => ok(context.admission.call))
  request.callId = asId('replacement')
  expect(must(await queued)).toBe('initial')
  const invocation = testInvocation({ origin, call: asId('initial'), tool: 'feature:files.list', kind: 'read', targets: [] })
  const original = structuredClone(invocation)
  const pending = runtime.authority.admit(invocation, budget)
  invocation.call = asId('other')
  const admission = must(await pending)
  expect(admission.call).toBe(original.call)
  for (const attempted of [invocation, original]) {
    expect(runtime.authority.resolveScope({ invocation: attempted, admission })).toMatchObject({ error: { code: 'stale-authorization' } })
  }
  const valid = must(await runtime.authority.admit(original, budget))
  expect(runtime.authority.resolveScope({ invocation: original, admission: valid }).ok).toBe(true)
})

it.runIf(process.platform === 'darwin')('mounts the protected Owner under Cordis and never reopens JSON on Profile replacement', async () => {
  const base = authorityFixtureDirectory('owner')
  cleanup.push(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'authority')
  const dir = join(base, 'profile')
  const endpointDirectory = join(base, 'ipc')
  mkdirSync(dir, { mode: 0o700 })
  mkdirSync(endpointDirectory, { mode: 0o700 })
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60_000 }
  const plan = must(await planProfileInstallation(dir, budget))
  must(await provisionAuthorityStore({ root, budget, ...plan }))
  const open = async (run: string) => mountRegistryStack(join(base, 'legacy'), {}, {
    beforeGate: async ctx => {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
      ctx.provide('profileContext', { dir } as never)
      stageAuthorityLaunch(ctx, {
        root, endpointDirectory, locator: plan.locator, profile: { ...plan.profile, run: asId(run) }, budget,
        hostKind: 'cli', config: sha256Hex('config'), connection: sha256Hex(run), install: sha256Hex('install'),
        artifact: sha256Hex('artifact'), health: sha256Hex('health'), activation: plan.profile.bindingEpoch,
      })
    },
  })
  const first = await open('first')
  try {
    const host = installedAuthority(first.ctx)?.host
    expect(host?.role, first.registry.unavailable).toBe('owner')
    expect(productionIdentity(first.ctx).store).toBe(plan.profile.store)
    const facade = createRootAuthorityFacade(first.ctx)
    expect(facade.generation).toBe(host?.generation)
    expect((await facade.bindCandidate(dir, budget)).ok).toBe(true)
    const session = prepareTestSession(first.ctx.sessions, id, { meta: { cwd: dir } })
    const leave = first.ctx.sessions.enter(session)
    first.ctx.sessions.announce(session)
    const ref = must(rootOriginOf(first.ctx, id))
    try {
      const view = must(await readInstalledRoots(first.ctx, ref, budget, 'list'))
      expect(view.key).toEqual({ primarySpelling: session.header.cwd, store: plan.profile.store })
      expect(view.rows).toEqual([])
      expect(must(await readInstalledRoots(first.ctx, ref, budget, 'refresh'))).toEqual(view)
    } finally { leave() }
    expect(await readInstalledRoots(first.ctx, ref, budget, 'list')).toMatchObject(stale)
    await disposeProductionRuntime(first.ctx)
    expect((await facade.bindCandidate(dir, budget)).ok).toBe(false)
    expect(await getProductionRuntime(first.ctx)).toMatchObject({ error: { code: 'authority-unavailable' } })
    expect(() => createRootAuthorityFacade(first.ctx)).toThrow('supervised authority unavailable')
    expect(existsSync(first.storeFile)).toBe(false)
    expect(existsSync(join(first.storeRoot, 'multi_root_workspace.lock'))).toBe(false)
  } finally { await first.dispose() }
  expect(installedAuthority(first.ctx)?.host).toBeUndefined()
  renameSync(dir, dir + '-old')
  mkdirSync(dir, { mode: 0o700 })
  const changed = await open('second')
  try {
    expect(changed.registry.unavailable).toContain('profile-mismatch')
    await changed.registry.refresh(dir)
    expect(installedAuthority(changed.ctx)?.host).toBeUndefined()
    expect(existsSync(changed.storeFile)).toBe(false)
    expect(existsSync(join(changed.storeRoot, 'multi_root_workspace.lock'))).toBe(false)
  } finally { await changed.dispose() }
})
