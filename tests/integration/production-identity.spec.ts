import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import * as CommandModule from '../../src/command.ts'
import { PANEL_CHANNEL } from '../../src/contract.ts'
import { RegistryAuthorityLease } from '../../src/registry-lease.ts'
import { readFileSync, existsSync, symlinkSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { DatabaseSync } from 'node:sqlite'
import { authorityStorePaths, planProfileInstallation } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { installedAuthority, stageAuthorityLaunch } from '../../src/production/installed-authority.ts'
import { createRootAuthorityFacade, managedSessionOrigin, readInstalledRoots, rootRootsView } from '../../src/production/root-gate.ts'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { createNativePlanA, developmentNativeProfile, rc5NativeProfile } from '@dsh-plugin-multi-root-workspace/execution/native'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { Context, symbols } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { MultiRootFileSystem } from '../../src/fs.ts'
import { MultiRootSandboxProvider } from '../../src/sandbox.ts'
import { asId, testInvocation } from '../support/execution-fixtures.ts'
import { getSharedOpsFeature } from '../../src/production/ops-feature.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import { disposeProductionRuntime, getProductionRuntime } from '../../src/production/runtime.ts'
import { rootOriginOf, resolveRootLiveSession } from '../../src/production/root-gate.ts'
import { mountRegistryStack } from '../support/registry-stack.ts'
import { assertOutsideTempGrants, createFixtureWorkspace } from '../support/temp-workspace.ts'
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

  const home = join(base, 'protected-home')
  mkdirSync(home, { mode: 0o700 })
  const open = async (run: string) => mountRegistryStack(join(base, 'legacy'), { maxAdditionalRoots: 1 }, {
    scopeConfig: { dshHome: home },
    beforeGate: async ctx => {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
      await ctx.plugin(MultiRootFileSystem, { cwd: dir })
      await ctx.plugin(MultiRootSandboxProvider, {})
      ctx.provide('profileContext', { dir } as never)
      stageAuthorityLaunch(ctx, {
        root, endpointDirectory, locator: plan.locator, profile: { ...plan.profile, run: asId(run) }, budget,
        ...(run === 'first' || run === 'blocked' || run === 'occupied' ? {
          installation: { kind: 'fresh' as const, operation: plan.operation, verifyNoLegacy: () => run !== 'blocked' },
        } : {}),
        hostKind: 'cli', config: sha256Hex('config'), connection: sha256Hex(run), install: sha256Hex('install'),
        artifact: sha256Hex('artifact'), health: sha256Hex('health'), activation: plan.profile.bindingEpoch,
      })
    },
  })
  const blocked = await open('blocked')
  try {
    expect(installedAuthority(blocked.ctx)?.host).toBeUndefined()
    expect(existsSync(root)).toBe(false)
    expect(existsSync(blocked.storeFile)).toBe(false)
  } finally { await blocked.dispose() }
  const oldFile = join(base, 'legacy', 'multi_root_workspace_remote.json')
  writeFileSync(oldFile, '{}')
  const occupied = await open('occupied')
  try {
    expect(installedAuthority(occupied.ctx)?.host).toBeUndefined()
    expect(existsSync(root)).toBe(false)
    expect(existsSync(occupied.storeFile)).toBe(false)
  } finally { await occupied.dispose(); rmSync(oldFile) }
  const first = await open('first')
  try {
    const host = installedAuthority(first.ctx)?.host
    expect(host?.role, first.registry.unavailable).toBe('owner')
    expect(productionIdentity(first.ctx).store).toBe(plan.profile.store)
    const runtime = must(await getProductionRuntime(first.ctx))
    expect(runtime.managedHost.currentState()).toMatchObject({
      authority: { connected: true, role: 'owner', gen: host!.generation },
      health: 'unavailable', ready: false, refusal: { code: 'capability-missing' },
    })
    expect(runtime.managedHost.currentState().verified.missingMandatory).toHaveLength(6)
    expect(first.registry.available).toBe(false)
    const unguarded = createRootAuthorityFacade(first.ctx)
    const registration = vi.spyOn(host!.facade, 'register')
    // Lower-layer fixture checks real registration facts. It cannot mark the production runtime Ready.
    const facade = createRootAuthorityFacade(first.ctx, {
      async hold(origin) {
        const request = registration.mock.calls[0]?.[0]
        if (request?.runtime.run !== origin.hostRun) return fail('registration-required', 'no registered run')
        return await registration.mock.results[0]!.value
      },
      check(projection) {
        const binding = runtime.managedHost.binding
        if (!host!.connected || (projection && !projection.admission.stamps.some(stamp =>
          stamp.composition === binding.compositionHash && stamp.hostRun === binding.hostRun))) {
          return fail('authority-changed', 'stale Host binding')
        }
        return ok(true as const)
      },
    })
    expect(facade.generation).toBe(host?.generation)
    expect((await facade.bindCandidate(dir, budget)).ok).toBe(true)
    const session = prepareTestSession(first.ctx.sessions, id, { meta: { cwd: dir } })
    const leave = first.ctx.sessions.enter(session)
    first.ctx.sessions.announce(session)
    const ref = must(rootOriginOf(first.ctx, id))
    try {
      await vi.waitFor(() => expect(registration).toHaveBeenCalledTimes(1))
      expect(must(await registration.mock.results[0]!.value)).toBe('1')
      expect(registration.mock.calls[0]![0]).toMatchObject({
        runtime: { run: ref.hostRun, install: runtime.identity.install, composition: runtime.managedHost.binding.compositionHash },
        domains: [{ key: { primarySpelling: dir, store: plan.profile.store } }],
      })
      const view = must(await readInstalledRoots(first.ctx, ref, budget, 'list'))
      expect(view.key).toEqual({ primarySpelling: session.header.cwd, store: plan.profile.store })
      expect(view.rows).toEqual([])
      const display = must(await readInstalledRoots(first.ctx, ref, budget, 'management'))
      expect(display).toEqual({ ...view, kind: 'management' })
      const request = { run: ref.hostRun, sessionEpoch: ref.epoch, primaryRoot: dir, requestSeq: 1, incarnation: asId('instance'),
        session: { id: ref.session, epoch: ref.epoch, header: { cwd: dir }, live: true } }
      expect(must(await rootRootsView(first.ctx, request))).toMatchObject({
        key: display.key, version: display.version, rows: [], writableRoots: [], authority: 'available',
      })
      expect(await rootRootsView(first.ctx, { ...request, primaryRoot: base })).toMatchObject(stale)
      expect(must(await readInstalledRoots(first.ctx, ref, budget, 'refresh'))).toEqual(view)
      const additional = join(base, 'display-root')
      mkdirSync(additional, { mode: 0o700 })
      const oldLock = join(first.storeRoot, 'multi_root_workspace.lock')
      await expect(RegistryAuthorityLease.acquire(oldLock)).rejects.toMatchObject({ code: 'registry-contended' })
      const before = must(await facade.list(ref, budget))
      expect(first.registry.limit).toBe(1)
      for (const path of [home, root, first.storeRoot, endpointDirectory, base]) {
        const blocked = must(await facade.bindCandidate(path, budget))
        const result = await facade.propose({ kind: 'add', candidate: blocked, access: 'read-write', origin: ref }, budget)
        expect(result, result.ok ? 'allowed' : result.error.message.replaceAll(base, '<fixture>'))
          .toMatchObject({ error: { code: 'protected-path' } })
      }
      expect(must(await facade.list(ref, budget))).toEqual(before)
      const candidate = must(await facade.bindCandidate(additional, budget))
      const intent = must(await facade.propose({ kind: 'add', candidate, access: 'read-write', origin: ref }, budget))
      const interaction = must(await facade.bindInteraction(intent.id, budget))
      const token = must(await facade.approve(intent.id, interaction, budget))
      const receipt = must(await facade.submit(intent.id, token, asId('request'), budget))
      expect(registration).toHaveBeenCalledTimes(1)
      const extra = join(base, 'over-limit')
      mkdirSync(extra, { mode: 0o700 })
      const over = must(await facade.bindCandidate(extra, budget))
      expect(await facade.propose({ kind: 'add', candidate: over, access: 'read-write', origin: ref }, budget))
        .toMatchObject({ error: { code: 'root-limit-reached' } })
      const member = must(await facade.list(ref, budget)).rows[0]!.id
      const invocation = testInvocation({ origin: ref, targets: [{ member, components: ['file'] }] })
      expect(await unguarded.admit(invocation, budget)).toMatchObject({ error: { code: 'authority-unavailable' } })
      expect(await runtime.authority.admit(invocation, budget)).toMatchObject({ error: { code: 'capability-missing' } })
      const wrongVersion = createRootAuthorityFacade(first.ctx, {
        hold: async () => ok('9' as typeof plan.profile.bindingEpoch),
        check: () => ok(true as const),
      })
      expect(await wrongVersion.admit(invocation, budget)).toMatchObject({ error: { code: 'authority-changed' } })
      const admission = must(await facade.admit(invocation, budget))
      const scope = must(facade.resolveScope({ invocation, admission }))
      expect(scope.writableRoots).toEqual([additional])
      expect(facade.resolveScope({ invocation, admission }).ok).toBe(false)
      const delayed = must(await facade.admit(invocation, budget))
      await Promise.resolve()
      expect(facade.resolveScope({ invocation, admission: delayed }).ok).toBe(false)
      const once = must(await facade.admit(invocation, budget))
      expect(facade.resolveScope({ invocation: { ...invocation, targets: [] }, admission: once }).ok).toBe(false)
      expect(facade.resolveScope({ invocation, admission: once }).ok).toBe(false)
      const abort = new AbortController()
      const cancelledAdmission = must(await facade.admit(invocation, { ...budget, signal: abort.signal }))
      abort.abort()
      expect(facade.resolveScope({ invocation, admission: cancelledAdmission }).ok).toBe(false)
      // Exercise the actual Native adapter below the separate lifecycle gate.
      const native = new Context()
      const policy = { mode: 'workspace-write' as const, workspaceRoot: dir }
      const fibers = [await native.plugin(SessionProjectionRegistry)]
      try {
        const scratch = join(base, 'scratch')
        mkdirSync(scratch, { mode: 0o700 })
        vi.stubEnv('TMPDIR', scratch)
        assertOutsideTempGrants(additional)
        fibers.push(await native.plugin(SandboxPolicyService, policy))
        fibers.push(await native.plugin(SandboxedFileSystem, { cwd: dir }))
        const current = () => Reflect.get(native.fs, symbols.original) as typeof native.fs
        const provider = current()
        const path = join(additional, 'file')
        const target = await provider.resolve(path)
        const independent = () => native.fs.writeText(target, 'unbound', undefined, undefined, policy)
        const adapter = createNativePlanA({
          enforcement: createEnforcement({ authority: facade, resolveScope: request => facade.resolveScope(request) }),
          capability: readInstalledVersion('@deepseek-ai/dsh-fs-sandbox') === '0.2.2-rc.5'
            ? rc5NativeProfile(provider) : developmentNativeProfile(provider),
          resolveLive: () => ok({ session, policy }),
          resolveInvocation: input => ok({ ...invocation, tool: input.tool, call: asId(input.callId) }),
          verifyProvider: candidate => candidate === current() && candidate instanceof SandboxedFileSystem,
          verifyDispatch: ({ request, targetPaths }) => request.method === 'writeText' && request.target === target &&
            targetPaths.length === 1 && targetPaths[0] === path ? ok(true as const) : fail('native-contract-unsupported', 'wrong target'),
        })
        await expect(independent()).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
        expect(existsSync(path)).toBe(false)
        must(await adapter.mutate({ method: 'writeText', target, targetPath: path, content: 'bound' }))
        await expect(independent()).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
        expect(readFileSync(path, 'utf8')).toBe('bound')
      } finally {
        vi.unstubAllEnvs()
        while (fibers.length) await fibers.pop()!.dispose()
      }
      const definitions = new Map<string, CommandDefinition>()
      type Panel = (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown>
      const panels = new Map<string, Panel>()
      first.ctx.provide('commands', { register(def: CommandDefinition) {
        definitions.set(def.name, def)
        return () => definitions.delete(def.name)
      } } as never)
      first.ctx.provide('webServer', {} as never)
      first.ctx.provide('connection', { rpc: { handle(key: string, handler: Panel) {
        panels.set(key, handler)
        return () => panels.delete(key)
      } } } as never)
      await first.ctx.plugin(CommandModule)
      const signal = new AbortController().signal
      const answer = await definitions.get('workspace-folders')!.handler({
        commandId: 'list', agent: { session }, rawInput: 'list', attachments: [], signal,
      } as never)
      expect(answer).toMatchObject({ kind: 'success', text: expect.stringContaining(additional) })
      expect(answer).toMatchObject({ text: expect.stringContaining(': 0 of 1.') })
      const panel = panels.get(PANEL_CHANNEL)!
      const cancelled = AbortSignal.abort()
      const bind = vi.spyOn(host!.facade, 'bindOrigin')
      try {
        expect(await panel('list', { sessionId: id }, cancelled)).toMatchObject({
          ok: false, error: { code: 'storage-unavailable' },
        })
        expect(await definitions.get('workspace-folders')!.handler({
          commandId: 'list', agent: { session }, rawInput: 'list', attachments: [], signal: cancelled,
        } as never)).toMatchObject({ kind: 'error' })
        expect(await readInstalledRoots(first.ctx, ref, { ...budget, deadlineMonoMs: performance.now() }, 'refresh'))
          .toMatchObject({ ok: false, error: { code: 'timeout' } })
        expect(bind).not.toHaveBeenCalled()
      } finally { bind.mockRestore() }
      const response = await panel('list', { sessionId: id }, signal)
      expect(response).toMatchObject({ ok: true, value: { count: 1, roots: [{ path: additional, access: 'read-write', effectiveAccess: 'unavailable' }] } })
      expect(response).not.toHaveProperty('value.version')
      expect(await panel('list', { sessionId: id, storePath: dir }, signal)).toMatchObject({ ok: false, error: { code: 'invalid-arguments' } })
      const refreshed = must(await rootRootsView(first.ctx, request))
      expect(refreshed.version.rev).toBe(receipt.rev)
      expect(refreshed.rows).toMatchObject([{ path: additional, access: 'read-write', effectiveAccess: 'unavailable' }])
      expect(refreshed.writableRoots).toEqual([])
      const self = host!.facade
      const execute = self.admitExecution!.bind(self)
      const lost = vi.spyOn(self, 'admitExecution').mockImplementationOnce(async (call, input) => {
        const result = await execute(call, input)
        expect(result.ok).toBe(true)
        await self.disconnect()
        return result
      })
      try {
        expect(await facade.admit(invocation, budget)).toMatchObject({ error: { code: 'authority-changed' } })
      } finally { lost.mockRestore() }
      const management = self.management.bind(self)
      const interrupted = vi.spyOn(self, 'management').mockImplementationOnce(async (origin, input) => {
        const result = await management(origin, input)
        expect(result.ok).toBe(true)
        await self.disconnect()
        return result
      })
      try {
        expect(await readInstalledRoots(first.ctx, ref, budget, 'management'))
          .toMatchObject({ ok: false, error: { code: 'authority-changed' } })
        expect(host!.connected).toBe(true)
        expect(must(await readInstalledRoots(first.ctx, ref, budget, 'management')).rows).toHaveLength(1)
      } finally { interrupted.mockRestore() }
    } finally { leave() }
    expect(await readInstalledRoots(first.ctx, ref, budget, 'list')).toMatchObject(stale)
    // The transport still exists but the registration's original connection is gone.
    const teardown = runtime.dispose()
    expect(runtime.dispose()).toBe(teardown)
    await expect(teardown).rejects.toThrow('retirement-incomplete')
    await disposeProductionRuntime(first.ctx)
    expect(host!.connected).toBe(false)
    expect(runtime.managedHost.currentState().authority.connected).toBe(false)
    expect((await facade.bindCandidate(dir, budget)).ok).toBe(false)
    expect(await getProductionRuntime(first.ctx)).toMatchObject({ error: { code: 'authority-unavailable' } })
    expect(() => createRootAuthorityFacade(first.ctx)).toThrow('supervised authority unavailable')
    expect(existsSync(first.storeFile)).toBe(false)
    await (await RegistryAuthorityLease.acquire(join(first.storeRoot, 'multi_root_workspace.lock'))).release()
  } finally { await first.dispose() }
  expect(installedAuthority(first.ctx)?.host).toBeUndefined()
  const lock = join(first.storeRoot, 'multi_root_workspace.lock')
  const held = await RegistryAuthorityLease.acquire(lock)
  try {
    const contended = await open('contended')
    try {
      expect(contended.registry.unavailable).toContain('legacy-writer-not-isolated')
      expect(installedAuthority(contended.ctx)?.host).toBeUndefined()
    } finally { await contended.dispose() }
  } finally { await held.release() }
  const cold = await open('cold')
  try {
    const owner = installedAuthority(cold.ctx)?.host
    expect(owner?.generation).toBe('2')
    await expect(RegistryAuthorityLease.acquire(lock)).rejects.toMatchObject({ code: 'registry-contended' })
    const concurrent = await open('concurrent')
    try {
      const peer = installedAuthority(concurrent.ctx)?.host
      expect(peer?.role, concurrent.registry.unavailable).toBe('follower')
      expect(peer?.generation).toBe(owner?.generation)
      const session = prepareTestSession(concurrent.ctx.sessions, id, { meta: { cwd: dir } })
      const leave = concurrent.ctx.sessions.enter(session)
      concurrent.ctx.sessions.announce(session)
      const ref = must(rootOriginOf(concurrent.ctx, id))
      const alias = join(base, 'primary-link')
      symlinkSync(dir, alias, 'dir')
      const aliasSession = prepareTestSession(concurrent.ctx.sessions, SessionId('alias-primary'), { meta: { cwd: alias } })
      const leaveAlias = concurrent.ctx.sessions.enter(aliasSession)
      const spy = vi.spyOn(peer!.facade, 'register')
      concurrent.ctx.sessions.announce(aliasSession)
      try {
        await vi.waitFor(() => expect(spy.mock.calls.some(([request]) => request.domains.some(d => d.key.primarySpelling === alias))).toBe(true))
        must(await spy.mock.results.at(-1)!.value)
        const ref = must(rootOriginOf(concurrent.ctx, aliasSession.id))
        const live = must(resolveRootLiveSession(concurrent.ctx, ref))
        const origin = managedSessionOrigin(concurrent.ctx, live)
        expect(origin.key.primarySpelling).toBe(alias)
        const api = peer!.facade
        must(await api.bindOrigin(origin, budget))
        const candidate = must(await api.bindCandidate(dir, budget))
        expect(await api.propose({ kind: 'add', candidate, access: 'read-write', origin: ref }, budget))
          .toMatchObject({ error: { code: 'equals-primary' } })
      } finally { leaveAlias(); spy.mockRestore() }
      const liveOrigin = managedSessionOrigin(concurrent.ctx, must(resolveRootLiveSession(concurrent.ctx, ref)))
      must(await peer!.facade.bindOrigin(liveOrigin, budget))
      const scope = concurrent.ctx.multiRootScope
      const followerScope = Reflect.get(scope, symbols.original) ?? scope
      const localChange = vi.spyOn(followerScope, 'dshHomeConfig', 'get').mockReturnValue({ kind: 'configured', path: dir })
      try {
        expect(owner!.businessReady).toBe(true)
        expect(peer!.businessReady).toBe(false)
        expect(await readInstalledRoots(concurrent.ctx, ref, budget, 'management'))
          .toMatchObject({ error: { code: 'authority-unavailable' } })
        const registration = vi.spyOn(peer!.facade, 'register')
        const pending = prepareTestSession(concurrent.ctx.sessions, SessionId('changed-policy'), { meta: { cwd: base } })
        const release = concurrent.ctx.sessions.enter(pending)
        try {
          localChange.mockClear()
          concurrent.ctx.sessions.announce(pending)
          await vi.waitFor(() => expect(localChange).toHaveBeenCalled())
          await new Promise<void>(resolve => setImmediate(resolve))
          expect(registration).not.toHaveBeenCalled()
        } finally { registration.mockRestore(); release() }
      } finally { localChange.mockRestore() }
      const changedHome = vi.spyOn(Object.getPrototypeOf(cold.ctx.multiRootScope), 'dshHomeConfig', 'get')
        .mockReturnValue({ kind: 'configured', path: dir })
      try {
        expect(owner!.connected).toBe(true)
        expect(owner!.businessReady).toBe(false)
        expect(peer!.businessReady).toBe(false)
        expect(await peer!.facade.list(liveOrigin, budget))
          .toMatchObject({ error: { code: 'authority-unavailable' } })
      } finally { changedHome.mockRestore() }
      expect(owner!.businessReady).toBe(true)
      const moved = join(base, 'moved-home')
      renameSync(home, moved)
      mkdirSync(home, { mode: 0o700 })
      try {
        expect(peer!.businessReady).toBe(false)
        expect(owner!.businessReady).toBe(false)
      } finally {
        rmSync(home, { recursive: true })
        renameSync(moved, home)
      }
      expect(peer!.businessReady).toBe(true)
      const control = peer!.facade
      const management = control.management.bind(control)
      const read = vi.spyOn(control, 'management')
      try {
        const stopAfterBind = new AbortController()
        const bind = control.bindOrigin.bind(control)
        const binding = vi.spyOn(control, 'bindOrigin').mockImplementationOnce(async (origin, input) => {
          const result = await bind(origin, input)
          expect(result.ok).toBe(true)
          stopAfterBind.abort()
          return result
        })
        try {
          expect(await readInstalledRoots(concurrent.ctx, ref, { ...budget, signal: stopAfterBind.signal }, 'management'))
            .toMatchObject({ ok: false, error: { code: 'cancelled' } })
          expect(read).not.toHaveBeenCalled()
        } finally { binding.mockRestore() }
        const cancellation = new AbortController()
        read.mockImplementationOnce(async (origin, input) => {
          const result = await management(origin, input)
          expect(result.ok).toBe(true)
          cancellation.abort()
          return result
        })
        expect(await readInstalledRoots(concurrent.ctx, ref, { ...budget, signal: cancellation.signal }, 'management'))
          .toMatchObject({ ok: false, error: { code: 'cancelled' } })
        expect(must(await readInstalledRoots(concurrent.ctx, ref, budget, 'management')).rows).toHaveLength(1)
        read.mockImplementationOnce(async (origin, input) => {
          const result = await management(origin, input)
          expect(result.ok).toBe(true)
          await control.disconnect()
          return result
        })
        expect(await readInstalledRoots(concurrent.ctx, ref, budget, 'management'))
          .toMatchObject({ ok: false, error: { code: 'authority-changed' } })
        expect(peer!.connected).toBe(false)
      } finally {
        read.mockRestore()
        leave()
      }
    } finally { await concurrent.dispose() }
    expect(owner?.connected).toBe(true)
    const register = vi.spyOn(owner!.facade, 'register')
    const mounted = must(await getProductionRuntime(cold.ctx))
    const original = mounted.managedHost
    expect(original.currentState().verified.missingMandatory).toHaveLength(6)
    const submitRetirement = owner!.facade.retire.bind(owner!.facade)
    const retire = vi.spyOn(owner!.facade, 'retire')
    const enter = (name: string, cwd: string) => {
      const live = prepareTestSession(cold.ctx.sessions, SessionId(name), { meta: { cwd } })
      const leave = cold.ctx.sessions.enter(live)
      cold.ctx.sessions.announce(live)
      return leave
    }
    const exits = [enter('a', dir)]
    try {
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1))
      exits.push(enter('b', base), enter('a2', dir))
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2))
      expect(must(await register.mock.results[1]!.value)).toBe('2')
      expect(register.mock.calls[1]![0].domains.map(d => d.version)).toEqual(['1', '0'])
      // Cordis invokes the Registry and runtime disposers concurrently. Both
      // must await the same retirement without closing the Owner underneath it.
      const hold = Promise.withResolvers<void>()
      const denials: Result<unknown>[] = []
      retire.mockImplementationOnce(async (request, input) => {
        await hold.promise
        // The original, correctly formed retirement must remain unusable
        // while the runtime is pointing at another object, even a copy.
        try {
          Reflect.set(mounted, 'managedHost', { ...original })
          denials.push(await submitRetirement(request, input))
        } finally { Reflect.set(mounted, 'managedHost', original) }
        denials.push(await submitRetirement({ ...request, version: register.mock.calls[1]![0].version }, input))
        denials.push(await submitRetirement({ ...request, sealed: request.sealed.slice(1) }, input))
        return submitRetirement(request, input)
      })
      const closing = cold.ctx.fiber.dispose()
      try {
        await vi.waitFor(() => expect(retire).toHaveBeenCalledTimes(1))
        expect(owner?.connected).toBe(true)
        expect(await getProductionRuntime(cold.ctx)).toMatchObject({ ok: false, error: { code: 'authority-unavailable' } })
      } finally {
        hold.resolve()
        await closing
      }
      expect(retire).toHaveBeenCalledTimes(1)
      expect(must(await retire.mock.results[0]!.value)).toBe('3')
      expect(denials).toMatchObject([
        { ok: false, error: { code: 'retirement-incomplete' } },
        { ok: false, error: { code: 'stale-registration' } },
        { ok: false, error: { code: 'retirement-incomplete' } },
      ])
      expect(register).toHaveBeenCalledTimes(2)
      const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
      try {
        const row = db.prepare('SELECT phase, version, length(retirement_proof) AS proof FROM host_run WHERE run=?')
        expect(row.get('cold')).toMatchObject({ phase: 'retired', version: 3, proof: 32 })
        expect(row.get('first')).toMatchObject({ phase: 'uncertain', proof: null })
      } finally { db.close() }
    } finally { exits.reverse().forEach(leave => leave()) }
  } finally { await cold.dispose() }
  const unexpected = join(first.storeRoot, 'multi_root_workspace.json')
  writeFileSync(unexpected, '{}')
  const altered = await open('altered')
  try {
    expect(installedAuthority(altered.ctx)?.host).toBeUndefined()
    expect(altered.registry.unavailable).toContain('legacy-writer-not-isolated')
  } finally { await altered.dispose(); rmSync(unexpected) }
  const restored = await open('restored')
  try {
    const owner = installedAuthority(restored.ctx)?.host
    expect(owner?.generation).toBe('3')
    const runtime = must(await getProductionRuntime(restored.ctx))
    const control = owner!.facade
    const register = control.register.bind(control)
    const lost = vi.spyOn(control, 'register').mockImplementationOnce(async (...args) => {
      const result = await register(...args)
      expect(result.ok).toBe(true)
      throw new Error('lost registration acknowledgment')
    })
    const retire = vi.spyOn(control, 'retire')
    const session = prepareTestSession(restored.ctx.sessions, id, { meta: { cwd: dir } })
    const leave = restored.ctx.sessions.enter(session)
    try {
      restored.ctx.sessions.announce(session)
      await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1))
      await expect(lost.mock.results[0]!.value).rejects.toThrow('lost registration acknowledgment')
      await vi.waitFor(() => expect(runtime.managedHost.currentState().authority.connected).toBe(false))
      expect(owner!.connected).toBe(true)
    } finally { leave() }
    renameSync(first.storeRoot, first.storeRoot + '-moved')
    mkdirSync(first.storeRoot, { mode: 0o700 })
    expect(owner?.connected).toBe(false)
    expect((await owner!.facade.bindCandidate(dir, budget)).ok).toBe(false)
    await expect(runtime.dispose()).rejects.toThrow('retirement-incomplete')
    expect(retire).not.toHaveBeenCalled()
  } finally {
    await restored.dispose()
    rmSync(first.storeRoot, { recursive: true, force: true })
    renameSync(first.storeRoot + '-moved', first.storeRoot)
  }
  renameSync(dir, dir + '-old')
  mkdirSync(dir, { mode: 0o700 })
  const changed = await open('second')
  try {
    expect(changed.registry.unavailable).toContain('profile-mismatch')
    await changed.registry.refresh(dir)
    expect(installedAuthority(changed.ctx)?.host).toBeUndefined()
    expect(existsSync(changed.storeFile)).toBe(false)
    await (await RegistryAuthorityLease.acquire(join(changed.storeRoot, 'multi_root_workspace.lock'))).release()
  } finally { await changed.dispose() }
})
