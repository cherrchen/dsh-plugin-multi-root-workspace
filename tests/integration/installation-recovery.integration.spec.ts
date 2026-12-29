/** The approval port is a test double. The installer, leases, Registry and SQLite files are real. */
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import { prepareTestSession, SessionStore } from '../support/session.ts'
import { MultiRootFileSystem } from '../../src/fs.ts'
import { MultiRootSandboxProvider } from '../../src/sandbox.ts'
import { mountCompat } from '../support/compat.ts'
import { MultiRootProviders } from '../../src/providers.ts'
import MultiRootScopeService from '../../src/scope.ts'
import type { Hash } from '@dsh-plugin-multi-root-workspace/domain'
import { existingStoreIdentity } from '../../src/authority/native.ts'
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

it.each(['open', 'published'])('retains provisioning failures through cleanup (%s)', async phase => {
  const platform = await import('@dsh-plugin-multi-root-workspace/adapters/platform')
  const sqlite = await import('@dsh-plugin-multi-root-workspace/adapters/sqlite')
  const events: string[] = []
  const create = platform.createPlatformLeaseProvider
  const open = sqlite.openSqliteStore
  vi.spyOn(platform, 'createPlatformLeaseProvider').mockImplementationOnce(options => {
    const provider = create(options)
    const acquire = provider.acquire.bind(provider)
    vi.spyOn(provider, 'acquire').mockImplementationOnce(async (...args) => {
      const lease = await acquire(...args)
      if (lease.ok) {
        const dispose = lease.value.dispose.bind(lease.value)
        vi.spyOn(lease.value, 'dispose').mockImplementation(async () => {
          await dispose()
          events.push('lease')
          throw new Error(join(base, 'lease'))
        })
      }
      return lease
    })
    return provider
  })
  vi.spyOn(sqlite, 'openSqliteStore').mockImplementationOnce(async options => {
    if (phase === 'open') return { ok: false, error: { code: 'store-missing', message: 'test' } }
    const store = await open(options)
    if (store.ok) {
      const dispose = store.value.dispose.bind(store.value)
      vi.spyOn(store.value, 'dispose').mockImplementation(async () => {
        await dispose()
        events.push('store')
        throw new Error(join(base, 'store'))
      })
    }
    return store
  })
  const error = await attempt(() => true).catch((cause: unknown) => cause)
  expect(events).toEqual(phase === 'open' ? ['lease'] : ['store', 'lease'])
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors.map(item => item.message)).toEqual([
    phase === 'open' ? 'store-missing' : 'Store disposal failed', 'Lease disposal failed',
  ])
  expect((error as AggregateError).cause).toBe((error as AggregateError).errors[0])
  expect(String(error)).not.toContain(base)
  const { reservation } = readInstallationPlan(journal)
  await expect(attempt(() => true, reservation)).resolves.toMatchObject({ reservation })
})

it.each(['inspection', 'approval'])('keeps the Profile refusal ahead of pin cleanup (%s)', async phase => {
  const platform = await import('@dsh-plugin-multi-root-workspace/adapters/platform')
  const create = platform.createPhysicalIdentity
  const released: number[] = []
  let pins = 0
  vi.spyOn(platform, 'createPhysicalIdentity').mockImplementation(options => {
    const adapter = create(options)
    return {
      ...adapter,
      compare: () => ({ ok: true, value: 'changed' }),
      async pin(candidate, budget) {
        const result = await adapter.pin(candidate, budget)
        const index = ++pins
        if (!result.ok) return result
        const held = result.value
        return { ok: true, value: { ...held, async dispose() {
          await held.dispose()
          released.push(index)
          throw new Error(dir)
        } } }
      },
    }
  })
  if (phase === 'approval') vi.mocked(platform.createPhysicalIdentity).mockImplementationOnce(create).mockImplementationOnce(create)
  const error = await attempt(() => true).catch((cause: unknown) => cause)
  expect(released).toEqual([1])
  expect(error).toMatchObject({ message: 'retirement-incomplete', cause: { message: 'profile-mismatch' } })
  expect((error as AggregateError).errors.map(item => item.message)).toEqual(['profile-mismatch', 'Profile disposal failed'])
  expect(existsSync(journal)).toBe(false)
})

it('stops before acquiring the Lease when reservation lookup and Index disposal both fail', async () => {
  const sqlite = await import('@dsh-plugin-multi-root-workspace/adapters/sqlite')
  const platform = await import('@dsh-plugin-multi-root-workspace/adapters/platform')
  const create = vi.spyOn(platform, 'createPlatformLeaseProvider')
  const open = sqlite.openSqliteIdentityIndex
  const released = vi.fn()
  vi.spyOn(sqlite, 'openSqliteIdentityIndex').mockImplementationOnce(async options => {
    const index = await open(options)
    if (index.ok) {
      vi.spyOn(index.value, 'binding').mockReturnValueOnce({
        ok: false, error: { code: 'identity-missing', message: dir },
      })
      const dispose = index.value.dispose.bind(index.value)
      vi.spyOn(index.value, 'dispose').mockImplementation(async () => {
        await dispose()
        released()
        throw new Error(dir)
      })
    }
    return index
  })
  const error = await attempt(() => true).catch((cause: unknown) => cause)
  expect(released).toHaveBeenCalledOnce()
  expect(create).not.toHaveBeenCalled()
  expect(error).toMatchObject({ message: 'retirement-incomplete', cause: { message: 'identity-missing' } })
  expect((error as AggregateError).errors.map(item => item.message)).toEqual(['identity-missing', 'Index disposal failed'])
})

it.each(['refusal', 'pin disposal'])('releases the attached Owner before same-reservation recovery after final Profile %s', async fault => {
  const platform = await import('@dsh-plugin-multi-root-workspace/adapters/platform')
  const provider = platform.createPlatformLeaseProvider
  const physical = platform.createPhysicalIdentity
  const events: string[] = []
  let acquired = 0
  vi.spyOn(platform, 'createPlatformLeaseProvider').mockImplementation(options => {
    const impl = provider(options)
    const acquire = impl.acquire.bind(impl)
    vi.spyOn(impl, 'acquire').mockImplementation(async (...args) => {
      const lease = await acquire(...args)
      if (lease.ok) {
        const index = ++acquired
        const close = lease.value.dispose.bind(lease.value)
        vi.spyOn(lease.value, 'dispose').mockImplementation(async () => {
          await close()
          events.push('lease ' + index)
        })
      }
      return lease
    })
    return impl
  })
  const release = RegistryAuthorityLease.prototype.release
  vi.spyOn(RegistryAuthorityLease.prototype, 'release').mockImplementation(async function (this: RegistryAuthorityLease) {
    events.push('unlock')
    await release.call(this)
  })
  vi.spyOn(platform, 'createPhysicalIdentity').mockImplementation(options => {
    const adapter = physical(options)
    if (acquired !== 2) return adapter
    return {
      ...adapter,
      compare: () => ({ ok: true, value: fault === 'refusal' ? 'changed' : 'same' }),
      async pin(candidate, budget) {
        const result = await adapter.pin(candidate, budget)
        if (!result.ok) return result
        const held = result.value
        return { ok: true, value: { ...held, async dispose() {
          await held.dispose()
          events.push('pin')
          if (fault === 'pin disposal') throw new Error(dir)
        } } }
      },
    }
  })
  await expect(attempt(() => true)).rejects.toThrow(fault === 'refusal' ? 'profile-mismatch' : 'retirement-incomplete')
  expect(acquired).toBe(2)
  expect(events).toEqual(['lease 1', 'pin', 'lease 2', 'unlock'])
  vi.restoreAllMocks()
  const { reservation } = readInstallationPlan(journal)
  await expect(attempt(() => true, reservation)).resolves.toMatchObject({ reservation })
})

it.each(['refusal', 'throw', 'success'])('holds the legacy lock through Owner shutdown after final Profile %s', async fault => {
  const owners = await import('@dsh-plugin-multi-root-workspace/authority/owner')
  const profiles = await import('../../packages/distribution/src/internal/profile-authority.ts')
  const create = owners.createAuthorityOwner
  const inspect = profiles.inspectProfileDirectory
  const release = RegistryAuthorityLease.prototype.release
  const events: string[] = []
  let attached = false
  vi.spyOn(owners, 'createAuthorityOwner').mockImplementation(options => {
    const owner = create(options)
    const start = owner.start.bind(owner)
    const close = owner.dispose.bind(owner)
    vi.spyOn(owner, 'start').mockImplementation(async budget => {
      const result = await start(budget)
      attached = result.ok
      return result
    })
    vi.spyOn(owner, 'dispose').mockImplementation(async () => {
      await close()
      events.push('closed')
    })
    return owner
  })
  vi.spyOn(profiles, 'inspectProfileDirectory').mockImplementation(async (path, budget) => {
    const result = await inspect(path, budget)
    if (!attached || !result.ok) return result
    events.push('final')
    if (fault === 'throw') throw new Error('final Profile inspection failed')
    if (fault === 'refusal') return { ok: true, value: { ...result.value, anchor: sha256Hex('changed') } }
    return result
  })
  vi.spyOn(RegistryAuthorityLease.prototype, 'release').mockImplementation(async function (this: RegistryAuthorityLease) {
    events.push('unlock')
    await release.call(this)
  })

  const local = JSON.stringify({ unit: { name: 'multi_root_workspace', version: 1 },
    global: null, tables: { roots: { [dir]: { roots: [] } } } })
  writeFileSync(join(legacyRoot, 'multi_root_workspace.json'), local)
  const ctx = new Context()
  try {
    await ctx.plugin(MultiRootScopeService)
    await mountCompat(ctx)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
    await ctx.plugin(MultiRootFileSystem, { cwd: dir })
    await ctx.plugin(MultiRootSandboxProvider, {})
    await ctx.plugin(MultiRootProviders, MultiRootProviders.provide)
    ctx.provide('profileContext', { dir } as never)
    const session = prepareTestSession(ctx.sessions, SessionId('installer'), { meta: { cwd: dir } })
    const exit = ctx.sessions.enter(session)
    try {
      ctx.sessions.announce(session)
      const install = sha256Hex('install')
      const exclusion = sha256Hex('exclusion')
      const result = installProfile(ctx, {
        root, legacyRoot, endpointDirectory, config: sha256Hex('config'), health: sha256Hex('health'),
        host: 'cli', sessionId: session.id,
        budget: { signal: AbortSignal.timeout(30_000), deadlineMonoMs: performance.now() + 30_000 },
        inspect: () => ({ install, exclusion, coreDigest: sha256Hex('core'),
          overlayDigest: sha256Hex('patch'), artifact: sha256Hex('artifact') }),
        authorize: ({ profile, operation }) => ({
          kind: 'legacy', verify: () => true,
          claim: {
            profile: profile.id, store: profile.store, epoch: profile.bindingEpoch, op: operation,
            claims: [{ primarySpelling: dir }],
            isolation: {
              sourceDigest: sha256Hex(local), legacyDomains: ['multi_root_workspace'],
              writerStopped: { proof: exclusion, stoppedAt: '2026-12-16T00:00:00.000Z' },
              lock: { path: join(legacyRoot, 'multi_root_workspace.lock'), heldExclusive: true, attestation: sha256Hex('lock') },
              controlledInstall: { manifest: install, excludesOldWriter: true },
              medium: { legacyRoot, identity: existingStoreIdentity(legacyRoot).id as Hash },
            },
          },
          async confirm({ plan, digest, request }) {
            events.push('confirm')
            return { plan, digest, request }
          },
        }),
      })
      if (fault === 'success') await result
      else await expect(result).rejects.toThrow(fault === 'throw' ? 'final Profile inspection failed' : 'profile-mismatch')
      expect(events).toEqual(['final', ...(fault === 'success' ? ['confirm'] : []), 'closed', 'unlock'])
    } finally { exit() }
  } finally { await ctx.fiber.dispose() }
})
