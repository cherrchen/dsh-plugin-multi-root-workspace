/** The approval port is a test double. The installer, leases, Registry and SQLite files are real. */
import { Context } from '@deepseek-ai/cordis'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { authorityStorePaths, type ProfileReservation } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { readInstallationPlan } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installProfile } from '../../src/production/launcher.ts'
import { installerDirectory } from '../../src/production/legacy-source.ts'
import { RegistryAuthorityLease } from '../../src/registry-lease.ts'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { mountRegistryStack } from '../support/registry-stack.ts'
import { ensureWindowsUserOwner } from '../support/windows.ts'

let base: string
let dir: string
let legacyRoot: string
let root: string
let endpointDirectory: string
let journal: string

beforeEach(() => {
  ensureWindowsUserOwner()
  base = authorityFixtureDirectory('owner')
  dir = join(base, 'profile')
  legacyRoot = join(base, 'legacy')
  root = join(base, 'store')
  endpointDirectory = join(base, 'ipc')
  journal = installerDirectory(legacyRoot)
  for (const path of [dir, legacyRoot, endpointDirectory]) mkdirSync(path, { mode: 0o700 })
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(base, { recursive: true, force: true })
})

async function attempt(verify: (plan: ProfileReservation, context: { dir: string }) => boolean,
  previous?: ProfileReservation, onApproval?: () => void,
  prepare?: (ctx: Context, approval: { verifyNoLegacy(): boolean }) => void) {
  const ctx = new Context()
  const context = { dir }
  ctx.provide('profileContext', context as never)
  try {
    return await installProfile(ctx, {
      root, legacyRoot, endpointDirectory, host: 'cli',
      config: sha256Hex('config'), health: sha256Hex('health'),
      budget: { signal: AbortSignal.timeout(30_000), deadlineMonoMs: performance.now() + 30_000 },
      ...(previous && { recover: previous.operation }),
      inspect: () => ({
        install: sha256Hex('test-install'), exclusion: sha256Hex('test-exclusion'), artifact: sha256Hex('test-archive'),
        coreDigest: sha256Hex('test-core'), overlayDigest: sha256Hex('test-patch'),
      }),
      authorize(plan) {
        onApproval?.()
        const approval = { kind: 'fresh' as const, operation: plan.operation, verifyNoLegacy: () => verify(plan, context) }
        prepare?.(ctx, approval)
        return approval
      },
    })
  } finally { await ctx.fiber.dispose() }
}

function readRows(database: string, sql: string) {
  const db = new DatabaseSync(database, { readOnly: true })
  try { return db.prepare(sql).all() } finally { db.close() }
}

async function checkOrdinaryWriter() {
  const ordinary = await mountRegistryStack(legacyRoot)
  try {
    expect(ordinary.registry.authority).toMatchObject({ kind: 'storage-failed', recovery: 'config' })
    expect(ordinary.registry.unavailable).toContain('managed installation')
    await expect(ordinary.registry.add(dir, { path: endpointDirectory })).rejects.toMatchObject({ code: 'storage-unavailable' })
    expect(existsSync(ordinary.storeFile)).toBe(false)
  } finally { await ordinary.dispose() }
}

it('requires both the original writer lock and independent exclusion before reserving the installation', async () => {
  const old = await RegistryAuthorityLease.acquire(join(legacyRoot, 'multi_root_workspace.lock'))
  try {
    await expect(attempt(() => true)).rejects.toMatchObject({ code: 'registry-contended' })
    expect(old.isCurrent()).toBe(true)
  } finally { await old.release() }
  await expect(attempt(() => false)).rejects.toThrow('legacy-writer-not-isolated')
  expect(existsSync(journal)).toBe(false)
  expect(existsSync(root)).toBe(false)
})

it.each([
  ['multi_root_workspace', 'roots'],
  ['multi_root_workspace_remote', 'grants'],
] as const)('refuses fresh installation over an unclaimed %s document', async (name, table) => {
  const file = join(legacyRoot, name + '.json')
  const source = JSON.stringify({ unit: { name, version: 1 }, global: null, tables: { [table]: {} } })
  writeFileSync(file, source)
  await expect(attempt(() => true)).rejects.toThrow('legacy-writer-not-isolated')
  expect(existsSync(journal)).toBe(false)
  expect(existsSync(root)).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe(source)
})

it('rejects when a Registry row appears inside the verification callback', async () => {
  let ctx: Context | undefined
  let calls = 0
  const verify = () => {
    calls += 1
    if (calls === 1) ctx!.provide('multiRootRegistry', {} as never)
    return true
  }
  await expect(attempt(verify, undefined, undefined, c => { ctx = c }))
    .rejects.toThrow('legacy-writer-not-isolated')
  expect(existsSync(journal)).toBe(false)
  expect(existsSync(root)).toBe(false)
  expect(existsSync(join(legacyRoot, 'multi_root_workspace.lock'))).toBe(false)
  expect(existsSync(join(legacyRoot, 'multi_root_workspace.json'))).toBe(false)
  expect(existsSync(join(legacyRoot, 'multi_root_workspace_remote.json'))).toBe(false)
})

it('rejects a verifier that replaces its own approval callback', async () => {
  let approval: { verifyNoLegacy(): boolean } | undefined
  let calls = 0
  const verify = () => {
    calls += 1
    if (calls === 1 && approval) approval.verifyNoLegacy = () => true
    return calls === 1
  }
  await expect(attempt(verify, undefined, undefined, (_ctx, a) => { approval = a }))
    .rejects.toThrow('legacy-writer-not-isolated')
  expect(calls).toBeGreaterThan(1)
  expect(existsSync(journal)).toBe(false)
  expect(existsSync(root)).toBe(false)
  expect(existsSync(join(legacyRoot, 'multi_root_workspace.json'))).toBe(false)
  expect(existsSync(join(legacyRoot, 'multi_root_workspace_remote.json'))).toBe(false)
  // The lease file MAY exist: the first (original) callback verified true and
  // the lock was acquired before the replaced callback could be consulted.
})

// Stop at durable boundaries, never by counting calls to the verifier.
function targetOwnsCreation() {
  return existsSync(join(root, '.installation-v1')) && !existsSync(join(journal, '.installation-v1'))
}

it('refuses an ordinary writer that queued before the installer took the old lock', async () => {
  const acquire = RegistryAuthorityLease.acquire
  const first = vi.spyOn(RegistryAuthorityLease, 'acquire').mockImplementationOnce(async (...args) => {
    await expect(attempt(() => !targetOwnsCreation())).rejects.toThrow('legacy-writer-not-isolated')
    return await acquire(...args)
  })
  await checkOrdinaryWriter()
  expect(first).toHaveBeenCalledTimes(2)
  expect(targetOwnsCreation()).toBe(true)
  const old = await acquire(join(legacyRoot, 'multi_root_workspace.lock'), false)
  await old.release()
})

it('rejects a new legacy document after transfer of the one-shot creation proof', async () => {
  await expect(attempt(() => !targetOwnsCreation())).rejects.toThrow('legacy-writer-not-isolated')
  const { reservation } = readInstallationPlan(journal)
  const file = join(legacyRoot, 'multi_root_workspace_remote.json')
  writeFileSync(file, '{}')
  const verify = vi.fn(() => true)
  await expect(attempt(verify, reservation)).rejects.toThrow('installation-continuity-unknown')
  expect(verify).not.toHaveBeenCalled()
  expect(readFileSync(file, 'utf8')).toBe('{}')
  expect(targetOwnsCreation()).toBe(true)
  const paths = authorityStorePaths(root, reservation.profile.store)
  for (const path of [paths.identityDatabase, paths.database]) expect(statSync(path).size).toBe(0)
})

it.each(['before schema creation', 'before publication', 'after publication'] as const)(
  'rechecks writer exclusion %s and only resumes unpublished work', async point => {
    let interrupted = false
    await expect(attempt(({ profile }) => {
      if (interrupted) return false
      if (point === 'before schema creation') {
        interrupted = targetOwnsCreation()
      } else if (existsSync(root) && !existsSync(join(root, '.installation-v1'))) {
        const { identityDatabase } = authorityStorePaths(root, profile.store)
        const phase = point === 'before publication' ? 'reserved' : 'active'
        interrupted = readRows(identityDatabase, 'SELECT phase FROM binding JOIN high_water USING(store)')[0]?.phase === phase
      }
      return !interrupted
    })).rejects.toThrow('legacy-writer-not-isolated')
    expect(interrupted).toBe(true)
    const { reservation } = readInstallationPlan(journal)
    const { profile } = reservation
    const { database, identityDatabase } = authorityStorePaths(root, profile.store)
    function checkInterrupted() {
      if (point === 'before schema creation') {
        expect(targetOwnsCreation()).toBe(true)
        for (const path of [identityDatabase, database]) expect(statSync(path).size).toBe(0)
      } else {
        expect(readRows(identityDatabase, 'SELECT profile, store, phase FROM binding')).toEqual([{
          profile: profile.id, store: profile.store, phase: point === 'before publication' ? 'reserved' : 'retired',
        }])
        expect(readRows(identityDatabase, 'SELECT store, gen, rev FROM high_water')).toEqual([{ store: profile.store, gen: 0, rev: 0 }])
        expect(readRows(database, 'SELECT gen, rev, phase FROM meta')).toEqual([{ gen: 0, rev: 0, phase: 'pending' }])
      }
    }
    checkInterrupted()
    await checkOrdinaryWriter()
    await expect(attempt(() => false, reservation)).rejects.toThrow('legacy-writer-not-isolated')
    checkInterrupted()
    if (point === 'after publication') {
      await expect(attempt(() => true, reservation)).rejects.toThrow('profile-mismatch')
      checkInterrupted()
      return
    }
    const resumed = await attempt(() => true, reservation)
    expect(resumed.reservation).toEqual(reservation)
    expect(existsSync(join(root, '.installation-v1'))).toBe(false)
    expect(readRows(identityDatabase, 'SELECT profile, store, phase FROM binding')).toEqual([{
      profile: profile.id, store: profile.store, phase: 'active',
    }])
    for (const table of ['access_grant', 'remote_grant', 'receipt']) {
      expect(readRows(database, 'SELECT count(*) AS n FROM ' + table)).toEqual([{ n: 0 }])
    }
  },
)

it('does not request recovery approval for a replacement Profile at the same spelling', async () => {
  await expect(attempt(() => !targetOwnsCreation())).rejects.toThrow('legacy-writer-not-isolated')
  const saved = readInstallationPlan(journal)
  const { database, identityDatabase } = authorityStorePaths(root, saved.reservation.profile.store)
  renameSync(dir, dir + '-original')
  mkdirSync(dir, { mode: 0o700 })
  const authorize = vi.fn()
  const verify = vi.fn(() => true)
  await expect(attempt(verify, saved.reservation, authorize)).rejects.toThrow('profile-mismatch')
  expect(authorize).not.toHaveBeenCalled()
  expect(verify).not.toHaveBeenCalled()
  expect(readInstallationPlan(journal)).toEqual(saved)
  expect(targetOwnsCreation()).toBe(true)
  for (const path of [database, identityDatabase]) expect(statSync(path).size).toBe(0)
})

it('rejects a Profile replaced during approval before acquiring the legacy writer lock', async () => {
  const acquire = vi.spyOn(RegistryAuthorityLease, 'acquire')
  const verify = vi.fn(() => true)
  await expect(attempt(verify, undefined, () => {
    renameSync(dir, dir + '-original')
    mkdirSync(dir, { mode: 0o700 })
  })).rejects.toThrow('profile-mismatch')
  expect(acquire).not.toHaveBeenCalled()
  expect(verify).not.toHaveBeenCalled()
  expect(existsSync(journal)).toBe(false)
  expect(existsSync(root)).toBe(false)
})

it.each(['live Profile', 'installation journal', 'legacy medium'])(
  'does not publish a binding if the %s changes during the final exclusion check', async target => {
    let shifted: ProfileReservation | undefined
    await expect(attempt((plan, context) => {
      if (!shifted && existsSync(root) && !existsSync(join(root, '.installation-v1'))) {
        const { identityDatabase } = authorityStorePaths(root, plan.profile.store)
        if (readRows(identityDatabase, 'SELECT phase FROM binding JOIN high_water USING(store)')[0]?.phase === 'reserved') {
          if (target === 'live Profile') context.dir = endpointDirectory
          else if (target === 'legacy medium') writeFileSync(join(legacyRoot, 'multi_root_workspace_remote.json'), '{}')
          else {
            renameSync(journal, journal + '-original')
            mkdirSync(journal, { mode: 0o700 })
          }
          shifted = plan
        }
      }
      return true
    })).rejects.toThrow('legacy-writer-not-isolated')
    expect(shifted).toBeDefined()
    const reservation = shifted!
    const { database, identityDatabase } = authorityStorePaths(root, reservation.profile.store)
    const phase = () => readRows(identityDatabase, 'SELECT phase FROM binding')
    expect(phase()).toEqual([{ phase: 'reserved' }])
    expect(readRows(database, 'SELECT gen, rev, phase FROM meta')).toEqual([{ gen: 0, rev: 0, phase: 'pending' }])
    if (target === 'live Profile') {
      expect(readInstallationPlan(journal).reservation).toEqual(reservation)
      const resumed = await attempt(() => true, reservation)
      expect(resumed.reservation).toEqual(reservation)
      expect(phase()).toEqual([{ phase: 'active' }])
    } else {
      await expect(attempt(() => true, reservation)).rejects.toThrow('installation-continuity-unknown')
      expect(phase()).toEqual([{ phase: 'reserved' }])
    }
    expect(readRows(database, 'SELECT count(*) AS n FROM access_grant')).toEqual([{ n: 0 }])
  },
)

it.each(['replaced journal', 'new legacy document'])('refuses a recovery medium changed during approval (%s)', async change => {
  await expect(attempt(() => !targetOwnsCreation())).rejects.toThrow('legacy-writer-not-isolated')
  const saved = readInstallationPlan(journal)
  const { database, identityDatabase } = authorityStorePaths(root, saved.reservation.profile.store)
  const acquire = vi.spyOn(RegistryAuthorityLease, 'acquire')
  const verify = vi.fn(() => true)
  const authorize = vi.fn(() => {
    if (change === 'replaced journal') {
      renameSync(journal, journal + '-original')
      mkdirSync(journal, { mode: 0o700 })
    } else writeFileSync(join(legacyRoot, 'multi_root_workspace_remote.json'), '{}')
  })
  await expect(attempt(verify, saved.reservation, authorize)).rejects.toThrow('installation-continuity-unknown')
  expect(authorize).toHaveBeenCalledTimes(1)
  expect(acquire).not.toHaveBeenCalled()
  expect(verify).not.toHaveBeenCalled()
  expect(targetOwnsCreation()).toBe(true)
  for (const path of [database, identityDatabase]) expect(statSync(path).size).toBe(0)
})
