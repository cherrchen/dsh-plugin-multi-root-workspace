import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  Access,
  AdmissionDomain,
  Budget,
  Id,
  Invocation,
  Key,
  Opaque,
  Origin,
  PlanExecution,
  Profile,
  RootEdit,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { LocalReferenceTable as ReferenceTable, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createWorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { createAuthorityOwner, type AuthorityOwner } from '../../packages/authority/src/owner.ts'
import { ZERO_U64 } from '../../packages/authority/src/plans.ts'
import {
  asId,
  FakeAuthorityStore,
  FakeLeaseProvider,
  FakePhysical,
  FakeTransport,
  fakeBudget,
  fakeHash,
} from '../support/authority-owner-fakes.ts'
import { createEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import {
  targetsForPaths,
  testInvocation,
  testScope,
  type TestOrigin,
} from '../support/execution-fixtures.ts'
import type { ExecutionScope } from '../../packages/execution/src/internal/scope.ts'

const STORE = 'store-execution-authority' as Key['store']

function originRef(origin: Origin): TestOrigin {
  return { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun }
}

function runtimeOf(profile: Profile) {
  return {
    run: profile.run,
    processInstance: fakeHash('process:' + profile.run),
    install: fakeHash('install'),
    bindingEpoch: profile.bindingEpoch,
    composition: fakeHash('composition'),
    compositionEpoch: '1' as U64,
    capabilityEpoch: '1' as U64,
    mode: 'native' as const,
    capabilities: fakeHash('capabilities'),
  }
}

type Harness = {
  owner: AuthorityOwner
  store: FakeAuthorityStore
  physical: FakePhysical
  candidates: ReferenceTable<string>
  proofs: ReferenceTable<PlanExecution>
  profile: Profile
  key: Key
  origin: Origin
  membershipId: Id
  base: string
  primary: string
  extra: string
  scope: ExecutionScope
  originRef: TestOrigin
  budget: () => Budget
  clock: { ms: number }
}

async function startHarness(): Promise<Harness> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-exec-authority-')))
  const primary = '/primary'
  const extra = '/root-rw'
  const profile: Profile = {
    id: asId(randomUUID()),
    store: STORE,
    bindingEpoch: '1' as U64,
    anchor: fakeHash('anchor'),
    run: asId(randomUUID()),
  }
  const keyResult = createWorkspaceKey(STORE, primary)
  if (!keyResult.ok) throw new Error(keyResult.error.message)
  const key = keyResult.value
  const candidates = new ReferenceTable<string>()
  const edits = new ReferenceTable<RootEdit>()
  const selections = new ReferenceTable<{ kind: 'restore'; members: readonly { member: Id; access: Access }[] }>()
  const proofs = new ReferenceTable<PlanExecution>()
  const physical = new FakePhysical(candidates)
  const store = new FakeAuthorityStore({ store: STORE, resolveProof: proof => proofs.resolve(proof) })
  store.identity.bind({
    profile: profile.id,
    locator: profile.anchor,
    anchor: profile.anchor,
    store: profile.store,
    epoch: profile.bindingEpoch,
    phase: 'active',
    operation: null,
    sourceStore: null,
  })
  const leaseProvider = new FakeLeaseProvider(STORE)
  const clock = { ms: Date.parse('2026-12-19T00:00:00.000Z') }
  const holder: { owner: AuthorityOwner | null } = { owner: null }
  const transport = new FakeTransport(() => holder.owner?.generation ?? ZERO_U64)
  const owner = createAuthorityOwner({
    profile,
    leaseProvider,
    openStore: async resolveProof => {
      store.setResolver(resolveProof)
      return ok(store)
    },
    proofs,
    transport,
    physical,
    candidates,
    edits,
    selections,
    now: () => clock.ms,
    newId: () => asId(randomUUID()),
    platform: 'darwin',
  })
  holder.owner = owner
  const started = await owner.start(fakeBudget())
  if (!started.ok) throw new Error(started.error.code + ': ' + started.error.message)
  const origin: Origin = {
    session: asId(randomUUID()),
    epoch: asId(randomUUID()),
    hostRun: profile.run,
    key,
    agent: asId(randomUUID()),
    cwd: key.primarySpelling,
    policy: fakeHash('policy'),
  }
  const budget = () => fakeBudget()
  const bound = await owner.facade.bindOrigin(origin, budget())
  if (!bound.ok) throw new Error(bound.error.code + ': ' + bound.error.message)
  const domain: AdmissionDomain = {
    key,
    scope: fakeHash('domain-scope'),
    version: ZERO_U64,
    use: 'grant',
    routes: [{ id: asId('ordered'), class: 'ordered' }],
  }
  const registered = await owner.facade.register({
    runtime: runtimeOf(profile),
    binding: fakeHash('binding:' + profile.run),
    version: ZERO_U64,
    domains: [domain],
  }, budget())
  if (!registered.ok) throw new Error(registered.error.code + ': ' + registered.error.message)

  physical.add(extra)
  const candidate = candidates.bind(extra)
  const plan = await owner.facade.propose({
    kind: 'add',
    candidate,
    access: 'read-write',
    origin: originRef(origin),
  }, budget())
  if (!plan.ok) throw new Error(plan.error.code + ': ' + plan.error.message)
  const interaction = await owner.facade.bindInteraction(plan.value.id, budget())
  if (!interaction.ok) throw new Error(interaction.error.code + ': ' + interaction.error.message)
  const token = await owner.facade.approve(plan.value.id, interaction.value, budget())
  if (!token.ok) throw new Error(token.error.code + ': ' + token.error.message)
  const submitted = await owner.facade.submit(plan.value.id, token.value, asId(randomUUID()), budget())
  if (!submitted.ok) throw new Error(submitted.error.code + ': ' + submitted.error.message)
  const view = await owner.facade.list(origin, budget())
  if (!view.ok) throw new Error(view.error.code + ': ' + view.error.message)
  const membershipId = view.value.rows[0]!.id
  const scope = testScope({
    primary,
    roots: [{ id: membershipId, path: extra, access: 'read-write' }],
    mode: 'enhanced',
    sessionMode: 'workspace-write',
    platform: 'darwin',
    tempRoots: [],
  })
  return {
    owner,
    store,
    physical,
    candidates,
    proofs,
    profile,
    key,
    origin,
    membershipId,
    base,
    primary,
    extra,
    scope,
    originRef: originRef(origin),
    budget,
    clock,
  }
}

let active: Harness | null = null

beforeEach(async () => {
  active = await startHarness()
})

afterEach(async () => {
  if (active !== null) {
    await active.owner.dispose()
    rmSync(active.base, { recursive: true, force: true })
  }
  active = null
})

function writeInvocation(harness: Harness, targetPath: string, callId = asId(randomUUID())): Invocation {
  const normalized = targetPath.replaceAll('\\', '/')
  return testInvocation({
    origin: harness.originRef,
    call: callId,
    tool: 'write',
    kind: 'write',
    targets: targetsForPaths(harness.scope, [normalized]),
  })
}

describe('S6-3 withOperation over the real S6-2 Authority', () => {
  it('admits one ordered snapshot before the body and releases it in finally', async () => {
    const harness = active!
    const commitsBefore = harness.store.commitCalls
    const enforcement = createEnforcement({
      authority: harness.owner.facade,
      resolveScope: () => ok(harness.scope),
    })
    let handle: Opaque | undefined
    let operationDuringBody: unknown
    const seen = await enforcement.withOperation(
      writeInvocation(harness, join(harness.extra, 'file.txt')),
      harness.budget(),
      async context => {
        handle = context
        operationDuringBody = enforcement.operation(context)
        return ok('body-ran')
      },
    )
    expect(seen).toEqual(ok('body-ran'))
    expect(operationDuringBody).toBeDefined()
    expect(enforcement.operation(handle!)).toBeUndefined()
    expect(harness.store.commitCalls).toBe(commitsBefore)

    let detachedHandle: Opaque | undefined
    const detachedRead = new Promise<unknown>(resolve => {
      setTimeout(() => resolve(detachedHandle === undefined ? undefined : enforcement.operation(detachedHandle)), 5)
    })
    const failed = await enforcement.withOperation(
      writeInvocation(harness, join(harness.extra, 'detached.txt')),
      harness.budget(),
      async context => {
        detachedHandle = context
        throw new Error('body failed')
      },
    )
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error.code).toBe('operation-failed')
    expect(enforcement.operation(detachedHandle!)).toBeUndefined()
    expect(await detachedRead).toBeUndefined()
  })

  it('lets an admitted original operation finish after revocation while new admissions fail', async () => {
    const harness = active!
    const enforcement = createEnforcement({
      authority: harness.owner.facade,
      resolveScope: () => ok(harness.scope),
    })
    let started!: () => void
    const bodyStarted = new Promise<void>(resolve => { started = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const running = enforcement.withOperation(
      writeInvocation(harness, join(harness.extra, 'running.txt')),
      harness.budget(),
      async () => {
        started()
        await gate
        return ok('completed')
      },
    )
    await bodyStarted
    const plan = await harness.owner.facade.propose({
      kind: 'access',
      member: harness.membershipId,
      access: 'read-only',
      origin: originRef(harness.origin),
    }, harness.budget())
    if (!plan.ok) throw new Error(plan.error.code + ': ' + plan.error.message)
    const interaction = await harness.owner.facade.bindInteraction(plan.value.id, harness.budget())
    if (!interaction.ok) throw new Error(interaction.error.code + ': ' + interaction.error.message)
    const token = await harness.owner.facade.approve(plan.value.id, interaction.value, harness.budget())
    if (!token.ok) throw new Error(token.error.code + ': ' + token.error.message)
    const committed = await harness.owner.facade.submit(plan.value.id, token.value, asId(randomUUID()), harness.budget())
    expect(committed.ok).toBe(true)

    const denied = await enforcement.withOperation(
      writeInvocation(harness, join(harness.extra, 'after-revoke.txt')),
      harness.budget(),
      async () => ok('should not run'),
    )
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('admission-denied')
    release()
    expect(await running).toEqual(ok('completed'))
  })

  it('checks deadlines and cancellation before admission and between admission and the body', async () => {
    const harness = active!
    let admitCalls = 0
    let forceExpired = false
    const authority = {
      async admit(invocation: Invocation, budget: Budget) {
        admitCalls += 1
        if (forceExpired) {
          harness.clock.ms += 10_000
          return await harness.owner.facade.admit(invocation, {
            signal: budget.signal,
            deadlineMonoMs: harness.clock.ms + 60_000,
          })
        }
        return await harness.owner.facade.admit(invocation, budget)
      },
    }
    const enforcement = createEnforcement({
      authority,
      resolveScope: () => ok(harness.scope),
      nowMonoMs: () => harness.clock.ms,
    })
    let bodyCalls = 0
    const aborted = new AbortController()
    aborted.abort()
    const cancelled = await enforcement.withOperation(
      writeInvocation(harness, join(harness.extra, 'cancelled.txt')),
      { signal: aborted.signal, deadlineMonoMs: harness.clock.ms + 5_000 },
      async () => {
        bodyCalls += 1
        return ok('never')
      },
    )
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) expect(cancelled.error.code).toBe('cancelled')
    const expired = await enforcement.withOperation(
      writeInvocation(harness, join(harness.extra, 'expired.txt')),
      { signal: new AbortController().signal, deadlineMonoMs: harness.clock.ms - 1 },
      async () => {
        bodyCalls += 1
        return ok('never')
      },
    )
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.error.code).toBe('timeout')
    expect(admitCalls).toBe(0)
    expect(bodyCalls).toBe(0)

    forceExpired = true
    const straddled = await enforcement.withOperation(
      writeInvocation(harness, join(harness.extra, 'straddled.txt')),
      { signal: new AbortController().signal, deadlineMonoMs: harness.clock.ms + 5_000 },
      async () => {
        bodyCalls += 1
        return ok('never')
      },
    )
    expect(straddled.ok).toBe(false)
    if (!straddled.ok) expect(straddled.error.code).toBe('timeout')
    expect(admitCalls).toBe(1)
    expect(bodyCalls).toBe(0)
  })

  it('re-admits nested, parallel and later calls without inheriting the parent snapshot', async () => {
    const harness = active!
    let admitCalls = 0
    const authority = {
      async admit(invocation: Invocation, budget: Budget) {
        admitCalls += 1
        return await harness.owner.facade.admit(invocation, budget)
      },
    }
    const enforcement = createEnforcement({
      authority,
      resolveScope: () => ok(harness.scope),
    })
    const outerCall = asId(randomUUID())
    const innerCall = asId(randomUUID())
    let nestedHandle: Opaque | undefined
    const outer = await enforcement.withOperation(
      writeInvocation(harness, join(harness.extra, 'outer.txt'), outerCall),
      harness.budget(),
      async outerHandle => {
        const nested = await enforcement.withOperation(
          writeInvocation(harness, join(harness.extra, 'inner.txt'), innerCall),
          harness.budget(),
          async innerHandle => {
            nestedHandle = innerHandle
            expect(enforcement.operation(innerHandle)?.invocation.call).toBe(innerCall)
            expect(enforcement.operation(innerHandle)?.invocation.call).not.toBe(outerCall)
            return ok('inner')
          },
        )
        expect(nested).toEqual(ok('inner'))
        expect(enforcement.operation(nestedHandle!)).toBeUndefined()
        expect(enforcement.operation(outerHandle)?.invocation.call).toBe(outerCall)
        return ok('outer')
      },
    )
    expect(outer).toEqual(ok('outer'))
    expect(admitCalls).toBe(2)

    const parallel = await Promise.all([
      enforcement.withOperation(writeInvocation(harness, join(harness.extra, 'p1.txt')), harness.budget(), async () => ok('p1')),
      enforcement.withOperation(writeInvocation(harness, join(harness.extra, 'p2.txt')), harness.budget(), async () => ok('p2')),
    ])
    expect(parallel).toEqual([ok('p1'), ok('p2')])
    expect(admitCalls).toBe(4)
  })
})
