/** Follower and wire codec contracts. Only the transport boundary is scripted. */
import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  fail, ok, type AuthorityControlFacade, type Change, type HostRegistration, type Origin, type Plan, type Profile,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { createWorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { createAuthorityFollower, type AuthorityFollowerOptions } from '../../packages/authority/src/follower.ts'
import { encodeWireReply, parseWireRequest, type WireEnvelope, type WireValue } from '../../packages/authority/src/protocol.ts'
import { asId, asOpaque, asU64, fakeBudget, fakeHash, FakeChannel, FakeTransport } from '../support/authority-owner-fakes.ts'

const one = asU64('1')
const two = asU64('2')
const profile: Profile = {
  id: asId('profile'), store: 'store' as Profile['store'], run: asId('run'), bindingEpoch: one, anchor: fakeHash('anchor'),
}
function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(r.error.code + ' ' + r.error.message)
  return r.value
}
const key = value(createWorkspaceKey(profile.store, '/primary'))
const ref = { session: asId('session'), epoch: asId('epoch'), hostRun: profile.run }
const origin: Origin = { ...ref, key, cwd: key.primarySpelling, agent: asId('agent'), policy: fakeHash('policy') }
const health = fakeHash('health')
const version = {
  hostRun: profile.run, composition: fakeHash('composition'), compositionEpoch: one,
  capabilityEpoch: one, registration: one, gen: one, rev: one, incarnations: [asId('incarnation')],
}
const plan: Plan = { id: asId('plan'), digest: fakeHash('plan'), version, summary: ['add directory'] }
const request = asId('request')
const token = asOpaque('confirmed')
const member = asId('member')
const receipt = { request, id: plan.id, rev: two, digest: fakeHash('receipt') }
const edit = { kind: 'alias', alias: 'directory', member } as const
const selection = { kind: 'restore', members: [{ member, access: 'read-only' }] } as const
const add: Change = { kind: 'add', origin: ref, candidate: asOpaque('candidate'), access: 'read-only' }
const alias: Change = { kind: 'alias', origin: ref, edit: asOpaque('edit') }
const restore: Change = { kind: 'restore', selection: asOpaque('selection') }
const remove: Change = { kind: 'remove', origin: ref, member }
const barrier = { change: plan.id, epoch: one, scope: fakeHash('scope'), base: one, roster: fakeHash('roster'), binding: health }
const seal = {
  scope: barrier.scope, version: one, routes: [asId('route')], binding: health,
  entryClosed: fakeHash('closed'), copiesInvalidated: fakeHash('invalidated'), queueDisposition: fakeHash('drained'),
}
const runtime = {
  run: profile.run, processInstance: fakeHash('process'), install: fakeHash('install'), bindingEpoch: one,
  composition: version.composition, compositionEpoch: one, capabilityEpoch: one, mode: 'native', capabilities: health,
} as const
const target = { member, components: ['file'] }
const invocation = {
  call: asId('read'), parent: asId('parent'), approval: asId('approved'), origin: ref,
  env: { kind: 'local', namespace: health }, tool: 'read', kind: 'read', args: health, policy: origin.policy,
  limits: health, targets: [target],
} as const
const admission = { call: invocation.call, stamps: [version], snapshot: health, rights: [{ target, access: 'read' }], deny: [health] } as const
const view = { key, version, rows: [{ id: member, alias: 'dir', access: 'read-only', state: 'withheld', reason: 'identity-unverified' }] } as const
const replies: Record<WireEnvelope['op'], WireValue> = {
  list: view, refresh: view, receipt, commit: receipt, admit: admission, plan, confirm: token,
  'bind-origin': one, 'unbind-origin': 'unbound', 'bind-candidate': asOpaque('owner-candidate'),
  'bind-edit': asOpaque('owner-edit'), 'bind-selection': asOpaque('owner-selection'), 'bind-interaction': asOpaque('interaction'),
  register: one, retire: two, barrier: 'barrier-accepted', blocked: 'block-recorded', resume: two, cancel: 'cancelled',
}

function channel() {
  const c = new FakeChannel()
  c.generation = one
  c.peer = { profile, health, binding: health, processInstance: runtime.processInstance }
  const script = {
    replies: { ...replies },
    denial: null as null | { code: string; outcome: 'none' | 'unknown' },
    override: {} as Partial<WireEnvelope>,
  }
  c.serve(async msg => {
    const { v, channel, seq, requestId, op, profile, store, bindingEpoch, gen, hostRun } = value(parseWireRequest(msg.body))
    const envelope = { v, channel, seq, requestId, op, profile, store, bindingEpoch, gen, hostRun,
      remainingMs: 0, revision: one, ...script.override }
    if (script.denial) return ok(encodeWireReply({ ...envelope, ok: false, outcome: script.denial.outcome,
      error: { code: script.denial.code, message: 'declined' } }))
    return ok(encodeWireReply({ ...envelope, ok: true, value: script.replies[op] }))
  })
  return { c, script }
}
function fixture(options: Partial<Pick<AuthorityFollowerOptions, 'resolveCandidate' | 'resolveEdit' | 'resolveSelection'>> = {}) {
  const transport = new FakeTransport(() => one)
  const channels: ReturnType<typeof channel>[] = []
  transport.attach = async () => {
    const next = channel()
    channels.push(next)
    return ok(next.c)
  }
  const follower = createAuthorityFollower({ profile, health, transport, ...options })
  return { follower, api: follower.facade, channels, transport, b: fakeBudget() }
}

async function lifecycle(api: AuthorityControlFacade) {
  const b = fakeBudget()
  return [
    await api.register({ runtime, binding: health, version: one, sealed: [seal], domains: [
      { key, scope: barrier.scope, version: two, use: 'both', routes: [{ id: asId('route'), class: 'local' }] },
    ] }, b),
    await api.admit(invocation, b),
    await api.barrier({ ...barrier, keys: [key] }, b),
    await api.blocked({ ...barrier, sealed: [seal] }, b),
    await api.retire({ keys: [key], version: one, sealed: [seal], retirement: health }, b),
    await api.resume({ ...barrier, decision: 'committed', revision: two }, b),
  ]
}

describe('Follower connection lifetime and error contracts', () => {
  it.each(['refusal', 'disconnect', 'cancel'] as const)('keeps a reconnect fenced through %s and discards late channels', async reason => {
    const { follower, transport, api, b } = fixture()
    value(await follower.connect(b))
    const old = follower.captureConnection()
    await api.disconnect()
    const attach = transport.attach
    const resume = Promise.withResolvers<void>()
    const abort = new AbortController()
    const { c } = channel()
    transport.attach = async () => {
      await resume.promise
      return reason === 'refusal' ? fail('peer-rejected', 'no peer') : ok(c)
    }
    const pending = follower.connect({ ...b, signal: abort.signal })
    const during = await api.bindCandidate('/during', b)
    if (reason === 'disconnect') await api.disconnect()
    if (reason === 'cancel') abort.abort()
    resume.resolve()
    const result = await pending
    expect(result).toMatchObject({ error: { code: reason === 'refusal' ? 'peer-rejected'
      : reason === 'disconnect' ? 'authority-changed' : 'cancelled' } })
    if (reason !== 'refusal') expect(c.disposed).toBe(true)
    expect(follower.connected).toBe(false)
    for (const r of [during, await api.bindCandidate('/after', b), await api.bindEdit(edit, b), await api.bindSelection(selection, b)]) {
      expect(r).toMatchObject({ error: { code: 'authority-changed' } })
    }
    transport.attach = attach
    value(await follower.connect(b))
    expect(old()).toBe(false)
    expect(follower.connected).toBe(true)
    await follower.dispose()
  })

  it('refuses every remote operation before connect and after loss without sending', async () => {
    const { follower, api, b, channels } = fixture()
    for (const code of ['authority-unavailable', 'authority-changed']) {
      for (const result of [
        ...await lifecycle(api), await api.list(origin, b), await api.refresh(origin, b), await api.receipt(origin, request, b),
        await api.bindOrigin(origin, b), await api.unbindOrigin(ref, b), await api.propose(remove, b),
        await api.bindInteraction(plan.id, b), await api.approve(plan.id, token, b), await api.submit(plan.id, token, request, b),
        await api.cancel(plan.id, b),
      ]) expect(result).toMatchObject({ ok: false, error: { code } })
      if (!channels.length) {
        value(await follower.connect(b))
        channels[0]!.c.close('lost')
        await channels[0]!.c.closed
      }
    }
    expect(channels[0]!.c.sent).toHaveLength(0)
    await follower.dispose()
  })

  it('coalesces concurrent attaches and disposes a late channel exactly once', async () => {
    const { follower, b, channels } = fixture()
    const connects = [follower.connect(b), follower.connect(b)]
    const disposed = follower.dispose()
    expect(follower.dispose()).toBe(disposed)
    await disposed
    expect(channels).toHaveLength(1)
    expect(channels[0]!.c.disposed).toBe(true)
    for (const result of [...await Promise.all(connects), await follower.connect(b)]) {
      expect(result).toMatchObject({ error: { code: 'authority-unavailable' } })
    }
  })

  it('requires generation and matching profile even if closing an invalid peer fails', async () => {
    for (const change of [null, { id: asId('other') }, { store: 'other' as Profile['store'] }, { bindingEpoch: two }, { anchor: health }]) {
      const { follower, transport, b } = fixture()
      transport.attach = async () => fail('authority-unavailable', 'no listener')
      expect(await follower.connect(b)).toMatchObject({ error: { code: 'authority-unavailable' } })
      const { c } = channel()
      if (!change) c.generation = undefined
      else c.peer = { ...c.peer!, profile: { ...profile, ...change } }
      c.dispose = async () => { c.disposed = true; throw new Error('channel already closed') }
      transport.attach = async () => ok(c)
      expect(await follower.connect(b)).toMatchObject({ error: { code: change ? 'profile-mismatch' : 'peer-rejected' } })
      expect(c.disposed).toBe(true)
      await expect(follower.dispose()).rejects.toThrow('Authority cleanup incomplete')
    }
  })

  it.each(['replace', 'closed', 'late', 'disconnect'])('retains failed cleanup through %s and refuses further handshakes', async reason => {
    const { follower, transport, b, channels, api } = fixture()
    const pending = follower.connect(b)
    const { c } = channels[0]!
    let released = 0
    c.dispose = async () => { released++; throw new Error('handle cleanup failed') }
    if (reason === 'late') {
      await api.disconnect()
      expect(await pending).toMatchObject({ error: { code: 'authority-changed' } })
    } else {
      value(await pending)
      if (reason === 'closed') {
        c.close('lost')
        await c.closed
      } else if (reason === 'disconnect') void api.disconnect()
    }
    transport.attach = async () => { throw new Error('unexpected handshake') }
    expect(await follower.connect(b)).toMatchObject({ error: { code: 'authority-unavailable' } })
    expect(follower.connected).toBe(false)
    await expect(follower.dispose()).rejects.toThrow('Authority cleanup incomplete')
    expect(released).toBe(1)
  })

  it('round trips Host lifecycle fields and rejects unbound drift under the same session', async () => {
    const { follower, api, b, channels } = fixture()
    value(await follower.connect(b))
    expect(api.generation).toBe(follower.generation)
    expect(value(await api.bindOrigin(origin, b))).toBe(one)
    expect(value(await api.bindOrigin(origin, b))).toBe(one)
    expect(await lifecycle(api)).toEqual([ok(one), ok(admission), ok('barrier-accepted'), ok('block-recorded'), ok(two), ok(two)])
    expect(value(await api.list(origin, b))).toEqual(view)
    expect(value(await api.refresh(origin, b))).toEqual(view)
    const moved = { ...origin, cwd: '/changed' }
    for (const denied of [await api.list(moved, b), await api.refresh(moved, b), await api.receipt(moved, request, b)]) {
      expect(denied).toMatchObject({ error: { code: 'session-stale' } })
    }
    expect(await api.unbindOrigin(ref, b)).toEqual(ok('unbound'))
    expect(channels[0]!.c.sent.map(msg => msg.kind)).toEqual([
      'bind-origin', 'register', 'admit', 'barrier', 'blocked', 'retire', 'resume', 'list', 'refresh', 'unbind-origin',
    ])
    await follower.dispose()
  })

  it.each([
    ['gen', two, 'authority-changed'], ['bindingEpoch', two, 'binding-stale'],
    ['store', 'other', 'store-mismatch'], ['profile', 'other', 'profile-mismatch'],
  ])('fences an authenticated reply with a changed %s', async (key, changed, code) => {
    const { follower, api, b, channels } = fixture()
    value(await follower.connect(b))
    channels[0]!.script.override = { [key]: changed }
    expect(await api.bindOrigin(origin, b)).toMatchObject({ error: { code } })
    expect(await api.cancel(plan.id, b)).toMatchObject({ error: { code: 'authority-changed' } })
    expect(channels[0]!.c.sent).toHaveLength(1)
    await expect.poll(() => channels[0]!.c.disposed).toBe(true)
    await follower.dispose()
  })

  it('distinguishes a dropped late reply, duplicate request, ordinary denial and malformed body', async () => {
    const { follower, api, b, channels } = fixture()
    value(await follower.connect(b))
    const { c, script } = channels[0]!
    script.override = { requestId: asId('late') }
    expect(await api.cancel(plan.id, b)).toMatchObject({ error: { code: 'peer-rejected' } })
    c.handler = async () => fail('duplicate-request', 'duplicate')
    expect(await api.cancel(plan.id, b)).toMatchObject({ error: { code: 'replay-rejected' } })
    c.handler = async () => fail('timeout', 'read deadline')
    expect(await api.list(origin, b)).toMatchObject({ error: { code: 'timeout' } })
    c.handler = async msg => ok({ request: msg.id, body: {} })
    expect(await api.cancel(plan.id, b)).toMatchObject({ error: { code: 'peer-rejected' } })
    expect(await api.list(origin, b)).toMatchObject({ error: { code: 'authority-changed' } })
    expect(c.sent).toHaveLength(4)
    await follower.dispose()
  })

  it.each(['timeout', 'authority-disconnected', 'channel-closed'])('never replays commit on %s and queries the receipt after reconnect', async reason => {
    const { follower, api, channels, b } = fixture()
    value(await follower.connect(b))
    const { c } = channels[0]!
    value(await api.bindOrigin(origin, b))
    value(await api.propose(remove, b))
    c.handler = async () => {
      if (reason === 'channel-closed') c.close('lost')
      return fail(reason, 'lost')
    }
    expect(await api.submit(plan.id, token, request, b)).toMatchObject({ error: { code: 'outcome-unknown' } })
    expect(api.matchesPlan(plan)).toMatchObject({ error: { code: 'plan-not-found' } })
    expect(await api.receipt(origin, request, b)).toMatchObject({ error: { code: 'authority-changed' } })
    value(await follower.connect(b))
    expect(await api.receipt(origin, request, b)).toEqual(ok(receipt))
    expect(c.sent.map(msg => msg.kind)).toEqual(['bind-origin', 'plan', 'commit'])
    expect(channels[1]!.c.sent.map(msg => msg.kind)).toEqual(['bind-origin', 'receipt'])
    expect(channels[1]!.c.sent[0]!.body).toMatchObject({ seq: one })
    await follower.dispose()
  })

  it('propagates a read disconnect as authority-changed and respects explicit unknown and fenced outcomes', async () => {
    const { follower, api, channels, b } = fixture()
    value(await follower.connect(b))
    const { script } = channels[0]!
    script.denial = { code: 'store-failed', outcome: 'unknown' }
    expect(await api.submit(plan.id, token, request, b)).toMatchObject({ error: { code: 'outcome-unknown' } })
    script.denial = { code: 'binding-stale', outcome: 'none' }
    expect(await api.unbindOrigin(ref, b)).toMatchObject({ error: { code: 'binding-stale' } })
    expect(await api.list(origin, b)).toMatchObject({ error: { code: 'authority-changed' } })
    value(await follower.connect(b))
    channels[1]!.c.handler = async () => fail('authority-disconnected', 'lost')
    expect(await api.refresh(origin, b)).toMatchObject({ error: { code: 'authority-changed' } })
    await follower.dispose()
  })
})

describe('Follower references and confirmation cache', () => {
  it('translates each local reference once per connection, including after a reconnect', async () => {
    const { follower, api, channels, b } = fixture()
    const candidate = value(await api.bindCandidate('/directory', b))
    const localEdit = value(await api.bindEdit(edit, b))
    const localSelection = value(await api.bindSelection(selection, b))
    const migrate = value(await api.bindSelection({ kind: 'migrate', op: plan.id, sourceDigest: health }, b))
    for (let i = 0; i < 2; i++) {
      value(await follower.connect(b))
      if (!i) value(await api.bindOrigin(origin, b))
      const { c } = channels[i]!
      for (let j = 0; j < 2; j++) {
        for (const change of [
          { ...add, candidate }, { ...alias, edit: localEdit }, { ...restore, selection: localSelection },
          { ...restore, selection: migrate }, { kind: 'rebind', selection: asOpaque('rebind') },
        ] as const) expect(value(await api.propose(change, b))).toEqual(plan)
      }
      expect(c.sent.filter(msg => msg.kind.startsWith('bind')).map(msg => msg.kind)).toEqual([
        'bind-origin', 'bind-candidate', 'bind-edit', 'bind-selection', 'bind-selection',
      ])
      const proposed = c.sent.filter(msg => msg.kind === 'plan')
      expect(proposed[0]!.body).toMatchObject({ change: { candidate: 'owner-candidate' } })
      expect(proposed[1]!.body).toMatchObject({ change: { edit: 'owner-edit' } })
      expect(proposed[2]!.body).toMatchObject({ origin: ref, change: { selection: 'owner-selection' } })
      expect(api.matchesPlan(plan)).toEqual(ok(true))
      expect(api.matchesPlan({ ...plan, id: asId('') })).toMatchObject({ error: { code: 'capability-invalid' } })
      expect(api.matchesPlan({ ...plan, summary: ['altered'] })).toMatchObject({ error: { code: 'plan-mismatch' } })
      const interaction = value(await api.bindInteraction(plan.id, b))
      expect(value(await api.approve(plan.id, interaction, b))).toBe(token)
      expect(value(await api.submit(plan.id, token, request, b))).toEqual(receipt)
      expect(api.matchesPlan(plan)).toMatchObject({ error: { code: 'plan-not-found' } })
    }
    await follower.dispose()
  })

  it('rejects expired budgets, invalid local handles and invalid edits without consuming wire sequence', async () => {
    const { follower, api, b, channels } = fixture()
    const expired = fakeBudget(-1000)
    for (const r of [await follower.connect(expired), await api.bindCandidate('/a', expired),
      await api.bindEdit(edit, expired), await api.bindSelection(selection, expired)]) {
      expect(r).toMatchObject({ error: { code: 'timeout' } })
    }
    value(await follower.connect(b))
    for (const change of [add, alias, restore]) {
      expect(await api.propose(change, b)).toMatchObject({ error: { code: 'invalid-ref' } })
    }
    for (const r of [
      await api.bindCandidate('', b), await api.bindEdit({ ...edit, alias: '\0' }, b),
      await api.bindSelection({ kind: 'restore', members: [] }, b),
      await api.cancel(asId(''), b), await api.cancel(plan.id, fakeBudget(Infinity)), await api.cancel(plan.id, expired),
    ]) expect(r.ok).toBe(false)
    expect(channels[0]!.c.sent).toHaveLength(0)
    expect(value(await api.cancel(plan.id, b))).toBe('cancelled')
    expect(channels[0]!.c.sent[0]!.body).toMatchObject({ seq: one })
    await follower.dispose()
  })

  it('validates external references and stops before plan when the Owner rejects a binding', async () => {
    const { follower, api, b, channels } = fixture({
      resolveCandidate: () => '/directory',
      resolveEdit: id => id === alias.edit ? edit : { ...edit, alias: '\0' },
      resolveSelection: id => id === restore.selection ? selection : { kind: 'restore', members: [] },
    })
    value(await follower.connect(b))
    const { c, script } = channels[0]!
    for (const change of [{ ...alias, edit: token }, { ...restore, selection: token }]) {
      expect((await api.propose(change, b)).ok).toBe(false)
    }
    expect(c.sent).toHaveLength(0)
    script.denial = { code: 'invalid-ref', outcome: 'none' }
    for (const change of [add, alias, restore, remove]) {
      expect(await api.propose(change, b)).toMatchObject({ error: { code: 'invalid-ref' } })
    }
    expect(c.sent.map(msg => msg.kind)).toEqual(['bind-candidate', 'bind-edit', 'bind-selection', 'plan'])
    await follower.dispose()
  })

  it('requires an origin to be rebound after reconnect before admission or a hinted plan', async () => {
    const { follower, api, b, channels } = fixture()
    value(await follower.connect(b))
    value(await api.bindOrigin(origin, b))
    value(await follower.connect(b))
    const { c, script } = channels[1]!
    script.denial = { code: 'session-stale', outcome: 'none' }
    for (const r of [await api.admit(invocation, b), await api.propose(remove, b), await api.propose(restore, b)]) {
      expect(r).toMatchObject({ error: { code: 'session-stale' } })
    }
    expect(c.sent.map(msg => msg.kind)).toEqual(['bind-origin', 'bind-origin', 'bind-origin'])
    await follower.dispose()
  })

  it('evicts the oldest plan and forgets terminal denials but retains retryable plans', async () => {
    const { follower, api, b, channels } = fixture()
    value(await follower.connect(b))
    const { script } = channels[0]!
    const first = value(await api.propose(remove, b))
    for (let i = 0; i < 64; i++) {
      script.replies.plan = { ...plan, id: asId('next-' + i) }
      value(await api.propose(remove, b))
    }
    expect(api.matchesPlan(first)).toMatchObject({ error: { code: 'plan-not-found' } })
    for (const code of ['plan-expired', 'plan-mismatch', 'capability-used', 'already-committed', 'capability-invalid', 'request-conflict', 'cancel']) {
      script.denial = null
      const pending = value(await api.propose(remove, b))
      script.denial = { code: 'registry-contended', outcome: 'none' }
      expect(await api.submit(pending.id, token, request, b)).toMatchObject({ error: { code: 'registry-contended' } })
      expect(api.matchesPlan(pending)).toEqual(ok(true))
      if (code === 'cancel') {
        script.denial.code = 'already-committed'
        expect(await api.cancel(pending.id, b)).toMatchObject({ error: { code: 'already-committed' } })
      } else {
        script.denial.code = code
        expect(await api.submit(pending.id, token, request, b)).toMatchObject({ error: { code } })
      }
      expect(api.matchesPlan(pending)).toMatchObject({ error: { code: 'plan-not-found' } })
    }
    await follower.dispose()
  })
})

describe('Follower private reminder port', () => {
  const reminderView = { revision: 0, epoch: health, ignored: [], snoozed: [] }
  const read = { op: 'read', candidates: [] } as const
  const registration: HostRegistration = {
    runtime, binding: health, version: asU64('0'), domains: [
      { key, scope: barrier.scope, version: asU64('0'), use: 'grant', routes: [{ id: asId('route'), class: 'ordered' }] },
    ],
  }
  const sshInvocation = {
    call: asId(randomUUID()), origin: ref,
    env: { kind: 'ssh', environment: asId(randomUUID()), binding: fakeHash('env'), deployment: asId(randomUUID()) },
    tool: 'remote_preview', kind: 'preview', args: fakeHash('args'), policy: origin.policy,
    limits: fakeHash('limits'), targets: [],
  } as const

  function peerFixture(options: { strict?: (r: HostRegistration) => boolean; peer?: (r: HostRegistration) => boolean } = {}) {
    const transport = new FakeTransport(() => one)
    const channels: ReturnType<typeof channel>[] = []
    transport.attach = async () => {
      const next = channel()
      next.script.replies['worktree-reminders'] = reminderView
      channels.push(next)
      return ok(next.c)
    }
    const follower = createAuthorityFollower({ profile, health, transport,
      ...(options.strict ? { sshRegistrationCurrent: options.strict } : {}),
      ...(options.peer ? { reminderRegistrationPeer: options.peer } : {}) })
    return { follower, api: follower.facade, channels, b: fakeBudget() }
  }

  async function supervised(f: ReturnType<typeof peerFixture>) {
    value(await f.follower.connect(f.b))
    value(await f.api.register(registration, f.b))
    value(await f.api.bindOrigin(origin, f.b))
  }

  it('serves reminders through the peer check while SSH keeps the writer-lock gate', async () => {
    const f = peerFixture({ strict: () => false, peer: () => true })
    await supervised(f)
    expect(value(await f.follower.reminders(ref, f.b, read))).toEqual(reminderView)
    // The same coexisting Follower rejects private SSH admission through the
    // original gate — locally, before any 'ssh' request can reach the Owner.
    expect(await f.api.admitSsh!(sshInvocation, f.b)).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
    expect(f.channels[0]!.c.sent.map(msg => msg.kind)).toEqual(['register', 'bind-origin', 'worktree-reminders'])
    await f.follower.dispose()
  })

  it('refuses reminders when the peer observation is missing or lost', async () => {
    let intact = true
    const f = peerFixture({ strict: () => false, peer: () => intact })
    await supervised(f)
    value(await f.follower.reminders(ref, f.b, read))
    intact = false
    expect(await f.follower.reminders(ref, f.b, read)).toMatchObject({ error: { code: 'session-stale' } })
    intact = true
    expect(value(await f.follower.reminders(ref, f.b, read))).toEqual(reminderView)
    await f.follower.dispose()

    // Without the read-only observation the strict predicate alone stays fail-closed.
    const bare = peerFixture({ strict: () => false })
    await supervised(bare)
    expect(await bare.follower.reminders(ref, bare.b, read)).toMatchObject({ error: { code: 'session-stale' } })
    await bare.follower.dispose()

    // Without any supervised predicate no trusted reminder port exists at all.
    const plain = peerFixture()
    value(await plain.follower.connect(plain.b))
    value(await plain.api.register(registration, plain.b))
    value(await plain.api.bindOrigin(origin, plain.b))
    expect(await plain.follower.reminders(ref, plain.b, read)).toMatchObject({ error: { code: 'session-stale' } })
    await plain.follower.dispose()
  })

  it('refuses reminders once the generation is uncertain or a reply drifts', async () => {
    const f = peerFixture({ strict: () => false, peer: () => true })
    await supervised(f)
    const { script } = f.channels[0]!
    // A mutation denied with an unknown outcome marks the generation uncertain.
    script.denial = { code: 'timeout', outcome: 'unknown' }
    expect(await f.api.cancel(plan.id, f.b)).toMatchObject({ error: { code: 'outcome-unknown' } })
    script.denial = null
    expect(await f.follower.reminders(ref, f.b, read)).toMatchObject({ error: { code: 'session-stale' } })
    await f.follower.dispose()

    // An authenticated reply carrying another generation fences the channel.
    const g = peerFixture({ strict: () => false, peer: () => true })
    await supervised(g)
    g.channels[0]!.script.override = { gen: two }
    expect(await g.follower.reminders(ref, g.b, read)).toMatchObject({ error: { code: 'authority-changed' } })
    await expect.poll(() => g.channels[0]!.c.disposed).toBe(true)
    await g.follower.dispose()
  })
})
