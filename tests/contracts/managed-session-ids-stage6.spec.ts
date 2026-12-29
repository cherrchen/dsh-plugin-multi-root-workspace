/** Development-only session observations. The port fixtures below do not create
 * an approved deployment, installation ticket or product runtime certificate. */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { fail, ok, type Change, type Invocation, type Origin, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { isValidUuid } from '@dsh-plugin-multi-root-workspace/domain'
import * as installed from '../../src/production/installed-authority.ts'
import { installSessionProposals, sessionProposalRef } from '../../src/production/managed-session-ids.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import {
  createRootAuthorityFacade, managedSessionOrigin, readInstalledRoots, resolveRootLiveSession, rootOriginOf,
} from '../../src/production/root-gate.ts'
import { MultiRootScopeService } from '../../src/scope.ts'
import { asHash, asId, createTestAuthority, testBudget, testInvocation } from '../support/execution-fixtures.ts'
import { asU64 } from '../support/application-memory.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'

afterEach(() => vi.restoreAllMocks())

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

const stale = { ok: false, error: { code: 'session-stale' } }
const changed = { ok: false, error: { code: 'authority-changed' } }
type Session = { id: string; header: { cwd: string } }

async function fixture(mode: 'native' | 'enhanced') {
  const work = createFixtureWorkspace('session-map')
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { work.dispose() }
  })
  const sessions = new Map<string, Session>()
  ctx.provide('sessions', { get: (id: string) => sessions.get(id), list: () => [...sessions.values()] } as never)
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: work.workspace }) } as never)
  await ctx.plugin(MultiRootScopeService, {})
  const identity = productionIdentity(ctx)
  const budget = testBudget()
  const authority = createTestAuthority().authority
  let bound!: Origin
  const view = { kind: 'management', key: { store: identity.store, primarySpelling: work.workspace },
    version: { gen: identity.generation, hostRun: identity.hostRun }, rows: [] }
  const proposals = vi.fn(async (_change: Change) => fail<never>('admission-required', 'simulated proposal endpoint'))
  const transport = {
    propose: proposals,
    generation: identity.generation,
    bindOrigin: vi.fn(async (origin: Origin) => { bound = structuredClone(origin); return ok(asU64('1')) }),
    unbindOrigin: vi.fn(async (_origin: OriginRef) => ok('unbound')),
    management: vi.fn(async (_origin: Origin) => ok(view)),
    admit: vi.fn(async (invocation: Invocation) => authority.admit(invocation, budget)),
    admitExecution: vi.fn(async (invocation: Invocation) => {
      const admission = must(await authority.admit(invocation, budget))
      return ok({ kind: 'execution', binding: asHash('binding'), origin: structuredClone(bound),
        admission, mode, invocation: structuredClone(invocation), capabilities: asHash('capabilities'), rows: [] })
    }),
    disconnect: vi.fn(async () => {}),
  }
  const host = {
    profile: identity.profile, generation: identity.generation, facade: transport, connected: true, connection: 1,
    captureConnection() {
      const version = this.connection
      return () => this.connection === version
    },
  }
  installSessionProposals(host as never)
  const startup = { host, identity, launch: { enhanced: mode === 'enhanced' ? {} : undefined }, policyCurrent: () => true }
  vi.spyOn(installed, 'installedAuthority').mockImplementation(root => root === ctx ? startup as never : undefined)
  const control = createRootAuthorityFacade(ctx, { hold: async () => ok(asU64('1')), check: () => ok(true) })
  function enter(id: string) {
    sessions.set(id, { id, header: { cwd: work.workspace } })
    return must(rootOriginOf(ctx, id))
  }
  const leave = (ref: OriginRef) => {
    const session = sessions.get(ref.session)!
    sessions.delete(ref.session)
    ctx.emit('session/disposed', session as never)
  }
  const read = (ref: OriginRef) => readInstalledRoots(ctx, ref, budget, 'management')
  const current = (ref: OriginRef) => managedSessionOrigin(ctx, must(resolveRootLiveSession(ctx, ref)))
  return { ctx, host, proposals, enter, leave, sessions, read, current, control, budget, transport, bound: () => bound }
}

describe.each(['native', 'enhanced'] as const)('installed %s session identifiers with simulated ports', mode => {
  it('preserves the exact local name while the connection uses a stable UUID for session and actor', async () => {
    const f = await fixture(mode)
    const raw = 'DSH::业务/同一会话'
    const ref = f.enter(raw)
    must(await f.read(ref))
    const first = f.bound()
    expect(ref.session).toBe(raw)
    expect(must(rootOriginOf(f.ctx, raw))).toEqual(ref)
    expect(f.sessions.get(raw)?.id).toBe(raw)
    expect(isValidUuid(first.session)).toBe(true)
    expect(first.session).not.toBe(raw)
    expect(first.agent).toBe(first.session)
    expect(first.epoch).toBe(ref.epoch)
    let observations = 0
    let live = true
    Object.defineProperty(f.host, 'connected', { get: () => { observations++; return live } })
    expect(f.current(ref).session).toBe(first.session)
    expect(observations).toBe(1)
    live = false
    expect(resolveRootLiveSession(f.ctx, ref)).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
    expect(observations).toBe(2)
    live = true
    let ready = false
    Object.defineProperty(f.host, 'businessReady', { get: () => ready })
    expect(sessionProposalRef(f.host as never, ref, true)).toMatchObject(stale)
    expect(sessionProposalRef(f.host as never, ref).ok).toBe(true)
    ready = true
    expect(sessionProposalRef(f.host as never, ref, true).ok).toBe(true)
    live = false
    expect(sessionProposalRef(f.host as never, ref, true)).toMatchObject(stale)
    live = true
    must(await f.read(ref))
    expect(f.bound()).toEqual(first)
    expect(f.transport.management.mock.calls.map(args => args[0])).toEqual([first, first])
    f.leave(ref)
    expect(f.transport.unbindOrigin.mock.calls.map(args => args[0])).toEqual([{ ...ref, session: first.session }])
    expect(await f.read(ref)).toMatchObject(stale)
  })

  it('keeps a real UUID byte-for-byte and separates names differing only by case or normalization', async () => {
    const f = await fixture(mode)
    const id = randomUUID().toUpperCase()
    const names = [id, 'Case', 'case', 'é', 'e\u0301']
    const refs = names.map(name => f.enter(name))
    const wire = refs.map(ref => f.current(ref).session)
    expect(refs.map(ref => ref.session)).toEqual(names)
    expect(wire[0]).toBe(id)
    expect(new Set(wire).size).toBe(names.length)
    expect(wire.every(isValidUuid)).toBe(true)
    for (const [index, ref] of refs.entries()) {
      must(await f.read(ref))
      expect(f.bound().session).toBe(wire[index])
    }
  })

  it('refuses a DSH UUID equal to an allocated alias without binding the wrong Session', async () => {
    const f = await fixture(mode)
    const ref = f.enter('opaque')
    must(await f.read(ref))
    const alias = f.bound().session
    const other = f.enter(alias)
    expect(await f.read(other)).toMatchObject(stale)
    expect(f.transport.bindOrigin).toHaveBeenCalledOnce()
    must(await f.read(ref))
    expect(f.bound().session).toBe(alias)
  })

  it('does not move an active Session identity when the underlying ID changes in place', async () => {
    const f = await fixture(mode)
    const first = f.enter('original')
    must(await f.read(first))
    const session = f.sessions.get(first.session)!
    f.sessions.delete(first.session)
    session.id = 'new-name'
    f.sessions.set(session.id, session)
    const next = must(rootOriginOf(f.ctx, session.id))
    expect(await f.read(next)).toMatchObject(stale)
    expect(f.transport.bindOrigin).toHaveBeenCalledOnce()
  })

  it('uses a fresh mapping after disposal and never unbinds an unbound replacement', async () => {
    const f = await fixture(mode)
    const first = f.enter('reused')
    must(await f.read(first))
    const alias = f.bound().session
    f.leave(first)
    const second = f.enter(first.session)
    expect(second.epoch).not.toBe(first.epoch)
    must(await f.read(second))
    expect(f.bound().session).not.toBe(alias)
    expect(await f.read(first)).toMatchObject(stale)
    f.leave(f.enter('never-bound'))
    expect(f.transport.unbindOrigin).toHaveBeenCalledOnce()
  })

  it('rejects a delayed response and allocates anew on a new connection to the same run', async () => {
    const f = await fixture(mode)
    const first = f.enter('shared-name')
    const management = f.transport.management.getMockImplementation()!
    f.transport.management.mockImplementationOnce(async origin => {
      const result = await management(origin)
      f.host.connection++
      return result
    })
    expect(await f.read(first)).toMatchObject(changed)
    const old = f.bound().session
    must(await f.read(first))
    expect(f.bound().session).not.toBe(old)
    f.host.connection++
    f.leave(first)
    expect(f.transport.unbindOrigin).not.toHaveBeenCalled()
  })

  it('does not associate an unpaired UTF-16 surrogate with a valid wire identity', async () => {
    const f = await fixture(mode)
    const ref = f.enter('invalid-\ud800')
    expect(await f.read(ref)).toMatchObject(stale)
    expect(f.transport.bindOrigin).not.toHaveBeenCalled()
  })

  it('sends one mapped execution origin and consumes its unmodified response from the actual local call', async () => {
    const f = await fixture(mode)
    const ref = f.enter('non-uuid')
    const invocation = testInvocation({ origin: ref })
    const original = structuredClone(invocation)
    const admission = must(await f.control.admit(invocation, f.budget))
    expect(f.control.resolveScope({ invocation, admission }).ok).toBe(true)
    const sent = f.transport.admitExecution.mock.calls[0]![0]
    expect(invocation).toEqual(original)
    expect(sent.origin).toEqual({ ...ref, session: f.bound().session })
    expect(isValidUuid(sent.origin.session)).toBe(true)
    expect(sent.origin.session).not.toBe(ref.session)
    expect(f.bound().agent).toBe(sent.origin.session)
    expect(f.control.resolveScope({ invocation, admission })).toMatchObject({ error: { code: 'stale-authorization' } })
  })

  it('rejects a reply containing the unmapped DSH origin even when the other fields match', async () => {
    const f = await fixture(mode)
    const ref = f.enter('opaque')
    const respond = f.transport.admitExecution.getMockImplementation()!
    f.transport.admitExecution.mockImplementationOnce(async invocation => {
      const response = await respond(invocation)
      if (response.ok) response.value.invocation.origin = ref
      return response
    })
    expect(await f.control.admit(testInvocation({ origin: ref }), f.budget)).toMatchObject(changed)
  })

  it('never accepts the mapped origin as the local caller of an admitted execution', async () => {
    const f = await fixture(mode)
    const ref = f.enter('opaque')
    const invocation = testInvocation({ origin: ref })
    const admission = must(await f.control.admit(invocation, f.budget))
    const wire = f.transport.admitExecution.mock.calls[0]![0]
    expect(f.control.resolveScope({ invocation: wire, admission })).toMatchObject({ error: { code: 'stale-authorization' } })
    expect(f.control.resolveScope({ invocation, admission }).ok).toBe(false)
  })

  it('keeps the original Session while it re-enters after disposal with a new epoch and mapping', async () => {
    const f = await fixture(mode)
    const first = f.enter('same-object')
    must(await f.read(first))
    const alias = f.bound().session
    const session = f.sessions.get(first.session)!
    f.leave(first)
    f.sessions.set(first.session, session)
    const next = must(rootOriginOf(f.ctx, first.session))
    expect(next.epoch).not.toBe(first.epoch)
    expect(await f.read(first)).toMatchObject(stale)
    must(await f.read(next))
    expect(f.bound().session).not.toBe(alias)
    expect(f.transport.unbindOrigin).toHaveBeenCalledExactlyOnceWith({ ...first, session: alias }, expect.anything())
  })

  it('reserves prior random IDs against literal UUIDs for the lifetime of the connection', async () => {
    const f = await fixture(mode)
    const first = f.enter('old-alias')
    must(await f.read(first))
    const alias = f.bound().session
    f.leave(first)
    expect(await f.read(f.enter(alias.toUpperCase()))).toMatchObject(stale)
    expect(f.transport.bindOrigin).toHaveBeenCalledOnce()
  })

  it('ignores an old unbind failure after the same Host reconnects', async () => {
    const f = await fixture(mode)
    const first = f.enter('disposal')
    must(await f.read(first))
    const delayed = Promise.withResolvers<Result<'unbound'>>()
    f.transport.unbindOrigin.mockImplementationOnce(() => delayed.promise)
    f.leave(first)
    f.host.connection++
    must(await f.read(f.enter(first.session)))
    delayed.reject(new Error('old channel lost'))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.transport.disconnect).not.toHaveBeenCalled()
  })

  it('uses the same translated session for SSH and returns only the original remote admission', async () => {
    const f = await fixture(mode)
    const ref = f.enter('remote-session')
    const invocation: Invocation = { ...testInvocation({ origin: ref, tool: 'remote_bash', kind: 'execute' }),
      env: { kind: 'ssh', environment: asId(randomUUID()), binding: asHash('ssh'), deployment: asId(randomUUID()) } }
    const original = structuredClone(invocation)
    const admission = must(await f.control.admit(invocation, f.budget))
    expect(invocation).toEqual(original)
    expect(f.transport.admit).toHaveBeenCalledExactlyOnceWith({
      ...original, origin: { ...ref, session: f.bound().session },
    }, f.budget)
    expect(f.bound().session).not.toBe(ref.session)
    expect(f.transport.admitExecution).not.toHaveBeenCalled()
    expect(f.control.resolveScope({ invocation, admission })).toMatchObject({ error: { code: 'stale-authorization' } })
  })

  it('rejects a changed wire request even if the response echoes that change', async () => {
    const f = await fixture(mode)
    const ref = f.enter('changed-request')
    const invocation = testInvocation({ origin: ref })
    const original = structuredClone(invocation)
    const respond = f.transport.admitExecution.getMockImplementation()!
    f.transport.admitExecution.mockImplementationOnce(async sent => {
      sent.origin = { ...sent.origin, session: asId(randomUUID()) }
      return respond(sent)
    })
    expect(await f.control.admit(invocation, f.budget)).toMatchObject(changed)
    expect(invocation).toEqual(original)
  })

  it('requires a validated original ref and never treats its wire alias or a copied value as a proposal source', async () => {
    const f = await fixture(mode)
    const ref = f.enter('proposal')
    const member = asId(randomUUID())
    const propose = (origin: OriginRef) => f.control.propose({ kind: 'remove', origin, member }, f.budget)
    expect(await propose(ref)).toMatchObject(stale)
    must(await f.read(ref))
    const wire = { ...ref, session: f.bound().session }
    expect(await propose(wire)).toMatchObject(stale)
    expect(await propose(structuredClone(ref))).toMatchObject(stale)
    expect(f.proposals).not.toHaveBeenCalled()
    expect(await propose(ref)).toMatchObject({ error: { code: 'admission-required' } })
    expect(f.proposals).toHaveBeenCalledExactlyOnceWith({ kind: 'remove', origin: wire, member }, f.budget)
    f.leave(ref)
    expect(await propose(ref)).toMatchObject(stale)
    expect(f.proposals).toHaveBeenCalledOnce()
  })

  it('does not transfer an old proposal or its copy to a replacement connection after a compatible read', async () => {
    const f = await fixture(mode)
    const ref = f.enter('reconnected')
    must(await f.read(ref))
    const retained = f.control.propose
    const member = asId(randomUUID())
    const propose = (origin: OriginRef) => retained({ kind: 'remove', origin, member }, f.budget)
    f.host.connection++
    expect(await propose(ref)).toMatchObject(stale)
    must(await f.read(ref))
    expect(await propose(ref)).toMatchObject(stale)
    expect(await propose(structuredClone(ref))).toMatchObject(stale)
    expect(f.proposals).not.toHaveBeenCalled()
    const next = must(rootOriginOf(f.ctx, ref.session))
    expect(next).toEqual(ref)
    must(await f.read(next))
    expect(await propose(next)).toMatchObject({ error: { code: 'admission-required' } })
    expect(f.proposals).toHaveBeenCalledExactlyOnceWith({
      kind: 'remove', origin: { ...next, session: f.bound().session }, member,
    }, f.budget)
  })

  it('pins an immutable Session lookup and refuses a copied proposal even after that copy is read', async () => {
    const f = await fixture(mode)
    const first = f.enter(randomUUID())
    const other = f.enter('another')
    must(await f.read(first))
    must(await f.read(other))
    const copy = structuredClone(first)
    must(await f.read(copy))
    const member = asId(randomUUID())
    const propose = (origin: OriginRef) => f.control.propose({ kind: 'remove', origin, member }, f.budget)
    expect(await propose(copy)).toMatchObject(stale)
    expect(Reflect.set(first, 'session', other.session)).toBe(false)
    expect(Reflect.set(first, 'epoch', other.epoch)).toBe(false)
    expect(f.proposals).not.toHaveBeenCalled()
    f.host.connection++
    must(await f.read(first))
    expect(await propose(first)).toMatchObject(stale)
    const fresh = must(rootOriginOf(f.ctx, first.session))
    expect(fresh).toEqual(first)
    expect(await propose(fresh)).toMatchObject({ error: { code: 'admission-required' } })
    expect(f.proposals).toHaveBeenCalledExactlyOnceWith({ kind: 'remove', origin: first, member }, f.budget)
  })
})
