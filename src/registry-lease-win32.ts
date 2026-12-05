/**
 * Windows named-kernel-semaphore adapter for the registry authority lease.
 *
 * This follows the same kernel-object contract as upstream
 * `SessionWriteLease` (published `@deepseek-ai/dsh-session-persistence-jsonl`
 * 0.1.5-rc.2): a count-1 named semaphore, a zero-timeout wait, and release by
 * restoring the count then closing the handle — the object dies with its last
 * handle, including on process death. It is a local reimplementation; it does
 * not deep-import `session-persistence-jsonl/src/win32.ts` (ADR-0002).
 *
 * Koffi is loaded lazily so POSIX processes never load it.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/registry-lease-win32
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { loadHostKoffi } from './compat/koffi.ts'

const WAIT_OBJECT_0 = 0
const WAIT_TIMEOUT = 258
const ERROR_SHARING_VIOLATION = 32

type Win32Fn = (...args: readonly unknown[]) => number

interface Kernel32 {
  readonly createSemaphoreW: Win32Fn
  readonly waitForSingleObject: Win32Fn
  readonly releaseSemaphore: Win32Fn
  readonly closeHandle: Win32Fn
  readonly getLastError: Win32Fn
}

let bindings: Kernel32 | undefined

/** Load kernel32 through Koffi the first time a Windows process needs it. */
async function kernel32(): Promise<Kernel32> {
  if (bindings !== undefined) return bindings
  const koffi = await loadHostKoffi()
  const library = (koffi as { load: (name: string) => {
    func: (convention: string, name: string, ret: string, args: readonly string[]) => Win32Fn
  } }).load('kernel32.dll')
  bindings = {
    createSemaphoreW: library.func('__stdcall', 'CreateSemaphoreW', 'intptr', ['void*', 'int', 'int', 'str16']),
    waitForSingleObject: library.func('__stdcall', 'WaitForSingleObject', 'uint', ['intptr', 'uint']),
    releaseSemaphore: library.func('__stdcall', 'ReleaseSemaphore', 'int', ['intptr', 'int', 'void*']),
    closeHandle: library.func('__stdcall', 'CloseHandle', 'int', ['intptr']),
    getLastError: library.func('__stdcall', 'GetLastError', 'uint', []),
  }
  return bindings
}

/**
 * A syscall-shaped error so POSIX contention (`EAGAIN`) and Windows contention
 * (`EBUSY`) can share one `isLockContention` check.
 */
function win32Error(syscall: string, win32Code: number, path: string, dest: string): NodeJS.ErrnoException {
  const code = win32Code === ERROR_SHARING_VIOLATION ? 'EBUSY' : 'EIO'
  const error = new Error(`${syscall} ${code} (Win32 ${win32Code}): ${path} -> ${dest}`) as NodeJS.ErrnoException
  error.code = code
  error.errno = win32Code
  error.syscall = syscall
  error.path = path
  return error
}

/**
 * Derive the semaphore name from the physical parent directory, resolving
 * junctions, symlinks and short path aliases before case folding and hashing.
 * @param path - the lock path; its parent exists, but the file need not.
 * @returns the store's kernel-object name.
 */
export function leaseNameWin32(path: string): string {
  const absolute = resolve(path)
  const physical = join(realpathSync.native(dirname(absolute)), basename(absolute)).toLowerCase()
  return `Local\\dsh-multi-root-registry-${createHash('sha256').update(physical).digest('hex')}`
}

/**
 * Acquire the semaphore for the physical store directory.
 * @param path - the lock path whose canonical parent names the semaphore.
 * @returns a synchronous release closure bound to the exact native function pointers acquired with the handle.
 */
export async function acquireWin32Lease(path: string): Promise<() => void> {
  const api = await kernel32()
  const name = leaseNameWin32(path)
  const handle = api.createSemaphoreW(null, 1, 1, name)
  if (handle === 0) throw win32Error('CreateSemaphoreW', api.getLastError(), path, name)
  const wait = api.waitForSingleObject(handle, 0)
  if (wait === WAIT_OBJECT_0) return () => releaseLockHandleWin32(api, handle)
  api.closeHandle(handle)
  if (wait === WAIT_TIMEOUT) throw win32Error('WaitForSingleObject', ERROR_SHARING_VIOLATION, path, name)
  throw win32Error('WaitForSingleObject', api.getLastError(), path, name)
}

/**
 * Restore the semaphore count and close the handle (the object dies with its
 * last handle, including on process death).
 * @param api - the native function pointers captured when the handle was acquired.
 * @param handle - the open semaphore handle.
 */
function releaseLockHandleWin32(api: Kernel32, handle: number): void {
  const released = api.releaseSemaphore(handle, 1, null)
  const closed = api.closeHandle(handle)
  if (released === 0 || closed === 0) {
    throw win32Error('ReleaseSemaphore', api.getLastError(), `handle:${String(handle)}`, `handle:${String(handle)}`)
  }
}
