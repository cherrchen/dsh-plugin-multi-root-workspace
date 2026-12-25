import { describe, expect, it } from 'vitest'
import { fail, ok, type Invocation } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createEnforcement,
  createPtcFence,
} from '@dsh-plugin-multi-root-workspace/execution/runtime'
import {
  asId,
  createFixtureEnforcement,
  createTestAuthority,
  directScope,
  testBudget,
  testInvocation,
} from '../support/execution-fixtures.ts'
import type { ExecutionScope } from '../../packages/execution/src/internal/scope.ts'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  return { promise, resolve, reject }
}

describe('withOperation and CD-A09 admission timing', () => {
  it('admits the invocation once before the body and expires the handle afterwards', async () => {
    const authority = createTestAuthority()
    const scope = directScope({ primary: '/primary' })
    const enforcement = createEnforcement({ authority: authority.authority, resolveScope: () => ok(scope) })
    const invocation = testInvocation()
    const order: string[] = []
    const originalAdmit = authority.authority.admit.bind(authority.authority)
    authority.authority.admit = async (input, budget) => {
      order.push('admit')
      return await originalAdmit(input, budget)
    }
    let observed: unknown
    let detached: unknown
    let handle: Parameters<typeof enforcement.operation>[0] | undefined
    const result = await enforcement.withOperation(invocation, testBudget(), async context => {
      order.push('body')
      handle = context
      observed = enforcement.operation(context)?.admission.call
      setTimeout(() => { detached = enforcement.operation(context) }, 0)
      return ok('done')
    })
    expect(result).toEqual(ok('done'))
    expect(order).toEqual(['admit', 'body'])
    expect(observed).toBe(invocation.call)
    expect(enforcement.operation(handle!)).toBeUndefined()
    expect(() => enforcement.assertActive(handle!)).toThrow(/expired/)
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(detached).toBeUndefined()
    expect(authority.state.calls).toEqual([invocation])
  })

  it('keeps live handles private to their creator even on collision', async () => {
    const authority = createTestAuthority().authority
    const scope = directScope({ primary: '/primary' })
    const owner = createEnforcement({ authority, resolveScope: () => ok(scope) })
    let bodies = 0
    const result = await owner.withOperation(testInvocation(), testBudget(), async handle => {
      const other = createEnforcement({ authority, resolveScope: () => ok(scope), newHandle: () => handle })
      expect(other.operation(handle)).toBeUndefined()
      expect(() => other.assertActive(handle)).toThrow(/expired/)
      expect(await other.withOperation(testInvocation(), testBudget(), async () => ok(++bodies)))
        .toMatchObject({ error: { code: 'stale-authorization' } })
      expect(owner.operation(handle)).toBeDefined()
      return ok('done')
    })
    expect(result).toEqual(ok('done'))
    expect(bodies).toBe(0)
  })

  it('does not start the body when admission is denied', async () => {
    const authority = createTestAuthority({ revoked: true, denyCode: 'authority-changed' })
    const scope = directScope({ primary: '/primary' })
    const enforcement = createEnforcement({ authority: authority.authority, resolveScope: () => ok(scope) })
    let ran = false
    const result = await enforcement.withOperation(testInvocation(), testBudget(), async () => {
      ran = true
      return ok('never')
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('authority-changed')
    expect(ran).toBe(false)
  })

  it('honours the deadline before admission and between admission and body', async () => {
    const authority = createTestAuthority()
    const scope = directScope({ primary: '/primary' })
    let now = 1000
    const enforcement = createEnforcement({
      authority: authority.authority,
      resolveScope: () => ok(scope),
      nowMonoMs: () => now,
    })
    const expired = await enforcement.withOperation(testInvocation(), { signal: new AbortController().signal, deadlineMonoMs: 999 }, async () => ok('never'))
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.error.code).toBe('timeout')
    expect(authority.state.calls).toHaveLength(0)

    const slowAuthority = createTestAuthority({
      admitOverride: async (invocation, budget) => {
        now = 2000
        return await createTestAuthority().authority.admit(invocation, budget)
      },
    })
    let bodyRan = false
    const late = await createEnforcement({ authority: slowAuthority.authority, resolveScope: () => ok(scope), nowMonoMs: () => now })
      .withOperation(testInvocation(), { signal: new AbortController().signal, deadlineMonoMs: 1500 }, async () => {
        bodyRan = true
        return ok('never')
      })
    expect(late.ok).toBe(false)
    if (!late.ok) expect(late.error.code).toBe('timeout')
    expect(bodyRan).toBe(false)

    const cancelledController = new AbortController()
    cancelledController.abort()
    const cancelled = await enforcement.withOperation(testInvocation(), { signal: cancelledController.signal, deadlineMonoMs: 5000 }, async () => ok('never'))
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) expect(cancelled.error.code).toBe('cancelled')
  })

  it('lets an admitted original operation finish after revocation while new admissions fail', async () => {
    const authority = createTestAuthority()
    const scope = directScope({ primary: '/primary' })
    const enforcement = createEnforcement({ authority: authority.authority, resolveScope: () => ok(scope) })
    const release = deferred<void>()
    const started = deferred<void>()
    const running = enforcement.withOperation(testInvocation(), testBudget(), async context => {
      started.resolve()
      await release.promise
      return ok(enforcement.operation(context)?.admission.call)
    })
    await started.promise
    authority.state.revoked = true
    const denied = await enforcement.withOperation(testInvocation(), testBudget(), async () => ok('new'))
    expect(denied.ok).toBe(false)
    release.resolve()
    const original = await running
    expect(original.ok).toBe(true)
    if (original.ok) expect(original.value).toBeDefined()
  })

  it('never replays an outcome-unknown admission and discards cancelled requests', async () => {
    let calls = 0
    const authority = createTestAuthority({
      admitOverride: async () => {
        calls += 1
        return fail('outcome-unknown', 'the admission outcome is unknown')
      },
    })
    const scope = directScope({ primary: '/primary' })
    const enforcement = createEnforcement({ authority: authority.authority, resolveScope: () => ok(scope) })
    let ran = false
    const first = await enforcement.withOperation(testInvocation(), testBudget(), async () => { ran = true; return ok('never') })
    expect(first.ok).toBe(false)
    if (!first.ok) expect(first.error.code).toBe('outcome-unknown')
    expect(ran).toBe(false)
    await enforcement.withOperation(testInvocation(), testBudget(), async () => ok('never'))
    expect(calls).toBe(2)
  })

  it('fails closed when scope resolution rejects the admitted call', async () => {
    const authority = createTestAuthority()
    const enforcement = createEnforcement({
      authority: authority.authority,
      resolveScope: () => fail('stale-authorization', 'scope drifted'),
    })
    let ran = false
    const result = await enforcement.withOperation(testInvocation(), testBudget(), async () => { ran = true; return ok('never') })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('stale-authorization')
    expect(ran).toBe(false)
  })
})

describe('persistent PTC launch bounds and private owner isolation', () => {
  function fixture(hostOverrides: Partial<Parameters<typeof createPtcFence>[0]['host']> = {}, scope = directScope({
    primary: '/primary',
    roots: [{ id: 'root-a', path: '/extra', access: 'read-write' }],
  })) {
    const authority = createTestAuthority()
    const fixtureEnforcement = createFixtureEnforcement(authority, scope)
    const internalOwners: object[] = []
    const externalOwners: object[] = []
    const stateLost: object[] = []
    const released: object[] = []
    const runtime = {}
    const host = {
      runtime,
      supportsPrivateOwnerIsolation: true,
      async run(_spec: unknown, internalOwner: object | undefined, context: { invocation: Invocation }) {
        if (internalOwner !== undefined) internalOwners.push(internalOwner)
        return ok({ owner: internalOwner, call: context.invocation.call })
      },
      async release(owner: object) { released.push(owner) },
      stateLost(owner: object) { stateLost.push(owner) },
      ...hostOverrides,
    }
    const origin = testInvocation().origin
    const fence = createPtcFence({
      enforcement: fixtureEnforcement.enforcement,
      host,
      resolveInvocation: input => ok(testInvocation({
        origin,
        tool: input.tool,
        kind: 'write',
        targets: input.spec.stateOwner === undefined ? [] : [{ member: asId('root-a'), components: [] }],
      })),
    })
    return { authority, enforcement: fixtureEnforcement, fence, host, internalOwners, externalOwners, stateLost, released }
  }

  it('does not retain one-shot owners and fences uncertain reuse until a successful release', async () => {
    let releaseAttempts = 0
    const { fence } = fixture({
      async release() { if (++releaseAttempts === 1) throw new Error('busy') },
      stateLost() { throw new Error('notification failed') },
    })
    expect((await fence.run({ tool: 'run_code' })).ok).toBe(true)
    expect(fence.list()).toEqual([])
    const stateOwner = {}
    expect((await fence.run({ stateOwner })).ok).toBe(true)
    expect((await fence.run({ stateOwner }, async () => { throw new Error('connection lost') })).ok).toBe(false)
    expect(await fence.run({ stateOwner })).toMatchObject({ error: { code: 'ptc-rebind-required' } })
    expect(await fence.release(stateOwner)).toMatchObject({ error: { code: 'ptc-release-failed' } })
    expect(fence.list()).toHaveLength(1)
    expect(await fence.release(stateOwner)).toEqual(ok({ released: true, stateLost: false }))
    expect(fence.list()).toEqual([])
  })

  it('binds a persistent run to its launch bound, isolates the internal owner and releases once', async () => {
    const { fence, internalOwners, stateLost, released } = fixture()
    const external = { name: 'external-owner' }
    const first = await fence.run({ stateOwner: external, tool: 'run_code' })
    expect(first.ok).toBe(true)
    const second = await fence.run({ stateOwner: external, tool: 'run_code' })
    expect(second.ok).toBe(true)
    expect(internalOwners).toHaveLength(2)
    expect(internalOwners[0]).toBe(internalOwners[1])
    expect(internalOwners[0]).not.toBe(external)
    expect(fence.binding(external)?.externalOwner).toBe(external)
    const releasedResult = await fence.release(external)
    expect(releasedResult.ok).toBe(true)
    if (releasedResult.ok) expect(releasedResult.value.stateLost).toBe(true)
    expect(released).toEqual([internalOwners[0]])
    expect(stateLost).toEqual([external])
    expect(fence.binding(external)).toBeUndefined()
    const secondRelease = await fence.release(external)
    expect(secondRelease.ok).toBe(false)
    if (!secondRelease.ok) expect(secondRelease.error.code).toBe('ptc-owner-mismatch')
  })

  it('rejects a changed launch bound, a missing isolation seam and one-shot approvals', async () => {
    const { fence, enforcement, internalOwners } = fixture()
    const external = {}
    const first = await fence.run({ stateOwner: external })
    expect(first.ok).toBe(true)
    enforcement.setScope(directScope({ primary: '/primary', roots: [{ id: 'root-a', path: '/extra', access: 'read-only' }] }))
    const tightened = await fence.run({ stateOwner: external })
    expect(tightened.ok).toBe(false)
    if (!tightened.ok) expect(tightened.error.code).toBe('ptc-rebind-required')
    expect(internalOwners).toHaveLength(1)

    const unsupportedAuthority = createTestAuthority()
    const unsupportedEnforcement = createFixtureEnforcement(unsupportedAuthority, directScope({ primary: '/primary' }))
    const unsupported = createPtcFence({
      enforcement: unsupportedEnforcement.enforcement,
      host: {
        runtime: {},
        supportsPrivateOwnerIsolation: false,
        async run() { throw new Error('must not run') },
      },
      resolveInvocation: () => ok(testInvocation()),
    })
    const variant = await unsupported.run({ stateOwner: {} })
    expect(variant.ok).toBe(false)
    if (!variant.ok) expect(variant.error.code).toBe('variant-unsupported')

    const approvalAuthority = createTestAuthority()
    const approvalEnforcement = createFixtureEnforcement(approvalAuthority, directScope({ primary: '/primary' }))
    let approvalRuns = 0
    const approvalFence = createPtcFence({
      enforcement: approvalEnforcement.enforcement,
      host: { runtime: {}, async run() { approvalRuns += 1; return ok(true) } },
      resolveInvocation: () => ok(testInvocation({ approval: asId('approval-1') })),
    })
    const approval = await approvalFence.run({ stateOwner: {} })
    expect(approval.ok).toBe(false)
    if (!approval.ok) expect(approval.error.code).toBe('ptc-rebind-required')
    expect(approvalRuns).toBe(0)
  })

  it('keeps an uncertain start conservative and refuses release while a run is pending', async () => {
    const gate = deferred<void>()
    const failedHost = {
      runtime: {},
      supportsPrivateOwnerIsolation: true,
      async release() {},
      async run(): Promise<never> { throw new Error('start unknown') },
    }
    const authority = createTestAuthority()
    const fixtureEnforcement = createFixtureEnforcement(authority, directScope({ primary: '/primary' }))
    const fence = createPtcFence({
      enforcement: fixtureEnforcement.enforcement,
      host: failedHost,
      resolveInvocation: () => ok(testInvocation()),
    })
    const owner = {}
    const failed = await fence.run({ stateOwner: owner })
    expect(failed.ok).toBe(false)
    const retry = await fence.run({ stateOwner: owner })
    expect(retry.ok).toBe(false)
    if (!retry.ok) expect(retry.error.code).toBe('ptc-rebind-required')

    const pendingAuthority = createTestAuthority()
    const pendingEnforcement = createFixtureEnforcement(pendingAuthority, directScope({ primary: '/primary' }))
    const pendingFence = createPtcFence({
      enforcement: pendingEnforcement.enforcement,
      host: {
        runtime: {},
        supportsPrivateOwnerIsolation: true,
        async release() {},
        async run() { await gate.promise; return ok('done') },
      },
      resolveInvocation: () => ok(testInvocation()),
    })
    const pendingOwner = {}
    const running = pendingFence.run({ stateOwner: pendingOwner })
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(await pendingFence.run({ stateOwner: pendingOwner })).toMatchObject({ error: { code: 'ptc-rebind-required' } })
    const release = await pendingFence.release(pendingOwner)
    expect(release.ok).toBe(false)
    if (!release.ok) expect(release.error.code).toBe('ptc-rebind-required')
    gate.resolve()
    expect((await running).ok).toBe(true)
    expect((await pendingFence.release(pendingOwner)).ok).toBe(true)
  })

  it('rejects a pre-cancelled operation before calling the authority', async () => {
    const { fence, authority } = fixture()
    const controller = new AbortController()
    controller.abort()
    const result = await fence.run({ stateOwner: {}, signal: controller.signal })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('cancelled')
    expect(authority.state.calls).toHaveLength(0)
  })
})

export type ExecutionScopeExportCheck = ExecutionScope
