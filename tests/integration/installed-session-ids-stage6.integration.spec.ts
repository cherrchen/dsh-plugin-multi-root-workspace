/** Real temporary Store and DSH host observed with development installation fixtures only. */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { isValidUuid } from '@dsh-plugin-multi-root-workspace/domain'
import * as bootstrap from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import * as installed from '../../src/production/installed-authority.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import { RegistryAuthorityLease } from '../../src/registry-lease.ts'
import {
  createRootAuthorityFacade, managedSessionOrigin, readInstalledRoots, resolveRootLiveSession, rootOriginOf,
} from '../../src/production/root-gate.ts'
import { MultiRootScopeService } from '../../src/scope.ts'
import { asHash, asId, testBudget } from '../support/execution-fixtures.ts'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { MultiRootFileSystem } from '../../src/fs.ts'
import { MultiRootSandboxProvider } from '../../src/sandbox.ts'
import { getProductionRuntime } from '../../src/production/runtime.ts'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { mountRegistryStack } from '../support/registry-stack.ts'
import { SessionStore, prepareTestSession } from '../support/session.ts'

afterEach(() => vi.restoreAllMocks())

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

const stale = { ok: false, error: { code: 'session-stale' } }

// The protected Store fixture follows production-identity.spec on macOS.
// Real SQLite, DSH sessions and transport, fixture installation, no ticket.
it.runIf(process.platform === 'darwin')('separates installed Owner and Follower aliases and recovers the same receipt without resubmission', async () => {
  const base = authorityFixtureDirectory('owner')
  const dir = join(base, 'primary')
  const additional = join(base, 'extra')
  const root = join(base, 'state')
  const endpointDirectory = join(base, 'ipc')
  const budget = testBudget(60_000)
  const close: Array<() => void | Promise<void>> = []
  try {
    for (const path of [dir, additional, endpointDirectory]) mkdirSync(path, { mode: 0o700 })
    const plan = must(await bootstrap.planProfileInstallation(dir, budget))
    const open = async (fresh: boolean) => mountRegistryStack(join(base, 'legacy'), {}, {
      beforeGate: async ctx => {
        await ctx.plugin(SessionProjectionRegistry)
        await ctx.plugin(SessionStore)
        await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
        await ctx.plugin(MultiRootFileSystem, { cwd: dir })
        await ctx.plugin(MultiRootSandboxProvider, {})
        ctx.provide('profileContext', { dir } as never)
        const run = asId(randomUUID())
        installed.stageAuthorityLaunch(ctx, {
          root, endpointDirectory, locator: plan.locator, profile: { ...plan.profile, run }, budget,
          ...(fresh ? { installation: { kind: 'fresh' as const, operation: plan.operation, verifyNoLegacy: () => true } } : {}),
          hostKind: 'cli', config: asHash('config'), connection: asHash(run), install: asHash('install'),
          artifact: asHash('artifact'), health: asHash('health'), activation: plan.profile.bindingEpoch,
        })
      },
    })
    const seed = await open(true)
    try { expect(installed.installedAuthority(seed.ctx)?.host?.role).toBe('owner') } finally { await seed.dispose() }
    const enter = async (role: 'owner' | 'follower') => {
      const stack = await open(false)
      close.push(stack.dispose)
      const { ctx } = stack
      const host = installed.installedAuthority(ctx)?.host
      if (!host) throw new Error('missing development Host')
      expect(host.role).toBe(role)
      const runtime = must(await getProductionRuntime(ctx))
      expect(runtime.managedHost.currentState().ready).toBe(false)
      const api = host.facade
      const control = createRootAuthorityFacade(ctx)
      expect(control.propose).toBe(api.propose)
      const id = SessionId('DSH:原始名字')
      const enterSession = async () => {
        const session = prepareTestSession(ctx.sessions, id, { meta: { cwd: dir } })
        const leave = ctx.sessions.enter(session)
        ctx.sessions.announce(session)
        close.push(leave)
        const ref = must(rootOriginOf(ctx, id))
        const wire = managedSessionOrigin(ctx, must(resolveRootLiveSession(ctx, ref)))
        expect(ref.session).toBe(id)
        expect(isValidUuid(wire.session)).toBe(true)
        expect(wire.session).toBe(wire.agent)
        must(await readInstalledRoots(ctx, ref, budget, 'management'))
        return { ref, wire, leave }
      }
      const current = await enterSession()
      const submit = vi.spyOn(api, 'submit')
      const propose = async (origin: OriginRef) => control.propose({
        kind: 'add', access: 'read-only', candidate: must(await api.bindCandidate(additional, budget)), origin,
      }, budget)
      expect(await propose({ ...current.ref, session: current.wire.session })).toMatchObject(stale)
      expect(await propose({ ...current.ref, epoch: asId(randomUUID()) })).toMatchObject(stale)
      return { ...current, host, control, api, submit, propose, enterSession }
    }
    const owner = await enter('owner')
    const peer = await enter('follower')
    expect(owner.host.generation).toBe(peer.host.generation)
    expect(owner.ref.session).toBe(peer.ref.session)
    expect(owner.wire.session).not.toBe(peer.wire.session)
    expect(await peer.propose(owner.ref)).toMatchObject(stale)
    const proposal = must(await owner.propose(owner.ref))
    const request = asId(randomUUID())
    const proof = must(await owner.api.bindInteraction(proposal.id, budget))
    const approval = must(await owner.api.approve(proposal.id, proof, budget))
    const receipt = must(await owner.api.submit(proposal.id, approval, request, budget))
    expect(must(await peer.api.receipt(peer.wire, request, budget))).toEqual(receipt)
    peer.leave()
    expect(await peer.propose(peer.ref)).toMatchObject(stale)
    const next = await peer.enterSession()
    expect(next.ref.epoch).not.toBe(peer.ref.epoch)
    expect(next.wire.session).not.toBe(peer.wire.session)
    expect(await peer.propose(peer.ref)).toMatchObject(stale)
    expect(must(await peer.api.receipt(next.wire, request, budget))).toEqual(receipt)
    expect(owner.submit).toHaveBeenCalledOnce()
    expect(peer.submit).not.toHaveBeenCalled()
  } finally {
    try { while (close.length) await close.pop()!() } finally { rmSync(base, { recursive: true, force: true }) }
  }
}, 60_000)

it.runIf(process.platform === 'darwin')('disposes a real Owner and releases its lock before publishing an incompatible facade', async () => {
  const base = authorityFixtureDirectory('owner')
  const ctx = new Context()
  const dir = join(base, 'primary')
  const legacy = join(base, 'legacy')
  const endpointDirectory = join(base, 'ipc')
  const budget = testBudget(60_000)
  let peer: bootstrap.AuthorityHost | undefined
  try {
    for (const path of [dir, legacy, endpointDirectory]) mkdirSync(path, { mode: 0o700 })
    await ctx.plugin(MultiRootScopeService, {})
    ctx.provide('profileContext', { dir } as never)
    const plan = must(await bootstrap.planProfileInstallation(dir, budget))
    const run = asId(randomUUID())
    installed.stageAuthorityLaunch(ctx, {
      root: join(base, 'state'), endpointDirectory, locator: plan.locator, profile: { ...plan.profile, run }, budget,
      installation: { kind: 'fresh', operation: plan.operation, verifyNoLegacy: () => true },
      hostKind: 'cli', config: asHash('config'), connection: asHash(run), install: asHash('install'),
      artifact: asHash('artifact'), health: asHash('health'), activation: plan.profile.bindingEpoch,
    })
    const attach = bootstrap.attachInstalledAuthority
    vi.spyOn(bootstrap, 'attachInstalledAuthority').mockImplementationOnce(async (...args) => {
      const result = await attach(...args)
      if (result.ok) {
        peer = result.value
        Object.defineProperty(peer.facade, 'propose', { writable: false })
      }
      return result
    })
    const startup = installed.installedAuthority(ctx)!
    const error = await installed.activateInstalledAuthority(ctx, startup, legacy)
    expect(error).toBe('composition-conflict')
    expect(peer?.connected).toBe(false)
    expect(startup.identity).toBeUndefined()
    expect(startup.host).toBeUndefined()
    expect(startup.freshLease).toBeUndefined()
    expect(productionIdentity(ctx).hostRun).not.toBe(run)
    const lock = await RegistryAuthorityLease.acquire(join(legacy, 'multi_root_workspace.lock'))
    await lock.release()
  } finally {
    try {
      await peer?.dispose()
      await installed.installedAuthority(ctx)?.freshLease?.release()
      await ctx.fiber.dispose()
    } finally { rmSync(base, { recursive: true, force: true }) }
  }
}, 60_000)
