/**
 * Store-wide kernel lease adapter for the Authority Owner.
 *
 * POSIX takes a non-blocking exclusive flock on a private lease file through
 * the repository's node-addon primitive. The file is opened without following
 * symlinks and is never unlinked or recreated; after locking, the held inode
 * must still be the one the configured path names, otherwise the opener retries
 * a bounded number of times. Contention fails closed as registry-contended;
 * there is no timeout, heartbeat or PID stealing. Releasing closes the
 * descriptor, which drops the kernel lock. Windows holds a non-inheritable share-zero handle on prepared NTFS media.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/platform/lease
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import type { AuthorityLease, Budget, Lease, Result, Task } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Hash, Id, Platform, Profile, StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { windowsLease } from './windows.ts'
import { darwinAclWidening } from './acl.ts'
import {
  describeError,
  errorCodeOf,
  PLATFORM_ERROR_CODES,
  platformBudgetDenial,
  PROTECTED_STORE_LAYOUT,
  resolveHostPlatform,
} from './shared.ts'

const CLOEXEC = process.platform === 'darwin' ? 0x1000000 : 0x80000
const OPEN_EXISTING_FLAGS = constants.O_RDWR | constants.O_NOFOLLOW | CLOEXEC
const OPEN_CREATE_FLAGS = OPEN_EXISTING_FLAGS | constants.O_CREAT | constants.O_EXCL
const DEFAULT_MAX_ATTEMPTS = 4

/** Oversized or control-bearing paths are rejected before any file operation. */
function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isSafeLeaseFileName(name: string): boolean {
  if (name.length === 0 || name === '.' || name === '..') return false
  if (name.includes('/') || name.includes('\\') || name.includes('\0') || hasControlCharacters(name)) return false
  return true
}

/** Options for {@link createPlatformLeaseProvider}. */
export type PlatformLeaseOptions = {
  /**
   * Private Store directory that holds the lease file. It must exist as a uid-owned 0700
   * directory, or be creatable by one mkdir (its parents must already exist); the adapter
   * never unlinks the lease file.
   */
  readonly directory: string
  /** Store this lease elects. */
  readonly store: StoreId
  /** Single lease file name inside the directory; defaults to store.lease. */
  readonly leaseFile?: string
  /** Optional target platform; cross-platform requests fail capability-missing instead of simulating. */
  readonly platform?: Platform
  /** Fixed runtime instance identity; defaults to a fresh generator per acquire. */
  readonly ownerInstance?: Id
  /** Fixed Owner-term nonce; defaults to a fresh random SHA-256 per acquire. */
  readonly leaseNonce?: Hash
  /** Generator for ownerInstance when it is not fixed; defaults to randomUUID. */
  readonly id?: () => Id
  /** Wall clock for the acquisition timestamp diagnostic only; never used to expire or steal. */
  readonly now?: () => number
}

/** Values required to construct a held {@link StoreLease}. */
export type StoreLeaseInit = {
  readonly fd: number
  readonly store: StoreId
  readonly ownerInstance: Id
  readonly leaseNonce: Hash
  readonly directory: string
  readonly leaseFile: string
  readonly acquiredAt: number
  readonly platform: Platform
  readonly expectedUid: number
}

/** One held Store lease backed by an open flock descriptor. */
export class StoreLease implements Lease {
  /** Store this lease elects. */
  readonly store: StoreId
  /** Runtime instance identity of the holding process. */
  readonly ownerInstance: Id
  /** Unpredictable nonce of this Owner term. */
  readonly leaseNonce: Hash
  /** Private directory that holds the lease file. */
  readonly directory: string
  /** Absolute lease file path; the file is never unlinked or recreated. */
  readonly leaseFile: string
  /** Wall-clock acquisition timestamp for diagnostics; never a lease timeout. */
  readonly acquiredAt: number
  /** Effective platform that acquired the kernel lock. */
  readonly platform: Platform
  private readonly expectedUid: number
  private fd: number | undefined

  /**
   * @param init - descriptor, identity and path values produced by an acquisition.
   */
  constructor(init: StoreLeaseInit) {
    this.store = init.store
    this.ownerInstance = init.ownerInstance
    this.leaseNonce = init.leaseNonce
    this.directory = init.directory
    this.leaseFile = init.leaseFile
    this.acquiredAt = init.acquiredAt
    this.platform = init.platform
    this.expectedUid = init.expectedUid
    this.fd = init.fd
  }

  /** Whether this handle still owns an open descriptor. */
  get isHeld(): boolean {
    return this.fd !== undefined
  }

  /**
   * Verify that the kernel lock is still held and the path still names the
   * locked inode. A replaced, unlinked or widened lease path fails closed.
   * @returns ok(true) while held, otherwise a lease-lost denial.
   */
  assertHeld(): Result<true> {
    const fd = this.fd
    if (fd === undefined) {
      return fail(PLATFORM_ERROR_CODES.leaseLost, 'the store lease has been disposed')
    }
    try {
      const held = fstatSync(fd, { bigint: true })
      const current = lstatSync(this.leaseFile, { bigint: true })
      if (!held.isFile() || !current.isFile() || current.isSymbolicLink()) {
        return fail(PLATFORM_ERROR_CODES.leaseLost, 'the lease path is no longer a regular file')
      }
      if (current.dev !== held.dev || current.ino !== held.ino) {
        return fail(PLATFORM_ERROR_CODES.leaseLost, 'the lease path no longer names the locked inode')
      }
      if (current.nlink !== 1n) {
        return fail(PLATFORM_ERROR_CODES.leaseLost, 'the lease file now has multiple hard links')
      }
      if (current.uid !== BigInt(this.expectedUid) || (Number(current.mode) & 0o777) !== 0o600) {
        return fail(PLATFORM_ERROR_CODES.leaseLost, 'the lease file ownership or mode changed while held')
      }
      return ok(true)
    } catch (error) {
      return fail(PLATFORM_ERROR_CODES.leaseLost, 'the store lease can no longer be verified: ' + describeError(error))
    }
  }

  /**
   * Release the kernel lock by closing the descriptor only. The lease file is
   * retained for the next holder. Idempotent.
   * @returns resolves after the descriptor is closed.
   */
  async dispose(): Promise<void> {
    const fd = this.fd
    if (fd === undefined) return
    this.fd = undefined
    try {
      closeSync(fd)
    } catch (error) {
      if (errorCodeOf(error) !== 'EBADF') throw error
    }
  }
}

function randomOwnerInstance(): Id {
  return randomUUID() as Id
}

function randomLeaseNonce(): Hash {
  return createHash('sha256').update(randomBytes(32)).digest('hex') as Hash
}

function ensureLeaseDirectory(directory: string, expectedUid: number): Result<true> {
  let info: BigIntStats
  try {
    info = lstatSync(directory, { bigint: true })
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') {
      return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot inspect the lease directory: ' + describeError(error))
    }
    try {
      mkdirSync(directory, { mode: 0o700 })
    } catch (createError) {
      if (errorCodeOf(createError) !== 'EEXIST') {
        return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot create the lease directory: ' + describeError(createError))
      }
    }
    try {
      info = lstatSync(directory, { bigint: true })
    } catch (statError) {
      return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot inspect the lease directory: ' + describeError(statError))
    }
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'the lease directory is not a real directory: ' + directory)
  }
  if (info.uid !== BigInt(expectedUid)) {
    return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'the lease directory is owned by uid ' + String(info.uid) + '; expected ' + String(expectedUid))
  }
  const mode = Number(info.mode) & 0o777
  if (mode !== 0o700) {
    return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'the lease directory has mode 0' + mode.toString(8) + '; expected 0700')
  }
  const widened = darwinAclWidening(directory, expectedUid)
  if (widened !== undefined) return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, widened)
  return ok(true)
}

function verifyOpenLeaseFd(fd: number, leaseFile: string, expectedUid: number): Result<true> {
  let info: BigIntStats
  try {
    info = fstatSync(fd, { bigint: true })
  } catch (error) {
    return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'cannot inspect the opened lease file: ' + describeError(error))
  }
  if (!info.isFile()) {
    return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the lease path is not a regular file: ' + leaseFile)
  }
  if (info.nlink !== 1n) {
    return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the lease file has ' + String(info.nlink) + ' hard links; expected 1')
  }
  if (info.uid !== BigInt(expectedUid)) {
    return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the lease file is owned by uid ' + String(info.uid) + '; expected ' + String(expectedUid))
  }
  const mode = Number(info.mode) & 0o777
  if (mode !== 0o600) {
    return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the lease file has mode 0' + mode.toString(8) + '; expected 0600')
  }
  return ok(true)
}

function openPrivateLeaseFile(leaseFile: string, expectedUid: number): Result<number> {
  let fd: number | undefined
  for (let attempt = 0; attempt < 4 && fd === undefined; attempt += 1) {
    try {
      fd = openSync(leaseFile, OPEN_EXISTING_FLAGS)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'ENOENT') {
        try {
          fd = openSync(leaseFile, OPEN_CREATE_FLAGS, 0o600)
        } catch (createError) {
          const createCode = errorCodeOf(createError)
          if (createCode === 'EEXIST') continue
          return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'cannot create the lease file: ' + describeError(createError))
        }
      } else if (code === 'ELOOP') {
        return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the lease path is a symbolic link: ' + leaseFile)
      } else {
        return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'cannot open the lease file: ' + describeError(error))
      }
    }
  }
  if (fd === undefined) {
    return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the lease file could not be opened consistently: ' + leaseFile)
  }
  const opened = fd
  const verified = verifyOpenLeaseFd(opened, leaseFile, expectedUid)
  if (!verified.ok) {
    closeSync(opened)
    return verified
  }
  const widened = darwinAclWidening(leaseFile, expectedUid)
  if (widened !== undefined) {
    closeSync(opened)
    return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, widened)
  }
  return ok(opened)
}

function flockFailure(error: unknown, leaseFile: string): Result<never> {
  const code = errorCodeOf(error)
  if (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EBUSY') {
    return fail(PLATFORM_ERROR_CODES.registryContended, 'the store lease is held by another process (' + leaseFile + ')')
  }
  return fail(
    PLATFORM_ERROR_CODES.capabilityMissing,
    'the kernel flock primitive is unavailable for ' + leaseFile + ': ' + describeError(error),
  )
}

/** Test-only scheduling seam for the bounded inode-retry path. */
export type PosixLeaseHooks = {
  /** Runs after the lease file descriptor is opened and before the non-blocking lock is requested. */
  readonly beforeLock?: (attempt: number, fd: number) => void
  /** Maximum open/lock/verify attempts; defaults to 4. */
  readonly maxAttempts?: number
}

/**
 * Acquire a non-blocking exclusive flock on a private lease file.
 *
 * The path is opened without following symlinks, verified as a private
 * single-link regular file, locked, and re-verified against the configured
 * path. A replaced or unlinked path is retried a bounded number of times; the
 * file is never unlinked or recreated, and no timeout or PID heuristic exists.
 * @param leaseFile - absolute lease file path.
 * @param expectedUid - uid that must own the file.
 * @param hooks - optional scheduling seam used by tests to replace the path deterministically.
 * @returns the locked descriptor on success, otherwise a structured denial.
 */
export async function acquirePosixLease(
  leaseFile: string,
  expectedUid: number,
  hooks: PosixLeaseHooks = {},
): Promise<Result<number>> {
  const maxAttempts = hooks.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const opened = openPrivateLeaseFile(leaseFile, expectedUid)
    if (!opened.ok) return opened
    const fd = opened.value
    hooks.beforeLock?.(attempt, fd)
    try {
      await tryLockExclusive(fd)
    } catch (error) {
      closeSync(fd)
      if (errorCodeOf(error) === 'EINTR') continue
      return flockFailure(error, leaseFile)
    }
    let current: BigIntStats
    try {
      current = lstatSync(leaseFile, { bigint: true })
    } catch (error) {
      closeSync(fd)
      if (errorCodeOf(error) === 'ENOENT') continue
      return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'cannot re-stat the lease path: ' + describeError(error))
    }
    if (current.isSymbolicLink() || !current.isFile()) {
      closeSync(fd)
      return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the lease path is no longer a regular file: ' + leaseFile)
    }
    let held: BigIntStats
    try {
      held = fstatSync(fd, { bigint: true })
    } catch (error) {
      closeSync(fd)
      return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'cannot re-inspect the locked lease descriptor: ' + describeError(error))
    }
    if (current.dev === held.dev && current.ino === held.ino) return ok(fd)
    closeSync(fd)
  }
  return fail(
    PLATFORM_ERROR_CODES.registryContended,
    'the lease path was replaced while acquiring its kernel lock; retried ' + String(maxAttempts) + ' times (' + leaseFile + ')',
  )
}

function normalizeOptions(options: PlatformLeaseOptions): {
  readonly directory: string
  readonly store: StoreId
  readonly leaseFile: string
  readonly platform: Platform | undefined
  readonly ownerInstance: Id | undefined
  readonly leaseNonce: Hash | undefined
  readonly id: (() => Id) | undefined
  readonly now: (() => number) | undefined
} {
  if (typeof options.directory !== 'string' || options.directory.length === 0) {
    throw new TypeError('createPlatformLeaseProvider requires a non-empty directory')
  }
  if (options.directory.includes('\0') || hasControlCharacters(options.directory)) {
    throw new TypeError('createPlatformLeaseProvider directory must not contain NUL or control characters')
  }
  if (!isAbsolute(options.directory)) {
    throw new TypeError('createPlatformLeaseProvider directory must be absolute')
  }
  const directory = resolve(options.directory)
  const name = options.leaseFile ?? PROTECTED_STORE_LAYOUT.leaseFile
  if (!isSafeLeaseFileName(name)) {
    throw new TypeError('createPlatformLeaseProvider leaseFile must be a single safe file name')
  }
  return {
    directory,
    store: options.store,
    leaseFile: join(directory, name),
    platform: options.platform,
    ownerInstance: options.ownerInstance,
    leaseNonce: options.leaseNonce,
    id: options.id,
    now: options.now,
  }
}

/** AuthorityLease provider that elects one POSIX flock holder per Store. */
export class PlatformLeaseProvider implements AuthorityLease {
  private readonly directory: string
  private readonly store: StoreId
  private readonly leaseFile: string
  private readonly platform: Platform | undefined
  private readonly fixedOwnerInstance: Id | undefined
  private readonly fixedLeaseNonce: Hash | undefined
  private readonly id: (() => Id) | undefined
  private readonly now: (() => number) | undefined

  /**
   * @param options - Store, private directory and optional identity overrides.
   */
  constructor(options: PlatformLeaseOptions) {
    const normalized = normalizeOptions(options)
    this.directory = normalized.directory
    this.store = normalized.store
    this.leaseFile = normalized.leaseFile
    this.platform = normalized.platform
    this.fixedOwnerInstance = normalized.ownerInstance
    this.fixedLeaseNonce = normalized.leaseNonce
    this.id = normalized.id
    this.now = normalized.now
  }

  /**
   * Attempt to become the single Owner for the configured Store.
   * @param profile - Profile requesting the Store; its StoreId must match this provider.
   * @param b - caller budget; an aborted signal or past deadline denies before any lock attempt.
   * @returns the held StoreLease, or a structured denial (registry-contended, capability-missing, ...).
   */
  async acquire(profile: Profile, b: Budget): Task<Lease> {
    const denied = platformBudgetDenial(b)
    if (denied !== undefined) return denied
    if (profile.store !== this.store) {
      return fail(
        PLATFORM_ERROR_CODES.storeMismatch,
        'the lease provider elects Store ' + String(this.store) + ', not ' + String(profile.store),
      )
    }
    const platform = resolveHostPlatform(this.platform)
    if (!platform.ok) return platform
    if (platform.value === 'win32') {
      return windowsLease(this.leaseFile, {
        store: this.store,
        ownerInstance: this.fixedOwnerInstance ?? this.id?.() ?? randomOwnerInstance(),
        leaseNonce: this.fixedLeaseNonce ?? randomLeaseNonce(),
      })
    }
    const expectedUid = process.getuid?.()
    if (expectedUid === undefined) {
      return fail(PLATFORM_ERROR_CODES.capabilityMissing, 'POSIX uid is unavailable in this process')
    }
    const directory = ensureLeaseDirectory(this.directory, expectedUid)
    if (!directory.ok) return directory
    const acquired = await acquirePosixLease(this.leaseFile, expectedUid)
    if (!acquired.ok) return acquired
    const ownerInstance = this.fixedOwnerInstance ?? (this.id !== undefined ? this.id() : randomOwnerInstance())
    const leaseNonce = this.fixedLeaseNonce ?? randomLeaseNonce()
    const acquiredAt = this.now !== undefined ? this.now() : Date.now()
    return ok(new StoreLease({
      fd: acquired.value,
      store: this.store,
      ownerInstance,
      leaseNonce,
      directory: this.directory,
      leaseFile: this.leaseFile,
      acquiredAt,
      platform: platform.value,
      expectedUid,
    }))
  }
}

/**
 * Create a Store lease provider for one protected Store directory.
 * @param options - Store, private directory, optional lease file and identity values.
 * @returns an AuthorityLease backed by a POSIX flock (or honest capability denial elsewhere).
 */
export function createPlatformLeaseProvider(options: PlatformLeaseOptions): AuthorityLease {
  return new PlatformLeaseProvider(options)
}
