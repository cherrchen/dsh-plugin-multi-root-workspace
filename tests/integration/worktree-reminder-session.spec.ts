import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import { ok, type Id, type OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createWorktreesFeature } from '@dsh-plugin-multi-root-workspace/features/worktrees'
import type { AuthorityHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { attachReminders, managedWorktreeDiscovery } from '../../packages/distribution/src/internal/managed-worktrees.ts'
import { installedSessionRef, removeInstalledSession, sessionProposalRef, sessionProposalSource } from '../../src/production/managed-session-ids.ts'
import { matchesReminder } from '../../packages/authority/src/protocol.ts'

it('binds a first reset using the original DSH Session and drops late and former aliases', async () => {
  const hostRun = randomUUID() as Id
  const facade = { propose: vi.fn() }
  const authority = { facade, role: 'follower', profile: { run: hostRun }, generation: '1',
    connected: true, businessReady: true, captureConnection: () => () => true } as unknown as AuthorityHost
  const session = {} as Session
  const ref = sessionProposalSource(authority, session, { session: 'dsh-name' as Id, hostRun, epoch: randomUUID() as Id })
  const mapped = installedSessionRef(authority, session, ref, () => true)
  if (!mapped.ok) throw new Error(mapped.error.code)
  expect(mapped.value.session).not.toBe(ref.session)
  let enabled = true
  const worktrees = createWorktreesFeature({ settings: { enabled: () => enabled } })
  const management = vi.fn(async () => ok({}))
  const discover = managedWorktreeDiscovery(
    { authority: facade, binding: { role: 'follower' }, precheck: () => ok(true) } as never,
    { worktrees } as never,
    { requirements: [{ operation: 'worktree', all: ['worktree.proof'] }] } as never,
    () => true, () => ok({ current: () => true, management } as never), () => { throw new Error('unexpected dispatch') },
  )
  const epoch = 'a'.repeat(64)
  let late = false
  const reminders = vi.fn(async (wire: OriginRef, _budget: unknown, input: { op: string }) => {
    expect(wire).toBe(mapped.value)
    expect(management).toHaveBeenCalled()
    if (late) removeInstalledSession(authority, session, ref.epoch)
    return ok({ epoch, revision: input.op === 'read' ? 0 : 1, ignored: [], snoozed: [] })
  })
  const peer = { facade, reminders } as never
  const translate = (source: OriginRef) => sessionProposalRef(authority, source)
  expect(attachReminders(discover, authority, peer, () => undefined, translate)).toBe(true)
  expect(attachReminders(discover, authority, peer, () => undefined, translate)).toBe(false)
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 5000 }
  const read = { op: 'read', candidates: [] } as const
  const reset = { op: 'reset', candidates: [], epoch, revision: 0 } as const
  expect((await discover.reminders({ ...ref }, budget, read)).ok).toBe(false)
  expect((await discover.reminders(ref, budget, reset)).ok).toBe(false)
  expect((await discover.reminders(ref, budget, read)).ok).toBe(true)
  expect((await discover.reminders(ref, budget, reset)).ok).toBe(true)
  enabled = false
  worktrees.syncSettings()
  enabled = true
  expect((await discover.reminders(ref, budget, reset)).ok).toBe(false)
  late = true
  expect((await discover.reminders(ref, budget, read)).ok).toBe(false)
  expect((await discover.reminders(ref, budget, read)).ok).toBe(false)
  expect(reminders).toHaveBeenCalledTimes(3)
  expect(facade.propose).not.toHaveBeenCalled()
})

it('accepts exactly one revision step and no unrelated reminder ids', () => {
  const epoch = 'a'.repeat(64)
  const request = { op: 'reset', candidates: [], epoch, revision: 4 } as const
  const view = { epoch, revision: 5, ignored: [], snoozed: [] }
  expect(matchesReminder(request, view)).toBe(true)
  for (const revision of [3, 4, 6]) expect(matchesReminder(request, { ...view, revision })).toBe(false)
  expect(matchesReminder(request, { ...view, ignored: [randomUUID()] })).toBe(false)
})
