/**
 * Permanent regression for the cold-Owner ordered-retirement witness on a
 * REAL installed Authority attachment.
 *
 * `attachInstalledAuthority` → `boundaries.coldOwnerExit` → `inactiveOwners`
 * → owner `orderedInstallation` → `controlledRetirement` is the only `retire`
 * path that accepts a sealed frame without Adapter closure records, and only
 * while the private witness reports the supervisor's exact managed Host as
 * disposed, cleaned and signal-aborted. Nothing here mocks that chain: the
 * only synthesized inputs are the witness record and the guard callbacks —
 * see `tests/support/installed-owner-retirement.ts` for the simulated
 * boundary of the installation witness.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostRetirement, Id, U64 } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { attachInstalledAuthority, type AuthorityHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import {
  createInstalledOwnerFixture,
  establishInstalledOwner,
  must,
  startPlainRetirementControl,
  type InstalledOwnerExit,
  type InstalledOwnerFixture,
} from '../support/installed-owner-retirement.ts'

type Established = { f: InstalledOwnerFixture; exit: InstalledOwnerExit }

const fixtures: InstalledOwnerFixture[] = []

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) await fixture.dispose()
})

async function established(): Promise<Established> {
  const f = await createInstalledOwnerFixture()
  fixtures.push(f)
  const exit = await establishInstalledOwner(f)
  return { f, exit }
}

describe('cold installed-attachment ordered retirement witness', () => {
  it('accepts the sealed retirement only after the managed Host is really gone', async () => {
    const { f } = await established()
    // While the supervised Host still serves, the same frame is refused and
    // the durable row is untouched — the witness never matures early.
    expect(await f.retire()).toMatchObject({ ok: false, error: { code: 'retirement-incomplete' } })
    expect(f.runRow()).toMatchObject({ phase: 'held', version: 1, proof: null })
    await f.managed.dispose()
    f.controller.abort()
    const result = await f.retire()
    expect(result).toMatchObject({ ok: true, value: '2' })
    expect(f.runRow()).toMatchObject({ phase: 'retired', version: 2, proof: 32 })
    // The retired run is closed for re-registration under the same run id.
    expect(await f.host.facade.register(f.registration('2' as U64), f.launch.budget))
      .toMatchObject({ ok: false, error: { code: 'host-run-retired' } })
  })

  it.each([
    ['absent exit record', async ({ f }: Established) => {
      f.slot.exit = undefined
    }],
    ['foreign owner reference', async ({ f, exit }) => {
      f.slot.exit = { ...exit, owner: {} as AuthorityHost }
    }],
    ['managed host still serving', async () => {
      // no dispose, no abort
    }],
    ['launch signal still live', async ({ f }) => {
      await f.managed.dispose()
      // no controller.abort()
    }],
    ['process instance mismatch', async ({ f, exit }) => {
      await f.managed.dispose()
      f.controller.abort()
      f.slot.exit = { ...exit, processInstance: sha256Hex('other-instance') }
    }],
    ['stale registration version', async ({ f, exit }) => {
      await f.managed.dispose()
      f.controller.abort()
      f.slot.exit = { ...exit, version: '2' as U64 }
    }],
    ['stale roster', async ({ f, exit }) => {
      await f.managed.dispose()
      f.controller.abort()
      f.slot.exit = { ...exit, domains: f.registration().domains }
    }],
    ['writer lock released', async ({ f }) => {
      await f.managed.dispose()
      f.controller.abort()
      f.guard.medium = false
    }],
    ['boundaries no longer current', async ({ f }) => {
      await f.managed.dispose()
      f.controller.abort()
      f.guard.boundaries = false
    }],
  ])('refuses the sealed retirement with %s', async (_label, tamper) => {
    const establishedFixture = await established()
    await tamper(establishedFixture)
    const result = await establishedFixture.f.retire()
    expect(result.ok).toBe(false)
    if (result.ok) return
    // A released writer lock is refused even earlier, at the Owner's own
    // medium gate; every other tamper fails closed inside the retire CAS.
    expect(['retirement-incomplete', 'legacy-writer-not-isolated']).toContain(result.error.code)
    expect(establishedFixture.f.runRow()).toMatchObject({ phase: 'held', version: 1, proof: null })
  })

  it.each([
    ['entry-closed digest', (frame: HostRetirement) => ({
      ...frame,
      sealed: frame.sealed.map(seal => ({ ...seal, entryClosed: sha256Hex('tampered-entry') })),
    })],
    ['copies-invalidated digest', (frame: HostRetirement) => ({
      ...frame,
      sealed: frame.sealed.map(seal => ({ ...seal, copiesInvalidated: sha256Hex('tampered-copies') })),
    })],
    ['queue-disposition digest', (frame: HostRetirement) => ({
      ...frame,
      sealed: frame.sealed.map(seal => ({ ...seal, queueDisposition: sha256Hex('tampered-queue') })),
    })],
    ['retirement digest', (frame: HostRetirement) => ({ ...frame, retirement: sha256Hex('tampered-retirement') })],
    ['partial seal roster', (frame: HostRetirement) => ({ ...frame, sealed: [] })],
  ])('refuses a tampered %s', async (_label, tamper) => {
    const { f } = await established()
    await f.managed.dispose()
    f.controller.abort()
    expect(await f.retire(tamper)).toMatchObject({ ok: false, error: { code: 'retirement-incomplete' } })
    expect(f.runRow()).toMatchObject({ phase: 'held', version: 1, proof: null })
  })

  it('advances the Authority generation on re-attach while the retired facade stays inert', async () => {
    const { f } = await established()
    await f.managed.dispose()
    f.controller.abort()
    must(await f.retire())
    await f.host.dispose()
    expect(f.host.connected).toBe(false)
    const relaunch = {
      ...f.launch,
      profile: { ...f.launch.profile, run: randomUUID() as Id },
    }
    const again = must(await attachInstalledAuthority(f.dir, relaunch, undefined, f.mediumGuard, f.boundaries))
    f.track(() => again.dispose())
    expect(again.role).toBe('owner')
    expect(again.generation).toBe('2')
    // The retired generation's row is closed; a fresh run registers cleanly.
    expect(f.runRow()).toMatchObject({ phase: 'retired', version: 2, proof: 32 })
    const next = must(await again.facade.register({
      ...f.registration(),
      runtime: { ...f.registration().runtime, run: relaunch.profile.run },
    }, f.launch.budget))
    expect(next).toBe('1')
    expect(f.runRow(relaunch.profile.run)).toMatchObject({ phase: 'held', version: 1 })
    // The superseded host exposes no facade at all after disposal.
    expect(() => f.host.facade).toThrow('authority host is not started')
  })

  it('refuses the identical sealed frame on a plain host lacking the installed observer', async () => {
    const f = await createInstalledOwnerFixture()
    fixtures.push(f)
    await f.host.dispose()
    const plain = await startPlainRetirementControl(f)
    expect(await plain.host.facade.retire(plain.frame, f.launch.budget))
      .toMatchObject({ ok: false, error: { code: 'retirement-incomplete' } })
    expect(plain.runRow()).toMatchObject({ phase: 'held', version: 1, proof: null })
  })
})
