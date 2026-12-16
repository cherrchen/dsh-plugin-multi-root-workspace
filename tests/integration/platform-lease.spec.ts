/**
 * Store kernel lease: same-process contention, real child holders and blockers,
 * release on SIGKILL, lock retention under SIGSTOP without timeout or stealing,
 * no unlink, bounded old-inode retry, identity fields and honest platform limits.
 */

import { closeSync, chmodSync, existsSync, fstatSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import type { Id, Platform, StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import {
  createPlatformLeaseProvider,
  PLATFORM_ERROR_CODES,
  platformAvailability,
  prepareProtectedStore,
  StoreLease,
  verifyProtectedStore,
  type PlatformLeaseOptions,
} from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { acquirePosixLease } from '../../packages/adapters/src/platform/lease.ts'
import {
  attemptLeaseInChild,
  createPlatformFixture,
  startLeaseHolder,
  type PlatformFixture,
} from '../support/platform-fixture.ts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const sha256 = /^[0-9a-f]{64}$/u
const POSIX = process.platform !== 'win32'

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!result.ok) throw new Error('expected ok, got ' + result.error.code + ': ' + result.error.message)
  return result.value
}

function inodeOf(path: string): bigint {
  return lstatSync(path, { bigint: true }).ino
}

function leaseDirectory(fixture: PlatformFixture): string {
  const directory = fixture.paths().directory
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return directory
}

function providerFor(fixture: PlatformFixture, options: Partial<PlatformLeaseOptions> = {}): ReturnType<typeof createPlatformLeaseProvider> {
  return createPlatformLeaseProvider({
    directory: fixture.paths().directory,
    store: fixture.store,
    ...options,
  })
}

function withFixture(label: string, body: (fixture: PlatformFixture) => Promise<void>): () => Promise<void> {
  return async () => {
    const fixture = createPlatformFixture(label)
    try {
      await body(fixture)
    } finally {
      fixture.dispose()
    }
  }
}

describe('platform lease', () => {
  it.skipIf(!POSIX)('elects one holder in-process and reports registry-contended to a second acquirer', withFixture('lease-same', async (fixture) => {
    leaseDirectory(fixture)
    const first = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    expect(first).toBeInstanceOf(StoreLease)
    expect(first.store).toBe(fixture.store)
    expect(first.ownerInstance).toMatch(uuid)
    expect(first.leaseNonce).toMatch(sha256)
    expect(first.leaseFile).toBe(fixture.paths().lease)
    expect(first.assertHeld()).toEqual({ ok: true, value: true })

    const second = await providerFor(fixture).acquire(fixture.profile, fixture.budget)
    expect(second.ok).toBe(false)
    if (second.ok) throw new Error('expected contention')
    expect(second.error.code).toBe('registry-contended')

    await first.dispose()
    await first.dispose()
    expect(first.isHeld).toBe(false)
    const lost = first.assertHeld()
    expect(lost.ok).toBe(false)
    if (lost.ok) throw new Error('expected lease-lost')
    expect(lost.error.code).toBe('lease-lost')

    const next = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    expect(next.ownerInstance).not.toBe(first.ownerInstance)
    expect(next.leaseNonce).not.toBe(first.leaseNonce)
    expect(next.assertHeld()).toEqual({ ok: true, value: true })
    await next.dispose()
  }))

  it.skipIf(!POSIX)('keeps the lease file inode 0600 across acquire, release and re-acquire without unlinking it', withFixture('lease-inode', async (fixture) => {
    const directory = leaseDirectory(fixture)
    const leaseFile = fixture.paths().lease
    expect(existsSync(leaseFile)).toBe(false)
    const first = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    const before = lstatSync(leaseFile, { bigint: true })
    expect(Number(before.mode) & 0o777).toBe(0o600)
    expect(before.nlink).toBe(1n)
    expect(before.uid).toBe(BigInt(process.getuid!()))
    await first.dispose()
    expect(existsSync(leaseFile)).toBe(true)
    const afterRelease = lstatSync(leaseFile, { bigint: true })
    expect(afterRelease.ino).toBe(before.ino)
    expect(afterRelease.dev).toBe(before.dev)

    const second = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    const afterReacquire = lstatSync(leaseFile, { bigint: true })
    expect(afterReacquire.ino).toBe(before.ino)
    expect(afterReacquire.nlink).toBe(1n)
    expect(afterReacquire.mode).toBe(before.mode)
    expect(second.leaseFile).toBe(join(directory, 'store.lease'))
    await second.dispose()
    expect(existsSync(leaseFile)).toBe(true)
  }))

  it.skipIf(!POSIX)('acquires the store.lease created by prepareProtectedStore without changing its inode or mode', withFixture('lease-prepared', async (fixture) => {
    const paths = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    const before = lstatSync(paths.lease, { bigint: true })
    const lease = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    expect(lease.leaseFile).toBe(paths.lease)
    const held = lstatSync(paths.lease, { bigint: true })
    expect(held.ino).toBe(before.ino)
    expect(held.dev).toBe(before.dev)
    expect(Number(held.mode) & 0o777).toBe(0o600)
    expect(held.nlink).toBe(1n)
    expect(lease.assertHeld()).toEqual({ ok: true, value: true })
    expect(unwrap(verifyProtectedStore(paths))).toBe(true)
    await lease.dispose()
    expect(inodeOf(paths.lease)).toBe(before.ino)
    expect(unwrap(verifyProtectedStore(paths))).toBe(true)
    const successor = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    await successor.dispose()
    expect(inodeOf(paths.lease)).toBe(before.ino)
  }))

  it.skipIf(!POSIX)('honours a custom leaseFile name inside the private directory', withFixture('lease-custom-file', async (fixture) => {
    const directory = leaseDirectory(fixture)
    const custom = join(directory, 'authority.lease')
    const lease = unwrap(await providerFor(fixture, { leaseFile: 'authority.lease' }).acquire(fixture.profile, fixture.budget))
    expect(lease.leaseFile).toBe(custom)
    expect(existsSync(fixture.paths().lease)).toBe(false)
    expect(Number(lstatSync(custom, { bigint: true }).mode) & 0o777).toBe(0o600)
    await lease.dispose()
    expect(existsSync(custom)).toBe(true)
  }))

  it.skipIf(!POSIX)('elects one holder across real OS processes and refuses a child blocker', withFixture('lease-child', async (fixture) => {
    leaseDirectory(fixture)
    const holder = await startLeaseHolder(fixture, { ownerInstance: 'owner-child-1', leaseNonce: 'b'.repeat(64) })
    try {
      expect(holder.state).toMatchObject({
        status: 'ready',
        hold: true,
        ownerInstance: 'owner-child-1',
        leaseNonce: 'b'.repeat(64),
      })
      expect(typeof holder.state.pid).toBe('number')
      const blockedParent = await providerFor(fixture).acquire(fixture.profile, fixture.budget)
      expect(blockedParent.ok).toBe(false)
      if (blockedParent.ok) throw new Error('expected contention')
      expect(blockedParent.error.code).toBe('registry-contended')

      const blockedChild = await attemptLeaseInChild(fixture)
      expect(blockedChild).toMatchObject({ status: 'refused', code: 'registry-contended' })
    } finally {
      await holder.stop()
    }
    const exit = await holder.wait()
    expect(exit.code).toBe(0)
    const acquired = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    expect(acquired.assertHeld()).toEqual({ ok: true, value: true })
    await acquired.dispose()
  }))

  it.skipIf(!POSIX)('releases the kernel lock when the holder process is killed with SIGKILL', withFixture('lease-kill', async (fixture) => {
    leaseDirectory(fixture)
    const leaseFile = fixture.paths().lease
    const holder = await startLeaseHolder(fixture)
    const inode = lstatSync(leaseFile, { bigint: true }).ino
    try {
      expect(holder.state.status).toBe('ready')
      const blocked = await providerFor(fixture).acquire(fixture.profile, fixture.budget)
      expect(blocked.ok).toBe(false)
      holder.child.kill('SIGKILL')
      const exit = await holder.wait()
      expect(exit.signal).toBe('SIGKILL')
    } finally {
      await holder.stop()
    }
    expect(lstatSync(leaseFile, { bigint: true }).ino).toBe(inode)
    let acquired: StoreLease | undefined
    for (let attempt = 0; attempt < 20 && acquired === undefined; attempt += 1) {
      const result = await providerFor(fixture).acquire(fixture.profile, fixture.budget)
      if (result.ok) acquired = result.value as StoreLease
      else await delay(25)
    }
    expect(acquired).toBeDefined()
    expect(acquired!.assertHeld()).toEqual({ ok: true, value: true })
    await acquired!.dispose()
  }))

  it.skipIf(!POSIX)('keeps the lock while the holder is SIGSTOPped without timing out or stealing it', withFixture('lease-stop', async (fixture) => {
    leaseDirectory(fixture)
    const holder = await startLeaseHolder(fixture)
    try {
      expect(holder.state.status).toBe('ready')
      const leaseFile = fixture.paths().lease
      const inode = lstatSync(leaseFile, { bigint: true }).ino
      holder.child.kill('SIGSTOP')
      await delay(150)
      // Closing stdin requests release. A stopped holder cannot observe EOF or
      // dispose its descriptor, so the lock must stay held while it is paused.
      holder.child.stdin?.end()
      await delay(650)
      expect(holder.child.exitCode).toBeNull()
      expect(holder.child.signalCode).toBeNull()

      // A far-future wall clock must not expire or steal the lease: no timeout exists.
      const farFuture = providerFor(fixture, { now: () => Date.now() + 10 * 365 * 86_400_000 })
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const result = await farFuture.acquire(fixture.profile, fixture.budget)
        expect(result.ok).toBe(false)
        if (result.ok) throw new Error('expected contention while holder is stopped')
        expect(result.error.code).toBe('registry-contended')
        await delay(150)
      }
      expect(lstatSync(leaseFile, { bigint: true }).ino).toBe(inode)
      holder.child.kill('SIGCONT')
    } finally {
      await holder.stop()
    }
    expect((await holder.wait()).code).toBe(0)
    const acquired = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    await acquired.dispose()
  }))

  it('returns capability-missing for Windows or cross-platform lease requests without creating a lock file', withFixture('lease-capability', async (fixture) => {
    const directory = leaseDirectory(fixture)
    const requested: Platform = process.platform === 'win32' ? 'win32' : 'win32'
    const options: PlatformLeaseOptions = process.platform === 'win32'
      ? { directory, store: fixture.store }
      : { directory, store: fixture.store, platform: requested }
    const result = await createPlatformLeaseProvider(options).acquire(fixture.profile, fixture.budget)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected capability-missing')
    expect(result.error.code).toBe('capability-missing')
    expect(result.error.message).toMatch(/Windows|NOT_RUN|host/)
    expect(existsSync(fixture.paths().lease)).toBe(false)
    if (process.platform === 'darwin') {
      const cross = await createPlatformLeaseProvider({ directory, store: fixture.store, platform: 'linux' }).acquire(fixture.profile, fixture.budget)
      expect(cross.ok).toBe(false)
      if (!cross.ok) expect(cross.error.code).toBe('capability-missing')
    }
  }))

  it.skipIf(!POSIX)('rejects a mismatched Store, unsafe lease paths and bad budgets without writing', withFixture('lease-unsafe', async (fixture) => {
    const directory = leaseDirectory(fixture)
    const leaseFile = fixture.paths().lease
    const otherStore = 'store-other' as StoreId
    const otherProfile = { ...fixture.profile, store: otherStore }
    const mismatched = await providerFor(fixture).acquire(otherProfile, fixture.budget)
    expect(mismatched.ok).toBe(false)
    if (!mismatched.ok) expect(mismatched.error.code).toBe('store-mismatch')
    expect(existsSync(leaseFile)).toBe(false)

    writeFileSync(leaseFile, 'old', { mode: 0o600 })
    chmodSync(leaseFile, 0o644)
    const widened = await providerFor(fixture).acquire(fixture.profile, fixture.budget)
    expect(widened.ok).toBe(false)
    if (!widened.ok) expect(widened.error.code).toBe('store-file-unsafe')
    expect(Number(statSync(leaseFile).mode) & 0o777).toBe(0o644)
    expect(readFileSync(leaseFile, 'utf8')).toBe('old')

    rmSync(leaseFile)
    const target = join(fixture.base, 'target.lock')
    writeFileSync(target, 'target', { mode: 0o600 })
    symlinkSync(target, leaseFile)
    const linked = await providerFor(fixture).acquire(fixture.profile, fixture.budget)
    expect(linked.ok).toBe(false)
    if (!linked.ok) expect(linked.error.code).toBe('store-file-unsafe')
    expect(readFileSync(target, 'utf8')).toBe('target')
    rmSync(leaseFile)

    chmodSync(directory, 0o755)
    const wideDir = await providerFor(fixture).acquire(fixture.profile, fixture.budget)
    expect(wideDir.ok).toBe(false)
    if (!wideDir.ok) expect(wideDir.error.code).toBe('store-dir-unsafe')
    expect(Number(statSync(directory).mode) & 0o777).toBe(0o755)
    chmodSync(directory, 0o700)

    const controller = new AbortController()
    controller.abort()
    const cancelled = await providerFor(fixture).acquire(fixture.profile, { signal: controller.signal, deadlineMonoMs: Number.POSITIVE_INFINITY })
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) expect(cancelled.error.code).toBe('cancelled')
    const expired = await providerFor(fixture).acquire(fixture.profile, { signal: new AbortController().signal, deadlineMonoMs: -1 })
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.error.code).toBe('timeout')
    expect(existsSync(leaseFile)).toBe(false)
  }))

  it.skipIf(!POSIX)('fails assertHeld when the lease path is replaced while held, without losing the descriptor', withFixture('lease-replaced', async (fixture) => {
    const directory = leaseDirectory(fixture)
    const leaseFile = fixture.paths().lease
    const lease = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    const inode = lstatSync(leaseFile, { bigint: true }).ino
    rmSync(leaseFile)
    writeFileSync(leaseFile, 'replacement', { mode: 0o600 })
    expect(lstatSync(leaseFile, { bigint: true }).ino).not.toBe(inode)
    const held = lease.assertHeld()
    expect(held.ok).toBe(false)
    if (!held.ok) expect(held.error.code).toBe('lease-lost')
    expect(existsSync(join(directory, 'store.lease'))).toBe(true)
    await lease.dispose()
  }))

  it.skipIf(!POSIX)('retries a bounded number of times when the lease path is replaced between open and lock verification', withFixture('lease-retry', async (fixture) => {
    const directory = leaseDirectory(fixture)
    const leaseFile = fixture.paths().lease
    expect(leaseFile).toBe(join(directory, 'store.lease'))
    const expectedUid = process.getuid!()
    let replaced = 0
    const acquired = await acquirePosixLease(leaseFile, expectedUid, {
      maxAttempts: 3,
      beforeLock: (attempt) => {
        if (attempt === 0) {
          replaced += 1
          rmSync(leaseFile)
          writeFileSync(leaseFile, 'fresh-inode', { mode: 0o600 })
        }
      },
    })
    expect(replaced).toBe(1)
    const fd = unwrap(acquired)
    try {
      const locked = fstatSync(fd, { bigint: true })
      const current = lstatSync(leaseFile, { bigint: true })
      expect(current.ino).toBe(locked.ino)
      expect(readFileSync(leaseFile, 'utf8')).toBe('fresh-inode')
    } finally {
      closeSync(fd)
    }

    let swaps = 0
    const unstable = await acquirePosixLease(leaseFile, expectedUid, {
      maxAttempts: 2,
      beforeLock: () => {
        swaps += 1
        rmSync(leaseFile)
        writeFileSync(leaseFile, 'swap-' + String(swaps), { mode: 0o600 })
      },
    })
    expect(swaps).toBe(2)
    expect(unstable.ok).toBe(false)
    if (unstable.ok) throw new Error('expected path replacement to exhaust retries')
    expect(unstable.error.code).toBe('registry-contended')
    expect(unstable.error.message).toMatch(/replaced/)
    expect(existsSync(leaseFile)).toBe(true)
  }))

  it.skipIf(!POSIX)('generates fresh ownerInstance and leaseNonce per term and honours id and now providers', withFixture('lease-identity', async (fixture) => {
    leaseDirectory(fixture)
    const generated = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    const firstOwner = generated.ownerInstance
    const firstNonce = generated.leaseNonce
    expect(firstOwner).toMatch(uuid)
    expect(firstNonce).toMatch(sha256)
    await generated.dispose()
    const regenerated = unwrap(await providerFor(fixture).acquire(fixture.profile, fixture.budget))
    expect(regenerated.ownerInstance).not.toBe(firstOwner)
    expect(regenerated.leaseNonce).not.toBe(firstNonce)
    await regenerated.dispose()

    const fixedProvider = providerFor(fixture, {
      id: () => 'owner-generated-by-provider' as Id,
      now: () => 1_700_000_000_000,
    })
    const fixed = unwrap(await fixedProvider.acquire(fixture.profile, fixture.budget))
    expect(fixed.ownerInstance).toBe('owner-generated-by-provider')
    expect(fixed.acquiredAt).toBe(1_700_000_000_000)
    const fixedNonce = fixed.leaseNonce
    await fixed.dispose()
    const fixedAgain = unwrap(await fixedProvider.acquire(fixture.profile, fixture.budget))
    expect(fixedAgain.ownerInstance).toBe('owner-generated-by-provider')
    expect(fixedAgain.acquiredAt).toBe(1_700_000_000_000)
    expect(fixedAgain.leaseNonce).not.toBe(fixedNonce)
    await fixedAgain.dispose()

    const explicitProvider = providerFor(fixture, {
      ownerInstance: 'owner-explicit' as Id,
      leaseNonce: 'c'.repeat(64) as never,
    })
    const explicit = unwrap(await explicitProvider.acquire(fixture.profile, fixture.budget))
    expect(explicit.ownerInstance).toBe('owner-explicit')
    expect(explicit.leaseNonce).toBe('c'.repeat(64))
    await explicit.dispose()
  }))

  it('reports lease availability and NOT_RUN limits per platform', () => {
    const host = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'win32'
    const current = platformAvailability().find(entry => entry.feature === 'store-lease')
    expect(current).toBeDefined()
    if (host === 'win32') {
      expect(current!.status).toBe('unavailable')
      expect(current!.reason).toMatch(/Windows|NOT_RUN/)
    } else {
      expect(current!.status).toBe('available')
      expect(current!.verifiedOnHost).toBe(host === 'darwin')
      if (host !== 'darwin') expect(current!.reason).toMatch(/NOT_RUN/)
    }
    const windows = platformAvailability('win32').find(entry => entry.feature === 'store-lease')
    expect(windows).toMatchObject({ status: 'unavailable', verifiedOnHost: false })
    expect(windows!.reason).toMatch(/Windows|NOT_RUN/)
    if (process.platform === 'darwin') {
      const linux = platformAvailability('linux').find(entry => entry.feature === 'store-lease')
      expect(linux).toMatchObject({ status: 'available', verifiedOnHost: false })
      expect(linux!.reason).toMatch(/NOT_RUN/)
    }
    expect(PLATFORM_ERROR_CODES.registryContended).toBe('registry-contended')
    expect(PLATFORM_ERROR_CODES.leaseLost).toBe('lease-lost')
    expect(PLATFORM_ERROR_CODES.capabilityMissing).toBe('capability-missing')
  })

  it('rejects invalid provider options before any lock attempt', () => {
    const fixture = createPlatformFixture('lease-options')
    try {
      const directory = leaseDirectory(fixture)
      expect(() => createPlatformLeaseProvider({ directory: 'relative/path', store: fixture.store })).toThrow(/absolute/)
      expect(() => createPlatformLeaseProvider({ directory, store: fixture.store, leaseFile: '../escape.lease' })).toThrow(/single safe/)
      expect(() => createPlatformLeaseProvider({ directory, store: fixture.store, leaseFile: 'nested/store.lease' })).toThrow(/single safe/)
    } finally {
      fixture.dispose()
    }
  })
})
