// @ts-nocheck
/**
 * Creation-time-protected store files (FR-01).
 *
 * The Round 4 SP-29 PL-06 lane measured that the previous Core let SQLite
 * create authority.db / identity-index.db at 0644 and chmod-ed them only after
 * provisioning, with WAL/SHM sidecars left at 0644 (umask 022). This module is
 * the fix: every database file is pre-created with open(2) O_EXCL 0600 BEFORE
 * SQLite opens it, all SQLite-side file creation runs under a scoped umask
 * (restored in finally), and every store file is re-verified. A pre-existing
 * group/other accessible file FAILS CLOSED (no silent chmod) so an unsafe store
 * cannot be silently adopted.
 *
 * Scope note: the scoped umask is process-global, so it is only used around
 * synchronous creation sequences (open + first pragmas/write). It is never
 * held across await points.
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { CoreError } from './errors.ts';
import { lstatSafe } from './util.ts';

export const STORE_FILE_MODE = 0o600;
export const STORE_DIR_MODE = 0o700;

export function withSecureUmask(fn) {
  const previous = process.umask(0o077);
  try { return fn(); } finally { process.umask(previous); }
}

export function assertSecureDir(dir) {
  const info = lstatSafe(dir);
  if (info === null) throw new CoreError('store-dir-unsafe', 'a required store directory is missing', { dir });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new CoreError('store-dir-unsafe', 'a store directory is not a regular directory', { dir });
  }
  const mode = Number(info.mode) & 0o777;
  if (mode !== STORE_DIR_MODE) {
    throw new CoreError('store-dir-unsafe', 'a store directory is not 0700: ' + dir + ' mode=' + mode.toString(8), { dir, mode });
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (Number(info.uid) !== uid) {
    throw new CoreError('store-dir-unsafe', 'a store directory is owned by another user', { dir });
  }
  return dir;
}

export function ensureSecureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: STORE_DIR_MODE });
  const info = lstatSync(dir, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new CoreError('store-dir-unsafe', 'a store directory is not a regular directory', { dir });
  }
  const mode = Number(info.mode) & 0o777;
  if (mode !== STORE_DIR_MODE) {
    throw new CoreError('store-dir-unsafe', 'a store directory is not 0700: ' + dir + ' mode=' + mode.toString(8), { dir, mode });
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (Number(info.uid) !== uid) {
    throw new CoreError('store-dir-unsafe', 'a store directory is owned by another user', { dir });
  }
  return dir;
}

/**
 * Verify one store file: regular (not a symlink), owned by this uid, and no
 * group/other bits. A missing file is allowed only when allowMissing is set.
 */
export function assertSecureFile(path, { allowMissing = false, exactMode = null } = {}) {
  const info = lstatSafe(path);
  if (info === null) {
    if (allowMissing) return null;
    throw new CoreError('store-file-unsafe', 'a required store file is missing', { path });
  }
  if (info.isSymbolicLink() || !(info.isFile())) {
    throw new CoreError('store-file-unsafe', 'a store file is not a regular file', { path });
  }
  const mode = Number(info.mode) & 0o777;
  const expected = exactMode === null ? STORE_FILE_MODE : exactMode;
  if (mode !== expected || (mode & 0o077) !== 0) {
    throw new CoreError('store-file-unsafe',
      'a store file has an unsafe mode (expected ' + expected.toString(8) + ', found ' + mode.toString(8) + ')',
      { path, mode });
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (Number(info.uid) !== uid) {
    throw new CoreError('store-file-unsafe', 'a store file is owned by another user', { path });
  }
  return info;
}

/**
 * Create a 0600 file with O_EXCL before SQLite ever opens it. An existing file
 * is verified, never chmod-ed implicitly: an unsafe legacy file fails closed.
 */
export function createProtectedFile(path, { mode = STORE_FILE_MODE } = {}) {
  // The file itself is always created/verified 0600. The parent directory is
  // created 0700 when missing; an existing parent is not silently re-chmod-ed
  // here because store-directory policy is enforced by the store owner
  // (ensureSecureDir / assertSecureDir) at its own boundary.
  const parent = dirname(path);
  if (!lstatSafe(parent)) ensureSecureDir(parent);
  if (!existsSync(path)) {
    withSecureUmask(() => {
      const fd = openSync(path, 'wx', mode);
      closeSync(fd);
    });
    assertSecureFile(path, { exactMode: mode });
    return { created: true, path };
  }
  assertSecureFile(path, { exactMode: mode });
  return { created: false, path };
}

/** Verify the database file plus WAL/SHM/journal sidecars when present. */
export function verifyStoreFiles(paths, { allowMissingSidecars = true } = {}) {
  const findings = {};
  const db = assertSecureFile(paths.db, { exactMode: STORE_FILE_MODE });
  findings.db = (Number(db.mode) & 0o777).toString(8).padStart(3, '0');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const info = lstatSafe(paths.db + suffix);
    if (info === null) {
      if (!allowMissingSidecars) {
        throw new CoreError('store-file-unsafe', 'a required SQLite sidecar is missing', { path: paths.db + suffix });
      }
      continue;
    }
    assertSecureFile(paths.db + suffix, { exactMode: STORE_FILE_MODE });
    findings[suffix.slice(1)] = (Number(info.mode) & 0o777).toString(8).padStart(3, '0');
  }
  return findings;
}

/** Mode of a path as an octal string, or null when absent (evidence helper). */
export function storeMode(path) {
  try { return (statSync(path).mode & 0o777).toString(8).padStart(3, '0'); } catch { return null; }
}
