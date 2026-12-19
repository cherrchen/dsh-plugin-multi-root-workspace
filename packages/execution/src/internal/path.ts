/**
 * Canonical path and filesystem identity helpers shared by the Enhanced file
 * provider, the Native delegate and the process fence.
 *
 * Resolution mirrors the upstream local backend: an existing path is resolved
 * with `realpathSync.native`; a missing path keeps the nearest existing
 * ancestor's realpath plus the unresolved suffix. Containment is evaluated on
 * that fresh canonical spelling, never on the caller's display spelling.
 */

import { lstatSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, posix, win32 } from 'node:path'
import { isWindowsNetworkOrDevicePath, isPathUnder, pathRelation } from '@dsh-plugin-multi-root-workspace/domain'
import type { Platform } from '@dsh-plugin-multi-root-workspace/domain'
import { FsExecutionError, classifyFsError, errorMessage } from './errors.ts'

/** Whether path mis a Windows network/device spelling (any host). */
export { isWindowsNetworkOrDevicePath }

/** Canonical spelling without requiring the path to exist. */
export function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

function platformOf(platform: Platform | string | undefined): Platform {
  if (platform === 'win32' || platform === 'darwin' || platform === 'linux') return platform
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

/** Platform-aware path containment over canonical spellings. */
export function isUnder(candidate: string, root: string, platform: Platform = platformOf(undefined)): boolean {
  return isPathUnder(candidate, root, platform)
}

export function overlaps(left: string, right: string, platform: Platform = platformOf(undefined)): boolean {
  return pathRelation(left, right, platform) !== 'disjoint'
}

/** Resolve a display path to its fresh canonical target, including missing tails. */
export async function freshTargetPath(displayPath: string): Promise<string> {
  if (typeof displayPath !== 'string' || displayPath.trim() === '') {
    throw new FsExecutionError('FS_NOT_FOUND', 'file_path must be a non-empty string')
  }
  if (displayPath.includes('\0')) {
    throw new FsExecutionError('FS_NOT_FOUND', 'file_path must not contain NUL')
  }
  try {
    return await realpath(displayPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOTDIR') {
      throw new FsExecutionError('FS_NOT_FOUND', `cannot resolve "${displayPath}": a parent path segment is not a directory`)
    }
    if (code !== 'ENOENT') throw classifyFsError('resolve', displayPath, error)
  }
  const missing = [basename(displayPath)]
  for (let ancestor = dirname(displayPath); ; ancestor = dirname(ancestor)) {
    try {
      const real = await realpath(ancestor)
      if (missing.includes('..')) {
        throw new FsExecutionError('FS_NOT_FOUND', `cannot resolve "${displayPath}": parent traversal crosses a missing directory`)
      }
      return join(real, ...missing)
    } catch (error) {
      const failure = error as NodeJS.ErrnoException
      if (failure.code === 'ENOENT') {
        const parent = dirname(ancestor)
        if (parent === ancestor) return displayPath
        missing.unshift(basename(ancestor))
        continue
      }
      throw classifyFsError('resolve', displayPath, error)
    }
  }
}

/**
 * Verify an existing directory root still resolves to its recorded canonical
 * spelling. Replacing the directory or a symlink ancestor is a redirect, never
 * a new authorization.
 */
export function assertStableRoot(root: string, platform: Platform = platformOf(undefined)): void {
  let resolved: string
  let directory = false
  try {
    resolved = realpathSync.native(root)
    directory = statSync(resolved).isDirectory()
  } catch (error) {
    throw new FsExecutionError('FS_NOT_FOUND', `root "${root}" is no longer available: ${errorMessage(error)}`, { root })
  }
  const comparable = (value: string): string => platform === 'win32' ? value.toLowerCase() : value
  if (!directory || comparable(resolved) !== comparable(root)) {
    throw new FsExecutionError('FS_SANDBOX_DENIED', `root "${root}" was removed or redirected`, { root, resolved, reason: 'redirected' })
  }
}

/**
 * Walk existing components between a stable root and a target's parent. A
 * symlink, reparse point or non-directory along the way is refused before the
 * mutation creates or replaces anything beneath it.
 */
export function assertTrustedParentChain(root: string, targetPath: string, platform: Platform = platformOf(undefined)): void {
  assertStableRoot(root, platform)
  const targetComparable = platform === 'win32' ? targetPath.toLowerCase() : targetPath
  const rootComparable = platform === 'win32' ? root.toLowerCase() : root
  if (!targetComparable.startsWith(rootComparable)) return
  const separator = platform === 'win32' ? '\\' : '/'
  const base = rootComparable.endsWith(separator) ? rootComparable : rootComparable + separator
  if (!targetComparable.startsWith(base)) return
  const suffix = targetPath.slice(base.length)
  const parts = suffix.split(platform === 'win32' ? /[\\/]+/u : /\/+/u).filter(Boolean)
  let current = root
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = join(current, parts[index]!)
    let info: BigIntStats
    try {
      info = lstatSync(current, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw classifyFsError('resolve', current, error)
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new FsExecutionError('FS_SANDBOX_DENIED', `refusing a non-directory or symlink component under the target: ${current}`, {
        path: current,
        reason: 'unsafe-parent',
      })
    }
    const resolved = realpathSync.native(current)
    const comparableResolved = platform === 'win32' ? resolved.toLowerCase() : resolved
    const comparableCurrent = platform === 'win32' ? current.toLowerCase() : current
    if (comparableResolved !== comparableCurrent) {
      throw new FsExecutionError('FS_SANDBOX_DENIED', `parent component resolves elsewhere: ${current}`, {
        path: current,
        resolved,
        reason: 'redirected',
      })
    }
  }
}

export async function lstatOrNull(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

export async function statOrNull(path: string): Promise<BigIntStats | null> {
  try {
    return await stat(path, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

/** Upstream-compatible file version token: device, inode, size and timestamps. */
export function versionOf(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

export function describeLstat(info: BigIntStats): {
  version: string
  type: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  mode: number
} {
  const type = info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other'
  return { version: versionOf(info), type, size: Number(info.size), mode: Number(info.mode & 0o777n) }
}

/** Random private staging names, bounded to one directory. */
export function stagingName(base: string): string {
  const suffix = Math.random().toString(36).slice(2, 10)
  return `.${base}.${Date.now().toString(36)}${suffix}.mrw-stage`
}

export function tempFileName(base: string): string {
  return `${base}.tmp`
}

/** Comparable Windows spelling for host-independent profile tests. */
export function profileContains(candidate: string, root: string): boolean {
  if (root.startsWith('/')) {
    return candidate === root || candidate.startsWith(root.endsWith('/') ? root : root + '/')
  }
  const normalize = (path: string): string => path.replaceAll('/', '\\').replace(/\\+$/u, '').toLowerCase()
  const target = normalize(candidate)
  const base = normalize(root)
  return target === base || target.startsWith(`${base}\\`)
}

export function profileOverlaps(left: string, right: string): boolean {
  return profileContains(left, right) || profileContains(right, left)
}

export { posix, win32 }
