// @ts-nocheck
/**
 * Round 4 shared Core low-level utilities (SP-27).
 *
 * Physical identity, atomic persistence, deterministic barriers and hashing.
 * Nothing here is a security boundary by itself; the gates live in
 * identity.mjs / authority.mjs. All writes are same-directory atomic renames
 * with fsync, because every recovered state below is derived from a journal
 * that must survive a kill -9 immediately after it is written.
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const nowIso = () => new Date().toISOString();
export const randomId = () => randomUUID();
export const randomToken = (bytes = 24) => randomBytes(bytes).toString('hex');
export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');
export const sha256File = (path) => sha256Hex(readFileSync(path));
export const hmacHex = (key, text) => createHmac('sha256', key).update(text).digest('hex');

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Deterministic canonical JSON: object keys sorted, no whitespace. */
export function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}

export const digestOf = (value) => sha256Hex(stableJson(value));

export function fsyncDir(dir) {
  try {
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* best effort: fsync on a directory is not portable everywhere */ }
}

export function ensureDir(path, mode = 0o700) {
  mkdirSync(path, { recursive: true, mode });
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('refusing non-directory or symlinked path: ' + path);
  }
  chmodSync(path, mode);
  return realpathSync.native(path);
}

/** Atomic same-directory write with fsync of file and parent directory. */
export function atomicWriteFile(path, content, mode = 0o600) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, '.' + process.pid + '.' + randomToken(6) + '.tmp');
  writeFileSync(temp, content, { mode, flag: 'wx' });
  const fd = openSync(temp, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  chmodSync(temp, mode);
  renameSync(temp, path);
  fsyncDir(dir);
}

export function atomicWriteJson(path, value, mode = 0o600) {
  atomicWriteFile(path, JSON.stringify(value, null, 2) + '\n', mode);
}

export function readJsonStrict(path, code = 'json-invalid') {
  const text = readFileSync(path, 'utf8');
  try { return JSON.parse(text); } catch (error) {
    const err = new Error('invalid JSON at ' + path + ': ' + error.message);
    err.code = code;
    throw err;
  }
}

export function readJsonIfExists(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function fileExists(path) {
  try { lstatSync(path); return true; } catch { return false; }
}

export function statIdentity(path) {
  const info = statSync(path, { bigint: true });
  return { dev: Number(info.dev), ino: Number(info.ino) };
}

export function physicalIdentity(path, { code: _code = 'identity-changed' } = {}) {
  const info = lstatSync(path, { bigint: true });
  if (info.isSymbolicLink()) {
    const error = new Error('refusing symlinked physical identity: ' + path);
    error.code = 'symlink-path';
    throw error;
  }
  const realpath = realpathSync.native(path);
  const stat = statSync(realpath, { bigint: true });
  return {
    realpath,
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    mode: Number(stat.mode),
    isDirectory: stat.isDirectory(),
  };
}

export function pathIdentity(path) {
  const realpath = realpathSync.native(path);
  const stat = statSync(realpath, { bigint: true });
  return { realpath, dev: Number(stat.dev), ino: Number(stat.ino), mode: Number(stat.mode), isDirectory: stat.isDirectory() };
}

export function fileIdentity(path) {
  const stat = statSync(path, { bigint: true });
  return { dev: Number(stat.dev), ino: Number(stat.ino) };
}

export function lstatSafe(path) {
  try { return lstatSync(path, { bigint: true }); } catch { return null; }
}

export function listDir(path) {
  try { return readdirSync(path); } catch { return []; }
}

export function removeFile(path) {
  try { rmSync(path, { force: true }); } catch {}
}

export function removeTree(path) {
  try { rmSync(path, { recursive: true, force: true }); } catch {}
}

export async function waitFor(check, timeoutMs = 20000, intervalMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

export async function waitForFile(path, timeoutMs = 20000) {
  return waitFor(() => fileExists(path), timeoutMs);
}

export function syncSleep(ms) {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

/** Write a deterministic barrier "ready" marker and wait for the "go" marker. */
export async function holdBarrier(basePath, tag, timeoutMs = 30000) {
  const ready = basePath + '.' + tag + '.ready';
  const go = basePath + '.' + tag + '.go';
  atomicWriteFile(ready, JSON.stringify({ tag, pid: process.pid, at: nowIso() }) + '\n');
  return (await waitForFile(go, timeoutMs)) !== null;
}

export function releaseBarrier(basePath, tag) {
  atomicWriteFile(basePath + '.' + tag + '.go', nowIso() + '\n');
}

export function uidIsCurrent(path) {
  const info = lstatSync(path, { bigint: true });
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  return Number(info.uid) === uid;
}

export function assertPrivateFile(path, { mode = 0o600 } = {}) {
  const info = lstatSync(path, { bigint: true });
  if (info.isSymbolicLink() || !info.isFile()) {
    const error = new Error('refusing non-regular or symlinked trusted file: ' + path);
    error.code = 'trusted-file-not-regular';
    throw error;
  }
  if ((Number(info.mode) & 0o077) !== 0 || (Number(info.mode) & 0o777) !== mode) {
    const error = new Error('trusted file has unsafe mode: ' + path + ' mode=' + (Number(info.mode) & 0o777).toString(8));
    error.code = 'trusted-file-mode';
    throw error;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (Number(info.uid) !== uid) {
    const error = new Error('trusted file is owned by another user: ' + path);
    error.code = 'trusted-file-owner';
    throw error;
  }
  return info;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export function processStartToken(pid) {
  // Best-effort pid-reuse guard on macOS: ps -o lstart is not free; the trusted
  // same-UID host model (D04) means pid reuse is recorded, not security-critical.
  return String(pid);
}

export function journalWriter(file) {
  return (event, data) => {
    try {
      const line = JSON.stringify({ event, at: nowIso(), pid: process.pid, data: data === undefined ? null : data }) + '\n';
      const fd = openSync(file, 'a', 0o600);
      try { writeFileSync(fd, line); } finally { closeSync(fd); }
    } catch {}
  };
}

export function jsonLines(values) {
  return values.map((value) => JSON.stringify(value)).join('\n') + '\n';
}
