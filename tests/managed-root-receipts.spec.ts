/**
 * Managed-root receipt regressions: same-key interleavings the sequential
 * suites cannot reach.
 *
 * Part A drives the real `nativeRequest`/`rootsViewOf` path in src/command.ts
 * through BOTH consumers (the PANEL_CHANNEL handler and the
 * `/workspace-folders` command handler) with the managed-authority seams
 * mocked. A `list` whose serialized projection read lands AFTER a commit on
 * the same session key must carry the CURRENT registration, a projection
 * answered under a foreign key is refused, and a stale initial-read reply
 * that arrives late cannot leak into the delivered view — the projected list
 * is always taken from the post-commit re-read, so the old authorization is
 * invalidated for exactly the session that committed, and nothing else.
 *
 * Part B exercises the real `changeInstalledRoot` in
 * src/production/managed-change.ts over scripted live-session and facade
 * seams. The audited boundaries: one pending confirmation slot per root
 * context, a view keyed to another workspace refused before any boundary
 * call, revision drift rejected at the propose boundary and at the
 * post-confirm re-read, and the receipt verdicts — a submit whose transport
 * failed is recovered only by a verified receipt, while a submit ack alone
 * never proves the commit. The minted request id is the only correlation the
 * caller ever sees.
 *
 * Everything is local and synthetic: an in-process Context, spied module
 * seams, scripted views. No browser, SSH, credentials, network, or timing.
 */
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { apply } from '../src/command.ts'
import { PANEL_CHANNEL } from '../src/contract.ts'
import * as installed from '../src/production/installed-authority.ts'
import * as gate from '../src/production/root-gate.ts'
import * as changes from '../src/production/managed-change.ts'
import * as rootContext from '../src/production/root-context.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'

afterEach(() => { vi.restoreAllMocks() })

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void }
function deferred<T>(): Deferred<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  return { promise, resolve, reject }
}

/** The managed seams, plus the two real consumers the host registers. */
async function setup() {
  const fixture = createFixtureWorkspace('managed-root-receipts')
  const ctx = new Context()
  const sessionId = 's-1'
  const session = { id: sessionId, header: { cwd: fixture.workspace } }
  const path = join(fixture.base, 'additional')
  const id = '1ca05eed-d386-41d9-843e-5f8b3b0dcab7'
  const controller = { host: { precheck: () => ({ ok: true }) }, canOfferWrite: () => true, confirm: vi.fn() }
  const startup = { launch: { supervisedEntry: true }, management: controller, retired: false }
  vi.spyOn(installed, 'installedAuthority').mockReturnValue(startup as never)
  vi.spyOn(gate, 'rootOriginOf')
    .mockReturnValue({ ok: true, value: { epoch: 1, hostRun: 'run' } } as never)
  const member = { id, state: 'available', access: 'read-write' }
  const row = { member, path, restoreRequired: false, addedAt: 1, storedAlias: 'docs', aliasId: 'alias', skillsEnabled: false }
  const key = { primarySpelling: fixture.workspace }
  const rev = (n: string, rows: unknown[] = [row]) => ({ key, version: { rev: n, gen: '1' }, rows })
  // The serialized management reads are a script this spec writes outright;
  // 'held' steps park until the test releases them, so the interleaving is
  // deterministic instead of scheduled.
  const queue: Array<{ value: unknown } | { held: Deferred<unknown> }> = []
  const read = vi.spyOn(gate, 'readInstalledRoots').mockImplementation(() => {
    const step = queue.shift()
    if (step === undefined) throw new Error('unscripted management read')
    if ('held' in step) return step.held.promise as never
    return Promise.resolve(step.value) as never
  })
  const hold = () => {
    const gate = deferred<unknown>()
    queue.push({ held: gate })
    return gate
  }
  const answer = (value: unknown) => { queue.push({ value }) }
  const change = vi.spyOn(changes, 'changeInstalledRoot')
    .mockResolvedValue({ ok: true, value: { request: id } } as never)
  vi.spyOn(changes, 'cancelRootChange').mockReturnValue(true)
  const commands = new Map<string, CommandDefinition>()
  type Handler = (endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>
  const handlers = new Map<string, Handler>()
  ctx.provide('commands', { register: (command: CommandDefinition) => commands.set(command.name, command) } as never)
  const live = { mode: 'workspace-write', cwd: fixture.workspace }
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: live.mode }) } as never)
  ctx.provide('workingDirectory' as never, { get: () => live.cwd } as never)
  ctx.provide('sessionPersistence' as never, { stat: vi.fn(async () => undefined) } as never)
  ctx.provide('sessions', { get: (key: string) => key === sessionId ? session : undefined } as never)
  ctx.provide('webServer', {} as never)
  ctx.provide('connection', { rpc: { handle: (key: string, handler: Handler) => {
    handlers.set(key, handler)
    return async () => { handlers.delete(key) }
  } } } as never)
  await ctx.plugin({ name: 'managed-root-receipts', apply })
  const run = async (rawInput: string) => commands.get('workspace-folders')!.handler({
    rawInput, agent: { session }, signal: new AbortController().signal,
  } as never)
  const panel = async (endpoint: string, fields = {}) => handlers.get(PANEL_CHANNEL)!(endpoint, { sessionId, ...fields })
  const reads = () => read.mock.calls.length
  return { run, panel, read, reads, answer, hold, change, id, path, key, rev, row,
    dispose: async () => { await ctx.fiber.dispose(); fixture.dispose() } }
}

describe('same-key list × commit interleave through the shared host path', () => {
  it('a late list answer carries the registration as of its own projection read (panel)', async () => {
    const h = await setup()
    try {
      h.answer({ ok: true, value: h.rev('1') })          // list: initial read
      const held = h.hold()                             // list: projection read, parked
      const listPromise = h.panel('list')
      await vi.waitFor(() => { expect(h.reads()).toBe(2) })
      h.answer({ ok: true, value: h.rev('1') })          // remove: initial read (pre-commit)
      h.answer({ ok: true, value: h.rev('2', []) })      // remove: post-commit projection
      const removed = await h.panel('remove', { id: h.id })
      expect(removed).toMatchObject({ ok: true, value: { count: 0, roots: [] } })
      held.resolve({ ok: true, value: h.rev('2', []) }) // the late list now reads rev2
      const listed = await listPromise
      // The parked request started BEFORE the commit, yet the answer is the
      // post-commit registration — never the rev-1 snapshot it began with.
      expect(listed).toMatchObject({ ok: true, value: { count: 0, roots: [] } })
      expect((listed as { value: { roots: { id: string }[] } }).value.roots.some(row => row.id === h.id)).toBe(false)
      expect(h.reads()).toBe(4)
    } finally { await h.dispose() }
  })

  it('a late list answer carries the registration as of its own projection read (command)', async () => {
    const h = await setup()
    try {
      h.answer({ ok: true, value: h.rev('1') })
      const held = h.hold()
      const listPromise = h.run('list')
      await vi.waitFor(() => { expect(h.reads()).toBe(2) })
      h.answer({ ok: true, value: h.rev('1') })
      h.answer({ ok: true, value: h.rev('2', []) })
      const removed = await h.run('remove 1')
      expect(removed).toMatchObject({ kind: 'success' })
      held.resolve({ ok: true, value: h.rev('2', []) })
      const listed = await listPromise
      expect(listed).toMatchObject({ kind: 'success', text: expect.stringContaining('No additional roots') })
      expect((listed as { text: string }).text).not.toContain(h.path)
      expect(h.reads()).toBe(4)
    } finally { await h.dispose() }
  })

  it('refuses a projection answered under a foreign key (panel and command)', async () => {
    const h = await setup()
    try {
      h.answer({ ok: true, value: h.rev('1') })
      h.answer({ ok: true, value: { key: { primarySpelling: '/other/primary' }, version: { rev: '1', gen: '1' }, rows: [] } })
      expect(await h.panel('list')).toMatchObject({ ok: false, error: { code: 'storage-unavailable' } })
      h.answer({ ok: true, value: h.rev('1') })
      h.answer({ ok: true, value: { key: { primarySpelling: '/other/primary' }, version: { rev: '1', gen: '1' }, rows: [] } })
      expect(await h.run('list')).toMatchObject({ kind: 'error', text: expect.stringContaining('storage-unavailable') })
      expect(h.reads()).toBe(4)
    } finally { await h.dispose() }
  })

  it('an initial read answered stale after the commit cannot leak into the projected list', async () => {
    const h = await setup()
    try {
      // remove commits while a second same-key list is parked on its FIRST
      // read. That read is then answered with the pre-commit revision — an
      // old reply arriving late — yet the projection re-read still delivers
      // the current registration.
      h.answer({ ok: true, value: h.rev('1') })          // remove: initial read
      const held = h.hold()                             // list: initial read, parked
      h.answer({ ok: true, value: h.rev('2', []) })      // remove: post-commit projection
      h.answer({ ok: true, value: h.rev('2', []) })      // list: projection read
      const removePromise = h.panel('remove', { id: h.id })
      await vi.waitFor(() => { expect(h.reads()).toBe(1) })
      const listPromise = h.panel('list')
      await vi.waitFor(() => { expect(h.reads()).toBe(2) })
      const removed = await removePromise
      expect(removed).toMatchObject({ ok: true, value: { count: 0, roots: [] } })
      held.resolve({ ok: true, value: h.rev('1') })      // the OLD revision lands after the commit
      const listed = await listPromise
      expect(listed).toMatchObject({ ok: true, value: { count: 0, roots: [] } })
      expect(h.reads()).toBe(4)
    } finally { await h.dispose() }
  })
})

/**
 * The real changeInstalledRoot over scripted live-session and facade seams.
 * One ManagedHost, one origin key, every boundary call recorded.
 */
function managedFixture() {
  const rootCtx = new Context()
  onTestFinished(async () => { await rootCtx.fiber.dispose() })
  const key = { primarySpelling: '/repos/primary' }
  const view = { key, version: { rev: '1', gen: '1' }, rows: [{ member: { id: 'm-1' } }] }
  const plan = { id: 'plan-1', digest: 'd'.repeat(64), version: view.version }
  const receiptOf = (request: string) => ({ request, id: 'receipt-1', rev: '2', digest: plan.digest })
  const api = {
    propose: vi.fn(async () => ({ ok: true, value: plan })),
    bindCandidate: vi.fn(),
    bindEdit: vi.fn(),
    bindSelection: vi.fn(),
    bindInteraction: vi.fn(async () => ({ ok: true, value: 'interaction-1' })),
    approve: vi.fn(async () => ({ ok: true, value: 'approved-1' })),
    submit: vi.fn(async (_plan: unknown, _token: unknown, request: string) => ({ ok: true, value: receiptOf(request) })),
    receipt: vi.fn(async (_origin: unknown, request: string) => ({ ok: true, value: receiptOf(request) })),
    management: vi.fn(async () => ({ ok: true, value: { version: { rev: '2', gen: '1' } } })),
    cancel: vi.fn(async () => ({ ok: true, value: undefined })),
    disconnect: vi.fn(async () => ({ ok: true, value: undefined })),
  }
  const binding = { hostRun: 'run', install: 'install-1' }
  const managed = {
    precheck: () => ({ ok: true }),
    binding,
    authority: { propose: api.propose },
    profile: { id: 'profile-1', bindingEpoch: 'epoch-1' },
  }
  const controller: { host: typeof managed; confirm?: changes.ConfirmRoots } = { host: managed }
  const host = { facade: api, binding, connected: true, captureConnection: () => () => true }
  const startup = { host, management: controller, launch: { supervisedEntry: true, ticket: {} }, retired: false }
  vi.spyOn(rootContext, 'productionRootContext').mockReturnValue(rootCtx)
  vi.spyOn(installed, 'installedAuthority').mockImplementation((ctx: unknown) => (ctx === rootCtx ? startup : undefined) as never)
  const live = { session: { id: 's-1' } }
  vi.spyOn(gate, 'resolveRootLiveSession').mockReturnValue({ ok: true, value: live } as never)
  const origin = { key }
  const originOf = vi.spyOn(gate, 'managedSessionOrigin').mockReturnValue(origin as never)
  vi.spyOn(gate, 'recheckLiveSession').mockReturnValue({ ok: true, value: live } as never)
  vi.spyOn(gate, 'rootHostSessions').mockReturnValue([])
  const read = vi.spyOn(gate, 'readInstalledRoots').mockResolvedValue({ ok: true, value: view } as never)
  const ref = { hostRun: 'run', key }
  const signal = new AbortController().signal
  const requests: string[] = []
  const released = deferred<void>()
  const entered = deferred<void>()
  const confirm: changes.ConfirmRoots = async review => {
    requests.push(review.request)
    entered.resolve()
    await released.promise
    return { id: review.plan.id, digest: review.plan.digest, request: review.request }
  }
  controller.confirm = confirm
  const call = (member = 'm-1') => changes.changeInstalledRoot(
    rootCtx, managed as never, ref as never, view as never,
    { kind: 'remove', member } as never, confirm, signal)
  return { rootCtx, key, view, plan, api, managed, controller, startup, ref, signal, requests, released, entered, confirm, call, originOf, read }
}

describe('changeInstalledRoot same-key serialization and receipt verdicts', () => {
  it('serializes one pending confirmation per root context and releases the slot', async () => {
    const f = managedFixture()
    const first = f.call('m-1')
    await f.entered.promise
    const second = await f.call('m-2')
    expect(second).toMatchObject({ ok: false, error: { code: 'registry-contended' } })
    expect(f.api.propose).toHaveBeenCalledTimes(1)      // the contender never proposed
    expect(f.requests).toHaveLength(1)
    f.released.resolve()
    const one = await first
    expect(one).toMatchObject({ ok: true, value: { request: f.requests[0], rev: '2', digest: f.plan.digest } })
    // The released slot admits the next same-key change, with a NEW request id.
    const third = await f.call('m-1')
    expect(third).toMatchObject({ ok: true })
    expect(f.requests).toHaveLength(2)
    expect((third as { value: { request: string } }).value.request).toBe(f.requests[1])
    expect(f.requests[1]).not.toBe(f.requests[0])
    expect(f.api.submit).toHaveBeenCalledTimes(2)
    expect(f.api.propose).toHaveBeenCalledTimes(2)
  })

  it('refuses a view keyed to a different workspace before any boundary call', async () => {
    const f = managedFixture()
    f.originOf.mockReturnValue({ key: { primarySpelling: '/other/workspace' } } as never)
    const result = await f.call()
    expect(result).toMatchObject({ ok: false, error: { code: 'session-stale' } })
    expect(f.api.propose).not.toHaveBeenCalled()
    expect(f.api.submit).not.toHaveBeenCalled()
    expect(f.requests).toHaveLength(0)
  })

  it('rejects a plan minted against another revision and cancels it (propose boundary)', async () => {
    const f = managedFixture()
    const stalePlan = { ...f.plan, id: 'plan-stale', version: { rev: '9', gen: '1' } }
    f.api.propose.mockResolvedValueOnce({ ok: true, value: stalePlan } as never)
    f.released.resolve()
    const result = await f.call()
    expect(result).toMatchObject({ ok: false, error: { code: 'revision-conflict' } })
    expect(f.api.cancel).toHaveBeenCalledWith('plan-stale', expect.anything())
    expect(f.api.bindInteraction).not.toHaveBeenCalled()
    expect(f.api.submit).not.toHaveBeenCalled()
    expect(f.requests).toHaveLength(0)
  })

  it('rejects the change when the re-read view drifted during confirmation', async () => {
    const f = managedFixture()
    f.read.mockResolvedValueOnce({ ok: true, value: { ...f.view, version: { rev: '2', gen: '1' } } } as never)
    f.released.resolve()
    const result = await f.call()
    expect(result).toMatchObject({ ok: false, error: { code: 'revision-conflict' } })
    expect(f.api.cancel).toHaveBeenCalledWith('plan-1', expect.anything())
    expect(f.api.approve).not.toHaveBeenCalled()
    expect(f.api.submit).not.toHaveBeenCalled()
    expect(f.requests).toHaveLength(1)                  // the confirmation did review it
  })

  it('recovers a committed change whose submit transport failed, only via the receipt', async () => {
    const f = managedFixture()
    f.api.submit.mockRejectedValueOnce(new Error('socket dropped'))
    f.released.resolve()
    const result = await f.call()
    expect(result).toMatchObject({ ok: true, value: { request: f.requests[0], rev: '2', digest: f.plan.digest } })
    expect(f.api.receipt).toHaveBeenCalledTimes(1)
    expect(f.api.management).toHaveBeenCalledTimes(1)   // recovered view re-verified at receipt rev
  })

  it('answers outcome-unknown with the minted request when submit timed out and no receipt exists', async () => {
    const f = managedFixture()
    f.api.submit.mockResolvedValueOnce({ ok: false, error: { code: 'timeout', message: 'timed out' } } as never)
    f.api.receipt.mockResolvedValueOnce({ ok: true, value: undefined } as never)
    f.released.resolve()
    const result = await f.call()
    expect(result).toMatchObject({ ok: false, error: { code: 'outcome-unknown', correlation: f.requests[0] } })
    expect(f.api.submit).toHaveBeenCalledTimes(1)       // never replayed
    expect(f.api.cancel).toHaveBeenCalledWith('plan-1', expect.anything())
  })

  it('a submit ack without a verified receipt is still outcome-unknown, never success', async () => {
    const f = managedFixture()
    f.api.receipt.mockResolvedValueOnce({ ok: true, value: undefined } as never)
    f.released.resolve()
    const result = await f.call()
    expect(result).toMatchObject({ ok: false, error: { code: 'outcome-unknown', correlation: f.requests[0] } })
    expect(f.api.submit).toHaveBeenCalledTimes(1)
    expect(f.api.cancel).not.toHaveBeenCalled()         // already submitted: the plan is not discarded
  })
})
