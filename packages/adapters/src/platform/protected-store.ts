/**
 * Protected Store creation, verification and installation key access.
 *
 * POSIX creation runs in a dedicated child process that fixes umask 077 before
 * creating anything: directories 0700 and files 0600, created exclusively with
 * O_CREAT|O_EXCL|O_NOFOLLOW, then fsynced with their parents. The parent never
 * changes its own umask. Verification rejects symlinks, hard links, foreign
 * owners, widened modes, ACL widening on Darwin and replaceable ancestors, and
 * fails closed on partial or mixed layouts without chmod or repair. Windows uses creation-time protected security descriptors.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/platform/protected-store
 */

import { createRequire } from 'node:module'
import { windowsKey, windowsLayout } from './windows.ts'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Platform, StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { darwinAclWidening } from './acl.ts'
import {
  describeError,
  errorCodeOf,
  PLATFORM_ERROR_CODES,
  PROTECTED_SIDECAR_SUFFIXES,
  PROTECTED_STORE_LAYOUT,
  resolveHostPlatform,
} from './shared.ts'

const CLOEXEC = process.platform === 'darwin' ? 0x1000000 : 0x80000
const STORE_DIRECTORY_PATTERN = new RegExp('^' + PROTECTED_STORE_LAYOUT.storeDirectoryPrefix + '[0-9a-f]{64}$', 'u')

/** Options for pure protected Store path derivation. */
export type ProtectedStorePathOptions = {
  /** Base directory for protected storage; an existing prefix is canonicalized read-only. */
  readonly root: string
  /** Store whose protected layout is derived. */
  readonly store: StoreId
}

const exclusiveLayouts = new WeakSet<ProtectedStorePaths>()

/** The creation privilege is local, single use and never recovered by path. */
export function takeExclusiveLayout(paths: ProtectedStorePaths): boolean {
  return exclusiveLayouts.delete(paths)
}

/** Options for {@link prepareProtectedStore}. */
export type ProtectedStoreOptions = ProtectedStorePathOptions & {
  /** Optional target platform; cross-platform requests fail capability-missing instead of simulating. */
  readonly platform?: Platform
  /** Only the winning installer may issue a first-DDL recovery proof. */
  readonly exclusiveRoot?: boolean
}

/** Absolute paths of one protected Store and its shared identity domain. */
export type ProtectedStorePaths = {
  /** Private Store directory holding registry.sqlite and store.lease. */
  readonly directory: string
  /** SQLite database for one Store. */
  readonly database: string
  /** Kernel lease file for one Store. */
  readonly lease: string
  /** Private directory holding the shared identity database and installation key. */
  readonly identityDirectory: string
  /** SQLite identity index database. */
  readonly identityDatabase: string
  /** 32-byte installation secret. */
  readonly installKey: string
}

interface StoreLayout {
  readonly root: string
  readonly stores: string
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function assertRootSpelling(root: string): string {
  if (typeof root !== 'string' || root.length === 0) throw new Error('protected Store root must be a non-empty path')
  if (root.includes('\0') || hasControlCharacters(root)) throw new Error('protected Store root must not contain NUL or control characters')
  if (!isAbsolute(root)) throw new Error('protected Store root must be an absolute path')
  return resolve(root)
}

/**
 * Resolve the existing prefix of a path with realpath without writing to disk.
 * Missing trailing components are appended to the canonical existing ancestor.
 */
function canonicalExistingPrefix(path: string): string {
  let current = path
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return missing.length === 0 ? real : join(real, ...missing.reverse())
    } catch (error) {
      const code = errorCodeOf(error)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) throw error
      missing.push(basename(current))
      current = parent
    }
  }
}

/**
 * Derive the protected Store paths from a root and StoreId without creating or writing anything.
 *
 * The existing prefix of root is realpath-resolved read-only so callers and
 * followers locate the same files as creation. The Store directory name is
 * store-<sha256hex(StoreId)>, so arbitrary StoreId spellings cannot escape root.
 * @param options - protected root and StoreId.
 * @returns the six protected paths.
 * @throws {Error} when root is relative, contains control characters or cannot be resolved.
 */
export function protectedStorePaths(options: ProtectedStorePathOptions): ProtectedStorePaths {
  const requested = assertRootSpelling(options.root)
  if (typeof options.store !== 'string' || options.store.length === 0) {
    throw new Error('protected StoreId must be a non-empty string')
  }
  const root = process.platform === 'win32' ? requested : canonicalExistingPrefix(requested)
  const digest = createHash('sha256').update(options.store, 'utf8').digest('hex')
  const directory = join(root, PROTECTED_STORE_LAYOUT.storesDirectory, PROTECTED_STORE_LAYOUT.storeDirectoryPrefix + digest)
  const identityDirectory = join(root, PROTECTED_STORE_LAYOUT.identityDirectory)
  return {
    directory,
    database: join(directory, PROTECTED_STORE_LAYOUT.registryDatabase),
    lease: join(directory, PROTECTED_STORE_LAYOUT.leaseFile),
    identityDirectory,
    identityDatabase: join(identityDirectory, PROTECTED_STORE_LAYOUT.identityDatabase),
    installKey: join(identityDirectory, PROTECTED_STORE_LAYOUT.installKey),
  }
}

function layoutOf(paths: ProtectedStorePaths): StoreLayout | undefined {
  const values = [paths.directory, paths.database, paths.lease, paths.identityDirectory, paths.identityDatabase, paths.installKey]
  for (const value of values) {
    if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0') || hasControlCharacters(value)) return undefined
  }
  const root = dirname(paths.identityDirectory)
  const stores = dirname(paths.directory)
  if (basename(paths.identityDirectory) !== PROTECTED_STORE_LAYOUT.identityDirectory) return undefined
  if (basename(stores) !== PROTECTED_STORE_LAYOUT.storesDirectory) return undefined
  if (dirname(stores) !== root) return undefined
  if (!STORE_DIRECTORY_PATTERN.test(basename(paths.directory))) return undefined
  if (dirname(paths.database) !== paths.directory || basename(paths.database) !== PROTECTED_STORE_LAYOUT.registryDatabase) return undefined
  if (dirname(paths.lease) !== paths.directory || basename(paths.lease) !== PROTECTED_STORE_LAYOUT.leaseFile) return undefined
  if (dirname(paths.identityDatabase) !== paths.identityDirectory || basename(paths.identityDatabase) !== PROTECTED_STORE_LAYOUT.identityDatabase) return undefined
  if (dirname(paths.installKey) !== paths.identityDirectory || basename(paths.installKey) !== PROTECTED_STORE_LAYOUT.installKey) return undefined
  return { root, stores }
}

type PrivateKind = 'dir' | 'file'

function unsafeCode(kind: PrivateKind): string {
  return kind === 'dir' ? PLATFORM_ERROR_CODES.storeDirUnsafe : PLATFORM_ERROR_CODES.storeFileUnsafe
}

function inspectPrivatePath(path: string, kind: PrivateKind, expectedUid: number, label: string, expectedSize?: number): Result<BigIntStats> {
  const code = unsafeCode(kind)
  let info: BigIntStats
  try {
    info = lstatSync(path, { bigint: true })
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return fail(PLATFORM_ERROR_CODES.storeMissing, label + ' is missing: ' + path)
    return fail(code, 'cannot inspect ' + label + ': ' + describeError(error))
  }
  if (info.isSymbolicLink()) return fail(code, label + ' is a symbolic link: ' + path)
  if (kind === 'dir') {
    if (!info.isDirectory()) return fail(code, label + ' is not a directory: ' + path)
  } else {
    if (!info.isFile()) return fail(code, label + ' is not a regular file: ' + path)
    // Regular protected files must be single-link; POSIX directory link counts are always at least two.
    if (info.nlink !== 1n) return fail(code, label + ' has ' + String(info.nlink) + ' hard links; expected 1: ' + path)
  }
  if (info.uid !== BigInt(expectedUid)) {
    return fail(code, label + ' is owned by uid ' + String(info.uid) + '; expected ' + String(expectedUid) + ': ' + path)
  }
  const mode = Number(info.mode) & 0o777
  const expectedMode = kind === 'dir' ? 0o700 : 0o600
  if (mode !== expectedMode) {
    return fail(code, label + ' has mode 0' + mode.toString(8) + '; expected 0' + expectedMode.toString(8) + ': ' + path)
  }
  if (expectedSize !== undefined && info.size !== BigInt(expectedSize)) {
    return fail(code, label + ' has size ' + String(info.size) + '; expected ' + String(expectedSize) + ': ' + path)
  }
  const widened = darwinAclWidening(path, expectedUid)
  if (widened !== undefined) return fail(code, widened)
  return ok(info)
}

function inspectAncestors(basePath: string, expectedUid: number, allowMissing: boolean): string | undefined {
  let current = dirname(basePath)
  for (;;) {
    let info: BigIntStats | undefined
    try {
      info = lstatSync(current, { bigint: true })
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT' && allowMissing) {
        info = undefined
      } else {
        return 'cannot inspect ancestor ' + current + ': ' + describeError(error)
      }
    }
    if (info !== undefined) {
      if (info.isSymbolicLink() || !info.isDirectory()) return 'ancestor is not a real directory: ' + current
      const owner = Number(info.uid)
      const mode = Number(info.mode)
      if (owner !== expectedUid && owner !== 0) return 'ancestor is owned by untrusted uid ' + String(owner) + ': ' + current
      if ((mode & 0o022) !== 0 && !(owner === 0 && (mode & 0o1000) !== 0)) {
        return 'ancestor is replaceable (group or other writable): ' + current
      }
      const widened = darwinAclWidening(current, owner)
      if (widened !== undefined) return widened
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function rootDirectoryFailure(info: BigIntStats, root: string, expectedUid: number): string | undefined {
  if (info.isSymbolicLink() || !info.isDirectory()) return 'protected root is not a real directory: ' + root
  const owner = Number(info.uid)
  const mode = Number(info.mode)
  if (owner === expectedUid) {
    const permissions = mode & 0o777
    if (permissions !== 0o700) return 'protected root has mode 0' + permissions.toString(8) + '; expected 0700: ' + root
  } else if (owner === 0) {
    if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) return 'protected root is replaceable (group or other writable): ' + root
  } else {
    return 'protected root is owned by untrusted uid ' + String(owner) + ': ' + root
  }
  const widened = darwinAclWidening(root, owner)
  if (widened !== undefined) return widened
  return undefined
}

function expectedEntryKinds(): { readonly store: Readonly<Record<string, 'main' | 'sidecar'>>; readonly identity: Readonly<Record<string, 'main' | 'sidecar'>> } {
  const store: Record<string, 'main' | 'sidecar'> = {
    [PROTECTED_STORE_LAYOUT.registryDatabase]: 'main',
    [PROTECTED_STORE_LAYOUT.leaseFile]: 'main',
  }
  for (const suffix of PROTECTED_SIDECAR_SUFFIXES) store[PROTECTED_STORE_LAYOUT.registryDatabase + suffix] = 'sidecar'
  const identity: Record<string, 'main' | 'sidecar'> = {
    [PROTECTED_STORE_LAYOUT.identityDatabase]: 'main',
    [PROTECTED_STORE_LAYOUT.installKey]: 'main',
  }
  for (const suffix of PROTECTED_SIDECAR_SUFFIXES) identity[PROTECTED_STORE_LAYOUT.identityDatabase + suffix] = 'sidecar'
  return { store, identity }
}

function inspectDirectoryEntries(directory: string, expected: Readonly<Record<string, 'main' | 'sidecar'>>, expectedUid: number, label: string): Result<true> {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (error) {
    return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot list ' + label + ': ' + describeError(error))
  }
  for (const name of names) {
    const kind = expected[name]
    if (kind === undefined) {
      return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'unexpected entry in ' + label + ': ' + name)
    }
    if (kind === 'sidecar') {
      const sidecar = inspectPrivatePath(join(directory, name), 'file', expectedUid, 'SQLite sidecar ' + name)
      if (!sidecar.ok) return sidecar
    }
  }
  return ok(true)
}

function inspectStoresDirectory(stores: string, expectedUid: number): Result<true> {
  let names: string[]
  try {
    names = readdirSync(stores)
  } catch (error) {
    return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot list the stores directory: ' + describeError(error))
  }
  for (const name of names) {
    if (!STORE_DIRECTORY_PATTERN.test(name)) {
      return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'unexpected entry in the stores directory: ' + name)
    }
    const store = inspectPrivatePath(join(stores, name), 'dir', expectedUid, 'store directory')
    if (!store.ok) return store
  }
  return ok(true)
}

function verifyLayout(paths: ProtectedStorePaths, expectedUid: number, allowMissing: boolean): Result<{ readonly layout: StoreLayout; readonly allPresent: boolean; readonly rootPresent: boolean }> {
  const layout = layoutOf(paths)
  if (layout === undefined) {
    return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'the supplied paths do not describe the protected Store layout')
  }
  const ancestorFailure = inspectAncestors(layout.root, expectedUid, allowMissing)
  if (ancestorFailure !== undefined) return fail(PLATFORM_ERROR_CODES.storePathUnsafe, ancestorFailure)

  let rootInfo: BigIntStats | undefined
  try {
    rootInfo = lstatSync(layout.root, { bigint: true })
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') {
      return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot inspect the protected root: ' + describeError(error))
    }
  }
  let allPresent = true
  if (rootInfo === undefined) {
    if (!allowMissing) return fail(PLATFORM_ERROR_CODES.storeMissing, 'protected root is missing: ' + layout.root)
    // Any descendant must also be absent when the root is absent.
    for (const [path, label] of [
      [layout.stores, 'stores directory'],
      [paths.directory, 'store directory'],
      [paths.identityDirectory, 'identity directory'],
    ] as const) {
      let info: BigIntStats | undefined
      try {
        info = lstatSync(path, { bigint: true })
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT') info = undefined
        else return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'cannot inspect ' + label + ': ' + describeError(error))
      }
      if (info !== undefined) return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'partial protected layout: ' + label + ' exists without the protected root')
    }
    return { ok: true, value: { layout, allPresent: false, rootPresent: false } }
  }
  const rootFailure = rootDirectoryFailure(rootInfo, layout.root, expectedUid)
  if (rootFailure !== undefined) return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, rootFailure)

  // Inspect the store directory if present; partial states fail closed.
  let directoryInfo: BigIntStats | undefined
  try {
    directoryInfo = lstatSync(paths.directory, { bigint: true })
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot inspect the store directory: ' + describeError(error))
  }
  if (directoryInfo === undefined) {
    if (!allowMissing) return fail(PLATFORM_ERROR_CODES.storeMissing, 'store directory is missing: ' + paths.directory)
    allPresent = false
    for (const path of [paths.database, paths.lease] as const) {
      let info: BigIntStats | undefined
      try {
        info = lstatSync(path, { bigint: true })
      } catch (error) {
        if (errorCodeOf(error) !== 'ENOENT') return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'cannot inspect protected file: ' + describeError(error))
      }
      if (info !== undefined) return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'partial protected layout: a Store file exists without its directory')
    }
  } else {
    const checked = inspectPrivatePath(paths.directory, 'dir', expectedUid, 'store directory')
    if (!checked.ok) return checked
    const entries = inspectDirectoryEntries(paths.directory, expectedEntryKinds().store, expectedUid, 'store directory')
    if (!entries.ok) return entries
    for (const [path, kind, label, size] of [
      [paths.database, 'file', 'registry database', undefined],
      [paths.lease, 'file', 'store lease', undefined],
    ] as const) {
      let info: BigIntStats | undefined
      try {
        info = lstatSync(path, { bigint: true })
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT') info = undefined
        else return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'cannot inspect ' + label + ': ' + describeError(error))
      }
      if (info === undefined) {
        if (!allowMissing) return fail(PLATFORM_ERROR_CODES.storeMissing, label + ' is missing: ' + path)
        return fail(
          PLATFORM_ERROR_CODES.storeMissing,
          'partial store directory: ' + label + ' is missing beside an existing protected path: ' + path,
        )
      }
      const checkedFile = inspectPrivatePath(path, kind, expectedUid, label, size)
      if (!checkedFile.ok) return checkedFile
    }
  }

  // Inspect the shared identity directory if present; partial states fail closed.
  let identityInfo: BigIntStats | undefined
  try {
    identityInfo = lstatSync(paths.identityDirectory, { bigint: true })
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot inspect the identity directory: ' + describeError(error))
  }
  if (identityInfo === undefined) {
    if (!allowMissing) return fail(PLATFORM_ERROR_CODES.storeMissing, 'identity directory is missing: ' + paths.identityDirectory)
    allPresent = false
    for (const [path, label] of [[paths.identityDatabase, 'identity database'], [paths.installKey, 'install key']] as const) {
      let info: BigIntStats | undefined
      try {
        info = lstatSync(path, { bigint: true })
      } catch (error) {
        if (errorCodeOf(error) !== 'ENOENT') return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'cannot inspect ' + label + ': ' + describeError(error))
      }
      if (info !== undefined) return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'partial protected layout: ' + label + ' exists without the identity directory')
    }
    if (directoryInfo !== undefined) {
      return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'partial protected root: the identity directory is missing while a store exists')
    }
  } else {
    const checked = inspectPrivatePath(paths.identityDirectory, 'dir', expectedUid, 'identity directory')
    if (!checked.ok) return checked
    const entries = inspectDirectoryEntries(paths.identityDirectory, expectedEntryKinds().identity, expectedUid, 'identity directory')
    if (!entries.ok) return entries
    for (const [path, label, size] of [
      [paths.identityDatabase, 'identity database', undefined],
      [paths.installKey, 'install key', PROTECTED_STORE_LAYOUT.installKeyBytes],
    ] as const) {
      let info: BigIntStats | undefined
      try {
        info = lstatSync(path, { bigint: true })
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT') info = undefined
        else return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'cannot inspect ' + label + ': ' + describeError(error))
      }
      if (info === undefined) {
        if (!allowMissing) return fail(PLATFORM_ERROR_CODES.storeMissing, label + ' is missing: ' + path)
        return fail(
          PLATFORM_ERROR_CODES.storeMissing,
          'partial identity directory: ' + label + ' is missing beside an existing protected path: ' + path,
        )
      }
      const checkedFile = inspectPrivatePath(path, 'file', expectedUid, label, size)
      if (!checkedFile.ok) return checkedFile
    }
    if (directoryInfo === undefined && !allowMissing) {
      return fail(PLATFORM_ERROR_CODES.storeMissing, 'store directory is missing: ' + paths.directory)
    }
    if (directoryInfo === undefined) allPresent = false
  }

  // The stores container may be absent when only the identity domain exists.
  let storesInfo: BigIntStats | undefined
  try {
    storesInfo = lstatSync(layout.stores, { bigint: true })
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') return fail(PLATFORM_ERROR_CODES.storeDirUnsafe, 'cannot inspect the stores directory: ' + describeError(error))
  }
  if (storesInfo === undefined) {
    if (directoryInfo !== undefined) {
      return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'partial protected layout: store directory exists without its container')
    }
    if (!allowMissing) return fail(PLATFORM_ERROR_CODES.storeMissing, 'stores directory is missing: ' + layout.stores)
    allPresent = false
  } else {
    const checked = inspectPrivatePath(layout.stores, 'dir', expectedUid, 'stores directory')
    if (!checked.ok) return checked
    const entries = inspectStoresDirectory(layout.stores, expectedUid)
    if (!entries.ok) return entries
  }

  return { ok: true, value: { layout, allPresent, rootPresent: true } }
}

/**
 * Verify that an existing protected Store layout is private and complete.
 *
 * Every protected directory must be uid-owned 0700 and every protected file
 * uid-owned 0600 with nlink 1, without symlinks or ACL widening; ancestors
 * must not be replaceable; SQLite sidecars and store containers must not
 * introduce unexpected entries. Nothing is changed or repaired.
 * @param paths - the six paths returned by prepareProtectedStore or protectedStorePaths.
 * @returns ok(true), or a structured denial naming the unsafe or missing path.
 */
export function verifyProtectedStore(paths: ProtectedStorePaths): Result<true> {
  if (process.platform === 'win32') return layoutOf(paths) ? windowsLayout(paths, false) : fail('store-path-unsafe', 'invalid layout')
  const expectedUid = process.getuid?.()
  if (expectedUid === undefined) {
    return fail(PLATFORM_ERROR_CODES.capabilityMissing, 'POSIX uid is unavailable in this process')
  }
  const verified = verifyLayout(paths, expectedUid, false)
  if (!verified.ok) return verified
  if (!verified.value.allPresent) {
    return fail(PLATFORM_ERROR_CODES.storeMissing, 'the protected Store is incomplete')
  }
  return ok(true)
}

const CREATE_SCRIPT = `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { userInfo } = require('node:os');
const payload = JSON.parse(process.argv[1]);
const root = payload.root;
const stores = payload.stores;
const paths = payload.paths;
const allowed = payload.allowed;
const uid = process.getuid();
const FLAGS = fs.constants;
const CLOEXEC = process.platform === 'darwin' ? 0x1000000 : 0x80000;
process.umask(0o077);
class Denied extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function codeOf(error) { return error && typeof error === 'object' ? error.code : undefined; }
function messageOf(error) { return error && error.message ? error.message : String(error); }
function deny(code, message) { throw new Denied(code, message); }
function aclReason(target, ownerUid) {
  if (process.platform !== 'darwin') return undefined;
  let out;
  try {
    out = execFileSync('/bin/ls', ['-lde', target], { encoding: 'utf8', env: { LC_ALL: 'C', LANG: 'C', PATH: '/usr/bin:/bin' }, timeout: 5000, maxBuffer: 65536 });
  } catch (error) { return 'cannot observe ACL of ' + target + ': ' + messageOf(error); }
  let uname;
  try { uname = userInfo().username; } catch (error) { uname = undefined; }
  const lines = out.split('\\n');
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] || '';
    if (line.trim() === '') continue;
    const match = /^\\s*\\d+:\\s+(\\S+)\\s+(allow|deny)\\s+/.exec(line);
    if (!match) return 'unrecognized ACL entry on ' + target + ': ' + line.trim();
    if (match[2] === 'deny') continue;
    if (match[1] === 'user:' + ownerUid || (uname !== undefined && match[1] === 'user:' + uname)) continue;
    return 'ACL widening on ' + target + ': ' + line.trim();
  }
  return undefined;
}
function lstatIf(target) {
  try { return fs.lstatSync(target, { bigint: true }); }
  catch (error) { if (codeOf(error) === 'ENOENT') return undefined; deny('store-path-unsafe', 'cannot inspect ' + target + ': ' + messageOf(error)); }
}
function checkAncestors(target) {
  let current = path.dirname(target);
  for (;;) {
    const info = lstatIf(current);
    if (info !== undefined) {
      if (info.isSymbolicLink() || !info.isDirectory()) deny('store-path-unsafe', 'ancestor is not a real directory: ' + current);
      const owner = Number(info.uid);
      const mode = Number(info.mode);
      if (owner !== uid && owner !== 0) deny('store-path-unsafe', 'ancestor is owned by untrusted uid ' + owner + ': ' + current);
      if ((mode & 0o022) !== 0 && !(owner === 0 && (mode & 0o1000) !== 0)) deny('store-path-unsafe', 'ancestor is replaceable: ' + current);
      const acl = aclReason(current, owner);
      if (acl !== undefined) deny('store-path-unsafe', acl);
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
function checkPrivateDir(target, label, allowMissing) {
  const info = lstatIf(target);
  if (info === undefined) {
    if (allowMissing === true) return undefined;
    deny('store-missing', label + ' is missing: ' + target);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) deny('store-dir-unsafe', label + ' is not a real directory: ' + target);
  if (Number(info.uid) !== uid) deny('store-dir-unsafe', label + ' is owned by uid ' + info.uid + ': ' + target);
  if ((Number(info.mode) & 0o777) !== 0o700) deny('store-dir-unsafe', label + ' has widened mode: ' + target);
  const acl = aclReason(target, uid);
  if (acl !== undefined) deny('store-dir-unsafe', acl);
  return info;
}
function checkPrivateFile(target, label, expectedSize, allowMissing) {
  const info = lstatIf(target);
  if (info === undefined) {
    if (allowMissing === true) return undefined;
    deny('store-missing', label + ' is missing: ' + target);
  }
  if (info.isSymbolicLink() || !info.isFile()) deny('store-file-unsafe', label + ' is not a regular file: ' + target);
  if (Number(info.nlink) !== 1) deny('store-file-unsafe', label + ' has multiple hard links: ' + target);
  if (Number(info.uid) !== uid) deny('store-file-unsafe', label + ' is owned by uid ' + info.uid + ': ' + target);
  if ((Number(info.mode) & 0o777) !== 0o600) deny('store-file-unsafe', label + ' has widened mode: ' + target);
  if (expectedSize !== undefined && Number(info.size) !== expectedSize) deny('store-file-unsafe', label + ' has size ' + info.size + '; expected ' + expectedSize + ': ' + target);
  const acl = aclReason(target, uid);
  if (acl !== undefined) deny('store-file-unsafe', acl);
  return info;
}
function checkEntries(dir, expected, label) {
  let names;
  try { names = fs.readdirSync(dir); } catch (error) { deny('store-dir-unsafe', 'cannot list ' + label + ': ' + messageOf(error)); }
  for (const name of names) {
    const kind = expected[name];
    if (kind === undefined) deny('store-dir-unsafe', 'unexpected entry in ' + label + ': ' + name);
    if (kind === 'sidecar') checkPrivateFile(path.join(dir, name), 'SQLite sidecar ' + name, undefined, false);
  }
}
function checkStoresEntries() {
  let names;
  try { names = fs.readdirSync(stores); } catch (error) { deny('store-dir-unsafe', 'cannot list stores directory: ' + messageOf(error)); }
  for (const name of names) {
    if (!/^store-[0-9a-f]{64}$/.test(name)) deny('store-dir-unsafe', 'unexpected entry in stores directory: ' + name);
    checkPrivateDir(path.join(stores, name), 'store directory', false);
  }
}
function checkRootRule(info) {
  if (info.isSymbolicLink() || !info.isDirectory()) deny('store-dir-unsafe', 'protected root is not a real directory: ' + root);
  const owner = Number(info.uid);
  const mode = Number(info.mode);
  if (owner === uid) {
    if ((mode & 0o777) !== 0o700) deny('store-dir-unsafe', 'protected root has widened mode: ' + root);
  } else if (owner === 0) {
    if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) deny('store-dir-unsafe', 'protected root is replaceable: ' + root);
  } else {
    deny('store-dir-unsafe', 'protected root is owned by untrusted uid ' + owner + ': ' + root);
  }
  const acl = aclReason(root, owner);
  if (acl !== undefined) deny('store-dir-unsafe', acl);
}
function preflight() {
  checkAncestors(root);
  const rootInfo = lstatIf(root);
  const storesInfo = lstatIf(stores);
  const directoryInfo = lstatIf(paths.directory);
  const identityInfo = lstatIf(paths.identityDirectory);
  if (rootInfo === undefined) {
    if (storesInfo !== undefined || directoryInfo !== undefined || identityInfo !== undefined) deny('store-path-unsafe', 'partial protected layout: descendants exist without the protected root');
    return;
  }
  checkRootRule(rootInfo);
  if (storesInfo !== undefined) checkPrivateDir(stores, 'stores directory', false);
  if (directoryInfo !== undefined) {
    checkPrivateDir(paths.directory, 'store directory', false);
    checkEntries(paths.directory, allowed.store, 'store directory');
    checkPrivateFile(paths.database, 'registry database', undefined, false);
    checkPrivateFile(paths.lease, 'store lease', undefined, false);
  } else if (lstatIf(paths.database) !== undefined || lstatIf(paths.lease) !== undefined) {
    deny('store-path-unsafe', 'partial protected layout: a Store file exists without its directory');
  }
  if (identityInfo !== undefined) {
    checkPrivateDir(paths.identityDirectory, 'identity directory', false);
    checkEntries(paths.identityDirectory, allowed.identity, 'identity directory');
    checkPrivateFile(paths.identityDatabase, 'identity database', undefined, false);
    checkPrivateFile(paths.installKey, 'install key', 32, false);
  } else {
    if (lstatIf(paths.identityDatabase) !== undefined || lstatIf(paths.installKey) !== undefined) deny('store-path-unsafe', 'partial protected layout: identity files exist without their directory');
    if (directoryInfo !== undefined || storesInfo !== undefined) deny('store-dir-unsafe', 'partial protected root: the identity directory is missing while a store exists');
  }
  if (storesInfo !== undefined) checkStoresEntries();
}
const koffi = require(payload.native);
const libc = koffi.load(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6');
const openAt = libc.func('int openat(int, const char *, int, ...)');
const mkdirAt = libc.func('int mkdirat(int, const char *, unsigned int)');
const getAttr = process.platform === 'linux' ? libc.func('long fgetxattr(int, const char *, void *, size_t)') : null;
const directoryFlags = FLAGS.O_RDONLY | FLAGS.O_DIRECTORY | FLAGS.O_NOFOLLOW | CLOEXEC;
const anchors = new Map();
function assertSame(fd, target) {
  const held = fs.fstatSync(fd, { bigint: true });
  const named = lstatIf(target);
  if (!named || held.dev !== named.dev || held.ino !== named.ino) deny('store-path-unsafe', 'directory entry changed: ' + target);
  if (getAttr && held.isDirectory()) {
    if (getAttr(fd, 'system.posix_acl_default', null, 0) >= 0 || koffi.errno() !== 61) {
      deny('store-dir-unsafe', 'default ACL present or unverified: ' + target);
    }
  }
}
function anchor(target) {
  let fd = anchors.get(target);
  if (fd === undefined) {
    fd = target === '/' ? fs.openSync('/', directoryFlags) : openAt(anchor(path.dirname(target)), path.basename(target), directoryFlags);
    if (fd < 0) deny('store-path-unsafe', 'cannot pin directory: ' + target);
    anchors.set(target, fd);
  }
  assertSame(fd, target);
  return fd;
}
function createDir(target) {
  const parent = anchor(path.dirname(target));
  if (mkdirAt(parent, path.basename(target), 0o700) !== 0 && (koffi.errno() !== 17 || (payload.exclusiveRoot && target === root))) deny('store-create-failed', 'mkdirat failed: ' + target);
  anchor(target);
  fs.fsyncSync(parent);
}
function ensureDir(target, label) {
  if (lstatIf(target) === undefined) {
    createDir(target);
  }
  anchor(target);
  checkPrivateDir(target, label, false);
}
function ensureRootChain() {
  checkAncestors(root);
  if (payload.exclusiveRoot && lstatIf(root) !== undefined) deny('store-create-failed', 'installation root exists');
  if (payload.exclusiveRoot || lstatIf(root) === undefined) {
    const missing = [];
    let current = root;
    while (lstatIf(current) === undefined) {
      missing.push(current);
      const parent = path.dirname(current);
      if (parent === current) deny('store-dir-unsafe', 'cannot resolve an ancestor for the protected root');
      current = parent;
    }
    if (payload.exclusiveRoot && !missing.includes(root)) deny('store-create-failed', 'installation root changed');
    for (const dir of missing.reverse()) {
      createDir(dir);
      checkPrivateDir(dir, 'protected root directory', false);
    }
  }
  const info = lstatIf(root);
  if (info === undefined) deny('store-create-failed', 'protected root was not created');
  anchor(root);
  checkRootRule(info);
}
function ensureFile(target, label, isKey) {
  if (lstatIf(target) === undefined) {
    const fd = openAt(anchor(path.dirname(target)), path.basename(target),
      FLAGS.O_WRONLY | FLAGS.O_CREAT | FLAGS.O_EXCL | FLAGS.O_NOFOLLOW | CLOEXEC, 'int', 0o600);
    if (fd < 0 && koffi.errno() !== 17) deny('store-create-failed', 'exclusive openat failed: ' + label);
    if (fd >= 0) {
      try {
        assertSame(fd, target);
        checkPrivateFile(target, label, undefined, false);
        if (isKey && fs.writeSync(fd, randomBytes(32), 0, 32, 0) !== 32) deny('store-create-failed', 'short install key write');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  checkPrivateFile(target, label, isKey ? 32 : undefined, false);
}
function fsyncDir(target) {
  fs.fsyncSync(anchor(target));
}
try {
  if (payload.single) {
    ensureRootChain();
    checkPrivateDir(root, 'private directory', false);
    if (payload.file) {
      if (payload.create) ensureFile(payload.file, 'private file', false);
      for (const suffix of payload.suffixes) {
        const target = payload.file + suffix;
        if (!checkPrivateFile(target, 'private file', undefined, suffix !== '')) continue;
        const fd = openAt(anchor(root), path.basename(target), FLAGS.O_RDONLY | FLAGS.O_NOFOLLOW | CLOEXEC);
        if (fd < 0) deny('store-file-unsafe', 'cannot pin private file');
        try { assertSame(fd, target); } finally { fs.closeSync(fd); }
      }
    }
    if (payload.probe) {
      const target = path.join(root, '.sqlite-probe-' + randomBytes(16).toString('hex'));
      const fd = openAt(anchor(root), path.basename(target),
        FLAGS.O_WRONLY | FLAGS.O_CREAT | FLAGS.O_EXCL | FLAGS.O_NOFOLLOW | CLOEXEC, 'int', 0o600);
      if (fd < 0) deny('store-create-failed', 'cannot create SQLite probe');
      fs.closeSync(fd);
      let probe;
      try {
        checkPrivateFile(target, 'probe', undefined, false);
        probe = new (require('node:sqlite').DatabaseSync)(target);
        probe.exec('PRAGMA temp_store=MEMORY; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; CREATE TABLE probe(x)');
        checkPrivateFile(target + '-journal', 'rollback journal', undefined, false);
        probe.exec('COMMIT; PRAGMA journal_mode=WAL; INSERT INTO probe VALUES (1)');
        for (const suffix of ['-wal', '-shm']) checkPrivateFile(target + suffix, suffix, undefined, false);
      } finally {
        if (probe) probe.close();
        fs.unlinkSync(target);
      }
    }
    fsyncDir(root);
  } else {
  preflight();
  ensureRootChain();
  ensureDir(stores, 'stores directory');
  ensureDir(paths.directory, 'store directory');
  ensureDir(paths.identityDirectory, 'identity directory');
  ensureFile(paths.database, 'registry database', false);
  ensureFile(paths.lease, 'store lease', false);
  ensureFile(paths.identityDatabase, 'identity database', false);
  ensureFile(paths.installKey, 'install key', true);
  checkEntries(paths.directory, allowed.store, 'store directory');
  checkEntries(paths.identityDirectory, allowed.identity, 'identity directory');
  checkStoresEntries();
  fsyncDir(paths.directory);
  fsyncDir(paths.identityDirectory);
  fsyncDir(stores);
  fsyncDir(root);
  if (payload.fsyncRootParent === true) {
    const parent = path.dirname(root);
    if (parent !== root) fsyncDir(parent);
  }
  }
  process.stdout.write(JSON.stringify({ ok: true }));
} catch (error) {
  const code = error instanceof Denied ? error.code : 'store-create-failed';
  process.stdout.write(JSON.stringify({ ok: false, code: code, message: messageOf(error) }));
  process.exitCode = 1;
}
`;

/** Run descriptor checks in a separate process so closing a verification
 * descriptor cannot release SQLite's process-associated POSIX locks.
 * @param root Private parent directory.
 * @param file Optional absolute child path.
 * @param create Allow exclusive creation.
 * @param suffixes Related files to inspect if present.
 * @returns A denial when any component cannot be proved private.
 */
export function preparePrivateEntry(root: string, file?: string, create = true, suffixes: readonly string[] = []): Result<true> {
  if (!isAbsolute(root) || root !== resolve(root) || (file && (dirname(file) !== root || resolve(file) !== file))) {
    return fail('store-path-unsafe', 'private entry requires an absolute direct child')
  }
  try {
    const native = createRequire(import.meta.url).resolve(process.env.DSH_KOFFI_PATH?.trim() || 'koffi')
    const payload = JSON.stringify({ native, root, single: true, file, create, probe: suffixes.length > 0, suffixes: ['', ...suffixes] })
    const child = spawnSync(process.execPath, ['-e', CREATE_SCRIPT, payload], { env: {}, encoding: 'utf8', timeout: 30_000 })
    const result = JSON.parse(child.stdout) as ChildFailure
    if (child.status === 0 && result.ok === true) return ok(true)
    return fail(typeof result.code === 'string' ? result.code : 'store-create-failed',
      typeof result.message === 'string' ? result.message : 'private entry check failed')
  } catch (error) {
    return fail('store-create-failed', describeError(error))
  }
}

interface ChildFailure {
  readonly ok?: unknown
  readonly code?: unknown
  readonly message?: unknown
}

function spawnCreationHelper(root: string, layout: StoreLayout, paths: ProtectedStorePaths, fsyncRootParent: boolean, exclusiveRoot = false): Promise<Result<true>> {
  const expected = expectedEntryKinds()
  let native: string
  try {
    native = createRequire(import.meta.url).resolve(process.env.DSH_KOFFI_PATH?.trim() || 'koffi')
  } catch {
    return Promise.resolve(fail(PLATFORM_ERROR_CODES.capabilityMissing, 'native directory operations unavailable'))
  }
  const payload = JSON.stringify({
    native,
    root,
    stores: layout.stores,
    paths: {
      directory: paths.directory,
      database: paths.database,
      lease: paths.lease,
      identityDirectory: paths.identityDirectory,
      identityDatabase: paths.identityDatabase,
      installKey: paths.installKey,
    },
    allowed: expected,
    fsyncRootParent, exclusiveRoot,
  })
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (result: Result<true>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    const child = spawn(process.execPath, ['-e', CREATE_SCRIPT, payload], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {},
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(fail(PLATFORM_ERROR_CODES.storeCreateFailed, 'the protected Store creation helper did not finish in time'))
    }, 30_000)
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes <= 64 * 1024) stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes <= 64 * 1024) stderr.push(chunk)
    })
    child.once('error', (error) => {
      finish(fail(PLATFORM_ERROR_CODES.storeCreateFailed, 'cannot start the protected Store creation helper: ' + describeError(error)))
    })
    child.once('close', (code, signal) => {
      const out = Buffer.concat(stdout).toString('utf8').trim()
      const err = Buffer.concat(stderr).toString('utf8').trim()
      let parsed: ChildFailure | undefined
      if (out !== '') {
        try {
          const value: unknown = JSON.parse(out)
          if (typeof value === 'object' && value !== null) parsed = value as ChildFailure
        } catch {
          /* non-JSON helper output is reported as an unexpected helper failure */
          parsed = undefined
        }
      }
      if (code === 0 && parsed !== undefined && parsed.ok === true) {
        finish(ok(true))
        return
      }
      if (parsed !== undefined && typeof parsed.code === 'string' && typeof parsed.message === 'string') {
        const known: readonly string[] = Object.values(PLATFORM_ERROR_CODES)
        if (known.includes(parsed.code)) {
          finish(fail(parsed.code, 'protected Store creation refused: ' + parsed.message))
          return
        }
        finish(fail(PLATFORM_ERROR_CODES.storeCreateFailed, 'protected Store creation refused: ' + parsed.message))
        return
      }
      const detail = (err !== '' ? err : out).replace(/\s+/g, ' ').slice(0, 400)
      finish(fail(
        PLATFORM_ERROR_CODES.storeCreateFailed,
        'protected Store creation helper failed (code=' + String(code) + ', signal=' + String(signal) + ')' + (detail === '' ? '' : ': ' + detail),
      ))
    })
  })
}

/**
 * Create or verify the protected Store layout.
 *
 * POSIX creation runs in a dedicated child process with umask 077, creates
 * missing directories 0700 and files 0600 exclusively without following
 * symlinks, writes 32 random bytes to a new install.key, and fsyncs created
 * files and parents. Existing private paths are preserved; any existing
 * dangerous path, partial layout or mixed entry rejects before the helper
 * writes, without chmod or repair. The parent then verifies the full layout.
 * @param options - protected root, StoreId and optional target platform.
 * @returns the six protected paths, or a structured denial.
 */
export async function prepareProtectedStore(options: ProtectedStoreOptions): Promise<Result<ProtectedStorePaths>> {
  const platform = resolveHostPlatform(options.platform)
  if (!platform.ok) return platform
  if (platform.value === 'win32') {
    try {
      const paths = protectedStorePaths(options)
      const verified = windowsLayout(paths, true, options.exclusiveRoot)
      if (verified.ok && options.exclusiveRoot) exclusiveLayouts.add(paths)
      return verified.ok ? ok(paths) : verified
    } catch (error) { return fail('store-path-unsafe', describeError(error)) }
  }
  const expectedUid = process.getuid?.()
  if (expectedUid === undefined) {
    return fail(PLATFORM_ERROR_CODES.capabilityMissing, 'POSIX uid is unavailable in this process')
  }
  let paths: ProtectedStorePaths
  try {
    paths = protectedStorePaths(options)
  } catch (error) {
    return fail(PLATFORM_ERROR_CODES.storePathUnsafe, describeError(error))
  }
  const preflight = verifyLayout(paths, expectedUid, true)
  if (!preflight.ok) return preflight
  if (options.exclusiveRoot && preflight.value.rootPresent) return fail('store-create-failed', 'installation root exists')
  if (!preflight.value.rootPresent) {
    const layout = preflight.value.layout
    const created = await spawnCreationHelper(layout.root, layout, paths, true, options.exclusiveRoot)
    if (!created.ok) return created
  } else if (!preflight.value.allPresent) {
    const layout = preflight.value.layout
    const created = await spawnCreationHelper(layout.root, layout, paths, false)
    if (!created.ok) return created
  }
  const verified = verifyProtectedStore(paths)
  if (!verified.ok) return verified
  if (options.exclusiveRoot) exclusiveLayouts.add(paths)
  return ok(paths)
}

/**
 * Read the 32-byte installation key after verifying it is a private file.
 *
 * The file must be a uid-owned 0600 single-link regular file of exactly 32
 * bytes inside a uid-owned 0700 directory with trusted ancestors, without
 * symlinks or ACL widening. It is opened O_NOFOLLOW and re-verified on the
 * open descriptor before the bytes are returned.
 * @param path - absolute install.key path.
 * @returns a 32-byte buffer, or a structured denial.
 */
export function readInstallKey(path: string): Result<Buffer> {
  if (process.platform === 'win32') return windowsKey(path)
  const expectedUid = process.getuid?.()
  if (expectedUid === undefined) {
    return fail(PLATFORM_ERROR_CODES.capabilityMissing, 'POSIX uid is unavailable in this process')
  }
  if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path) || path.includes('\0') || hasControlCharacters(path)) {
    return fail(PLATFORM_ERROR_CODES.storePathUnsafe, 'the install key path must be an absolute path without control characters')
  }
  const parent = dirname(path)
  const ancestors = inspectAncestors(parent, expectedUid, false)
  if (ancestors !== undefined) return fail(PLATFORM_ERROR_CODES.storePathUnsafe, ancestors)
  const directory = inspectPrivatePath(parent, 'dir', expectedUid, 'install key directory')
  if (!directory.ok) return directory
  const file = inspectPrivatePath(path, 'file', expectedUid, 'install key', PROTECTED_STORE_LAYOUT.installKeyBytes)
  if (!file.ok) return file
  const expectedInode = file.value
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | CLOEXEC)
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.dev !== expectedInode.dev || opened.ino !== expectedInode.ino || opened.uid !== BigInt(expectedUid) || opened.nlink !== 1n || (Number(opened.mode) & 0o777) !== 0o600 || opened.size !== BigInt(PROTECTED_STORE_LAYOUT.installKeyBytes)) {
      return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the install key changed while opening: ' + path)
    }
    const buffer = Buffer.alloc(PROTECTED_STORE_LAYOUT.installKeyBytes)
    const read = readSync(fd, buffer, 0, buffer.length, 0)
    if (read !== buffer.length) {
      return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'the install key was read incompletely: ' + path)
    }
    return ok(buffer)
  } catch (error) {
    return fail(PLATFORM_ERROR_CODES.storeFileUnsafe, 'cannot read the install key: ' + describeError(error))
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
