/**
 * Store-wide kernel lease for the multi-root registry.
 *
 * The JSON storage backend is memory-authoritative after `open`: it reads the
 * domain document once, then every write is an atomic rewrite of that in-memory
 * snapshot. Two DSH processes sharing one storage root can therefore each grant
 * a stale set, and a later rewrite silently drops the other process's mutation.
 * The in-process `chains` queue in `registry.ts` cannot see that race.
 *
 * This lease makes one process the Registry Authority for the whole
 * `multi_root_workspace` medium. The arbiter is the kernel, matching upstream
 * session JSONL persistence: POSIX non-blocking `flock(2)` via
 * `@deepseek-ai/node-addon-system/flock`, Windows a named kernel semaphore.
 * There is no TTL and no stale-PID algorithm — the kernel releases the lock
 * when the holder's descriptor (or last object handle) closes, including on
 * crash. See ADR-0007.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/registry-lease
 */

import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The host's flock addon. A packed plugin is installed in a profile whose
 * node_modules need not contain the Host runtime's own addons, so a static
 * import would make the standalone activation entry unloadable. Resolve the
 * Host entry first (the same native image the Host uses), then the ordinary
 * package resolution. This is a genuine runtime-selected module, not a literal
 * build-time dependency.
 */
let flockPromise: Promise<{ tryLockExclusive(fd: number): Promise<void> | void }> | undefined
async function flock () {
  if (flockPromise !== undefined) return await flockPromise
  flockPromise = (async () => {
    const candidates: string[] = []
    const bases = [process.env.DSH_BIN, process.argv[1], import.meta.url]
    // A user may launch the activation entry without DSH_BIN; the pinned Host
    // itself is then the only place its native addon is installed.
    try {
      const { execFileSync } = await import('node:child_process')
      const which = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
      if (which !== '') bases.unshift(which)
    } catch {}
    for (const base of bases) {
      if (typeof base !== 'string' || base === '') continue
      try { candidates.push(createRequire(base).resolve('@deepseek-ai/node-addon-system/flock')) } catch {}
    }
    for (const candidate of candidates) {
      try {
        const module = await import(pathToFileURL(candidate).href)
        if (typeof module.tryLockExclusive === 'function') return module as { tryLockExclusive(fd: number): Promise<void> | void }
      } catch {}
    }
    return await import('@deepseek-ai/node-addon-system/flock') as { tryLockExclusive(fd: number): Promise<void> | void }
  })()
  return await flockPromise
}

/** Exposed for the Core's one-shot legacy/fork locks; same Host addon. */
export async function loadFlock (): Promise<{ tryLockExclusive(fd: number): Promise<void> | void }> {
  return await flock()
}

/** How a held lease is represented on each platform. */
type HeldLease =
  | { readonly kind: 'posix'; readonly fd: number; readonly dev: number; readonly ino: number; readonly path: string }
  | { readonly kind: 'win32'; readonly release: () => void; readonly dev: number; readonly ino: number; readonly path: string }

/** Thrown when another live process already holds the registry lease. */
export class RegistryLeaseContendedError extends Error {
  /** Stable code the registry maps onto `registry-contended`. */
  readonly code = 'registry-contended' as const
  /** Absolute lock path that was contended. */
  readonly leasePath: string

  /**
   * @param leasePath - the store-wide lock path that was contended.
   */
  constructor(leasePath: string) {
    super(`the root registry lease is held by another DSH process (${leasePath})`)
    this.name = 'RegistryLeaseContendedError'
    this.leasePath = leasePath
  }
}

/** Whether a native lock failure means another holder keeps the lock. */
function isLockContention(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EBUSY'
}

/**
 * One held store-wide registry lock. Constructed only by
 * {@link RegistryAuthorityLease.acquire}; `release` closes the descriptor or
 * handle, which is what releases the lock.
 */
export class RegistryAuthorityLease {
  private released = false

  private constructor(private readonly held: HeldLease) {}

  /**
   * Acquire the exclusive kernel lock for one registry store.
   *
   * POSIX opens `leasePath` (creating it and its parent) and takes a
   * non-blocking exclusive flock. Because flock names an inode, the holder then
   * verifies the locked inode is still the file at `leasePath` and retries
   * otherwise — an unlinked-and-recreated lock file carries a fresh inode.
   * Windows never flocks the file: it holds a named kernel semaphore derived
   * from the canonical path so readers and directory removal stay free.
   * @param leasePath - absolute path of the lock file (store-wide, beside the domain JSON).
   * @returns the held lease.
   * @throws {RegistryLeaseContendedError} while another holder keeps the lock.
   */
  static async acquire(leasePath: string): Promise<RegistryAuthorityLease> {
    mkdirSync(dirname(leasePath), { recursive: true, mode: 0o700 })
    if (process.platform === 'win32') {
      const { acquireWin32Lease } = await import('./registry-lease-win32.ts')
      let release: () => void
      try {
        release = await acquireWin32Lease(leasePath)
      } catch (error: unknown) {
        if (isLockContention(error)) throw new RegistryLeaseContendedError(leasePath)
        throw error
      }
      // A named semaphore has no file inode; the path identity is captured so a
      // caller can still detect a replaced lease spelling. Liveness remains the
      // kernel object, not this stat.
      const info = statSync(leasePath, { bigint: true })
      return new RegistryAuthorityLease({ kind: 'win32', release, path: leasePath, dev: Number(info.dev), ino: Number(info.ino) })
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fd = openSync(leasePath, 'w', 0o600)
      try {
        try {
          await (await flock()).tryLockExclusive(fd)
        } catch (error: unknown) {
          if (isLockContention(error)) throw new RegistryLeaseContendedError(leasePath)
          throw error
        }
        const held = fstatSync(fd, { bigint: true })
        let current: ReturnType<typeof statSync> | undefined
        try {
          current = statSync(leasePath, { bigint: true })
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (current !== undefined && current.ino === held.ino && current.dev === held.dev) {
          // Creation-time protection: the lock file is authority material. The
          // open mode only covers a new file; chmod also repairs a legacy 0644
          // file before the owner is published.
          chmodSync(leasePath, 0o600)
          return new RegistryAuthorityLease({ kind: 'posix', fd, path: leasePath, dev: Number(held.dev), ino: Number(held.ino) })
        }
      } catch (error: unknown) {
        closeSync(fd)
        throw error
      }
      closeSync(fd)
    }
    throw new RegistryLeaseContendedError(leasePath)
  }

  /**
   * Release the kernel lock by closing its descriptor or handle. The POSIX
   * lock file is never removed: keeping it preserves the stable inode later
   * lockers verify against. POSIX close is synchronous so a fiber disposer that
   * does not await this promise still drops the flock before returning.
   * Idempotent.
   */
  /** Inode identity captured when the lock was acquired (POSIX) or the path stat (Windows). */
  identity(): { readonly dev: number; readonly ino: number } {
    return { dev: this.held.dev, ino: this.held.ino }
  }

  /**
   * Re-stat the live lock handle (POSIX) or path (Windows). A caller compares
   * this with {@link identity} and with the database row to detect a replaced
   * lease path or a closed handle. It never re-acquires authorization.
   */
  liveIdentity(): { readonly dev: number; readonly ino: number } {
    if (this.held.kind === 'posix') {
      const info = fstatSync(this.held.fd, { bigint: true })
      return { dev: Number(info.dev), ino: Number(info.ino) }
    }
    try {
      const info = statSync(this.held.path, { bigint: true })
      return { dev: Number(info.dev), ino: Number(info.ino) }
    } catch {
      return { dev: -1, ino: -1 }
    }
  }

  /** Absolute lock path this lease was acquired for. */
  get path(): string {
    return this.held.path
  }

  async release(): Promise<void> {
    if (this.released) return
    this.released = true
    if (this.held.kind === 'win32') {
      this.held.release()
      return
    }
    closeSync(this.held.fd)
  }
}
