import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { nativeTransportAvailability } from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import { ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { authorityFixtureDirectory, startAuthorityTestHost } from '../support/authority-host.ts'
import {
  bindManagedWorktreeTracker, consumeManagedReminders, guardReminderRevision,
} from '../../src/production/managed-worktree-tracker.ts'
import { SIDECAR_DIRECTORY } from '../../src/worktrees/sidecar.ts'

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

it('rejects an approved Worktree plan when an ordered reset precedes submit', async () => {
  const base = authorityFixtureDirectory('owner')
  const directory = (name: string) => {
    const path = join(base, name)
    mkdirSync(path, { mode: 0o700 })
    return path
  }
  const medium = directory('medium')
  const extra = directory('linked')
  const { hostRestricted } = await nativeTransportAvailability()
  const host = await startAuthorityTestHost({
    primaryRoot: directory('primary'), root: join(base, 'authority'),
    endpointDirectory: directory('endpoints'), allowRestricted: hostRestricted,
  })
  try {
    must(await host.register())
    must(await host.bindOrigin())
    const owner = host.authorityHost
    bindManagedWorktreeTracker(owner, medium)
    const view = must(await host.facade.management(host.origin, host.budget))
    const { session, epoch, hostRun } = host.origin
    const candidate = must(await host.facade.bindCandidate(extra, host.budget))
    let checks = 0
    const guard = guardReminderRevision(owner, view, {
      kind: 'add', path: extra, current: () => true, recheck: async () => { checks++; return ok(true) },
    }, { revision: 0, current: () => true })
    const plan = must(await owner.proposeWorktree!({
      kind: 'add', candidate, access: 'read-write', origin: { session, epoch, hostRun },
    }, guard, host.budget))
    const approved = must(await host.approve(plan))
    expect(checks).toBe(2)
    expect(existsSync(join(medium, SIDECAR_DIRECTORY))).toBe(false)
    let reset: number | undefined
    must(await owner.worktreeSnapshot!(host.origin, host.budget, async () => ok(true), current => {
      reset = consumeManagedReminders(owner, current, [], {
        op: 'reset', epoch: 'fixture', revision: 0, candidates: [],
      }, () => true)?.revision
    }))
    expect(reset).toBe(1)
    expect(await host.submit(plan, approved)).toMatchObject({ ok: false, error: { code: 'plan-mismatch' } })
    expect(checks).toBe(3)
    expect(must(await host.facade.management(host.origin, host.budget))).toEqual(view)
  } finally {
    await host.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
