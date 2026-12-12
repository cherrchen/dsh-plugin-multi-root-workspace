// @ts-nocheck
/**
 * Global identity index (SP-27A).
 *
 * The index is the ONLY global durable record. It registers IDENTITY ONLY:
 * store id, profile name, home, physical binding (realpath/dev/ino), status and
 * a digest of the authoritative identity state file. It never contains roots,
 * grants, tokens, settings or any authorization body; a row whose payload
 * carries authorization would be a contract violation.
 *
 * All mutations run in SQLite transactions (BEGIN IMMEDIATE ... COMMIT) so two
 * concurrently initializing Profiles can never lose each other's registration
 * (the Round 3 global JSON read-modify-write counterexample, F04).
 */
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { CoreError, assert } from './errors.ts';
import { fileIdentity, fileExists, nowIso, randomId, sha256Hex, stableJson } from './util.ts';
import { assertSecureDir, assertSecureFile, createProtectedFile, ensureSecureDir, verifyStoreFiles, withSecureUmask } from './secure-store.ts';

export const INDEX_SCHEMA = 2;
export const IDENTITY_COLUMNS = Object.freeze([
  'store_id', 'profile_name', 'home', 'realpath', 'dev', 'ino', 'status',
  'identity_revision', 'state_digest', 'operation_id', 'registered_at', 'activated_at', 'updated_at',
]);
const FORBIDDEN_COLUMNS = ['grants', 'roots', 'token', 'lease', 'owner', 'settings', 'secrets', 'authorization'];

export const indexPath = (home) => join(home, 'identity', 'identity-index.db');
export const identityDir = (home) => join(home, 'identity');

const SQL = {
  meta: 'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
  identity: `CREATE TABLE IF NOT EXISTS identity (
    store_id TEXT PRIMARY KEY,
    profile_name TEXT NOT NULL,
    home TEXT NOT NULL,
    realpath TEXT NOT NULL,
    dev INTEGER NOT NULL,
    ino INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('preparing','active','retired','migrating')),
    identity_revision INTEGER NOT NULL,
    state_digest TEXT,
    operation_id TEXT,
    registered_at TEXT NOT NULL,
    activated_at TEXT,
    updated_at TEXT NOT NULL)`,
  liveBinding: "CREATE UNIQUE INDEX IF NOT EXISTS identity_live_binding ON identity(dev, ino) WHERE status = 'active'",
  liveRealpath: "CREATE UNIQUE INDEX IF NOT EXISTS identity_live_realpath ON identity(realpath) WHERE status = 'active'",
  liveName: "CREATE UNIQUE INDEX IF NOT EXISTS identity_live_name ON identity(home, profile_name) WHERE status = 'active'",
  operations: 'CREATE TABLE IF NOT EXISTS operations (operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL, store_id TEXT, phase TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
  capabilities: `CREATE TABLE IF NOT EXISTS capability_consumptions (
    digest TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    op TEXT NOT NULL,
    plan_digest TEXT,
    token_kind TEXT,
    consumed_at TEXT NOT NULL,
    request_id TEXT)`,
};

function metaMap(db) {
  const rows = db.prepare('SELECT k, v FROM meta').all();
  const out = {};
  for (const row of rows) out[row.k] = row.v;
  return out;
}

function busy(error) {
  const message = String(error && error.message ? error.message : error);
  if (/busy|locked/i.test(message)) {
    const err = new CoreError('index-busy', 'the identity index is locked by another writer');
    err.sqliteMessage = message;
    return err;
  }
  return null;
}

function withTxn(index, fn) {
  try {
    index.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(index.db);
      index.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { index.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } catch (error) {
    const mapped = busy(error);
    if (mapped) throw mapped;
    throw error;
  }
}

function openDb(path, { readonly = false, busyMs = 1500 } = {}) {
  // FR-01: verify creation-time protection before SQLite opens the file, and
  // scope the umask around the synchronous open + first pragmas so WAL/SHM are
  // created 0600 instead of inheriting the ambient umask.
  assertSecureFile(path, { exactMode: 0o600 });
  let db;
  if (readonly) {
    db = new DatabaseSync(path, { readOnly: true });
  } else {
    db = withSecureUmask(() => {
      const handle = new DatabaseSync(path);
      try { handle.exec('PRAGMA busy_timeout = ' + busyMs); } catch {}
      try { handle.exec('PRAGMA journal_mode = WAL'); } catch {}
      try { handle.exec('PRAGMA synchronous = FULL'); } catch {}
      try { handle.exec('PRAGMA foreign_keys = ON'); } catch {}
      return handle;
    });
  }
  if (readonly) {
    try { db.exec('PRAGMA busy_timeout = ' + busyMs); } catch {}
    try { db.exec('PRAGMA foreign_keys = ON'); } catch {}
  }
  verifyStoreFiles({ db: path }, { allowMissingSidecars: true });
  return db;
}

function verifyIndex(index, { allowIncomplete = false } = {}) {
  const meta = metaMap(index.db);
  if (meta.schema === undefined) {
    if (allowIncomplete) return { incomplete: true };
    throw new CoreError('index-incomplete', 'the identity index has no metadata; explicit host repair is required');
  }
  assert(meta.schema === String(INDEX_SCHEMA), 'index-corrupt', 'unsupported identity index schema', { schema: meta.schema });
  assert(meta.home === index.home, 'index-replaced', 'the identity index belongs to another host home',
    { recorded: meta.home, requested: index.home });
  const integrity = index.db.prepare('PRAGMA quick_check').get();
  const value = integrity ? Object.values(integrity)[0] : null;
  assert(value === 'ok', 'index-corrupt', 'identity index integrity check failed', { integrity: value });
  const current = fileIdentity(index.path);
  assert(Number(meta.db_dev) === current.dev && Number(meta.db_ino) === current.ino, 'index-replaced',
    'the identity index file was replaced', { recorded: { dev: Number(meta.db_dev), ino: Number(meta.db_ino) }, current });
  const columns = index.db.prepare('PRAGMA table_info(identity)').all().map((row) => row.name);
  for (const forbidden of FORBIDDEN_COLUMNS) {
    if (columns.some((name) => name.toLowerCase().includes(forbidden))) {
      throw new CoreError('index-corrupt', 'the identity index stores authorization material (forbidden column ' + forbidden + ')');
    }
  }
  for (const column of columns) {
    if (!IDENTITY_COLUMNS.includes(column)) {
      throw new CoreError('index-corrupt', 'the identity index has an unexpected column', { column });
    }
  }
  return { incomplete: false, meta };
}

function initIndex(index) {
  index.db.exec(SQL.meta);
  index.db.exec(SQL.identity);
  index.db.exec(SQL.liveBinding);
  index.db.exec(SQL.liveRealpath);
  index.db.exec(SQL.liveName);
  index.db.exec(SQL.operations);
  index.db.exec(SQL.capabilities);
  const stat = fileIdentity(index.path);
  withTxn(index, (db) => {
    const insert = db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
    insert.run('schema', String(INDEX_SCHEMA));
    insert.run('home', index.home);
    insert.run('index_id', index.indexId);
    insert.run('db_dev', String(stat.dev));
    insert.run('db_ino', String(stat.ino));
    insert.run('created_at', nowIso());
  });
}

/** Open + strictly verify an existing identity index. */
export function openIndex(home, options = {}) {
  assert(typeof home === 'string' && home !== '', 'invalid-argument', 'home is required');
  assertSecureDir(identityDir(home));
  const path = indexPath(home);
  assert(fileExists(path), 'index-missing', 'the identity index is missing; explicit host provisioning is required', { path });
  let db;
  try { db = openDb(path, options); } catch (error) {
    // A store-protection refusal is a stable security verdict, not corruption.
    if (error && typeof error.code === 'string' && error.code.startsWith('store-')) throw error;
    throw new CoreError('index-corrupt', 'the identity index cannot be opened', { cause: String((error && error.message) || error) });
  }
  const index = { path, home, db, indexId: null, close: () => { try { db.close(); } catch {} } };
  try {
    let verified;
    try { verified = verifyIndex(index, { allowIncomplete: options.allowIncomplete === true }); } catch (error) {
      if (error && error.code) throw error;
      throw new CoreError('index-corrupt', 'the identity index failed validation', { cause: String((error && error.message) || error) });
    }
    if (verified.incomplete) {
      if (options.repairEmpty === true && db.prepare('SELECT count(*) AS c FROM sqlite_master').get().c === 0) {
        db.close();
        const fresh = openDb(path);
        const repaired = { path, home, db: fresh, indexId: randomId(), close: () => {} };
        initIndex(repaired);
        return openIndex(home, options);
      }
      throw new CoreError('index-incomplete', 'the identity index has no metadata');
    }
    index.indexId = verified.meta.index_id;
    return index;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

/** Host lifecycle only: create the identity index if absent, verify if present. */
export function ensureIdentityIndex(home) {
  ensureSecureDir(identityDir(home));
  ensureSecureDir(dirname(indexPath(home)));
  const path = indexPath(home);
  if (!fileExists(path)) {
    createProtectedFile(path);
    const db = openDb(path);
    const index = { path, home, db, indexId: randomId(), close: () => db.close() };
    try {
      initIndex(index);
      verifyStoreFiles({ db: path });
      index.indexId = metaMap(db).index_id;
      return index;
    } catch (error) {
      try { db.close(); } catch {}
      throw error;
    }
  }
  assertSecureFile(path, { exactMode: 0o600 });
  // A crash during first creation leaves an empty DB with no metadata: safe to
  // recreate only when no identity row can exist (the file has no tables yet).
  try {
    return openIndex(home, { repairEmpty: true });
  } catch (error) {
    if (error.code !== 'index-incomplete') throw error;
    const db = openDb(path, { busyMs: 500 });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    db.close();
    if (tables.includes('identity')) {
      const probe = openDb(path, { readonly: true });
      const count = probe.prepare('SELECT count(*) AS c FROM identity').get().c;
      probe.close();
      if (count > 0) throw new CoreError('index-corrupt', 'index metadata is missing but identities exist; manual host repair required');
    }
    const db2 = openDb(path);
    const index = { path, home, db: db2, indexId: randomId(), close: () => db2.close() };
    initIndex(index);
    return openIndex(home);
  }
}

function mapConstraint(error) {
  const message = String(error && error.message ? error.message : error);
  if (!/UNIQUE constraint failed|constraint failed/i.test(message)) return null;
  if (/identity\.store_id/.test(message)) return new CoreError('duplicate-store-id', 'this store identity is already registered');
  if (/identity\.dev|identity\.ino|identity\.realpath/.test(message)) {
    return new CoreError('duplicate-binding', 'this physical profile directory is already registered to another store identity');
  }
  if (/identity\.profile_name|identity\.home/.test(message)) {
    return new CoreError('already-initialized', 'this host home already has an identity for this profile name');
  }
  return new CoreError('index-corrupt', 'index constraint violation', { message });
}

export const digestIdentityState = (state) => sha256Hex(stableJson(state));

export function insertPreparing(index, row) {
  return withTxn(index, (db) => {
    try {
      db.prepare(`INSERT INTO identity
        (store_id, profile_name, home, realpath, dev, ino, status, identity_revision, state_digest, operation_id, registered_at, activated_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'preparing', ?, NULL, ?, ?, NULL, ?)`)
        .run(row.storeId, row.profileName, index.home, row.binding.realpath, row.binding.dev, row.binding.ino,
          row.identityRevision, row.operationId, row.registeredAt, row.registeredAt);
    } catch (error) {
      const mapped = mapConstraint(error);
      if (mapped) throw mapped;
      throw error;
    }
    db.prepare('INSERT INTO operations (operation_id, kind, store_id, phase, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET phase = excluded.phase, updated_at = excluded.updated_at')
      .run(row.operationId, row.kind ?? 'init', row.storeId, 'preparing', row.registeredAt, row.registeredAt);
    return { ok: true, storeId: row.storeId, status: 'preparing' };
  });
}

export function activateIdentity(index, { operationId, storeId, stateDigest, activatedAt }) {
  return withTxn(index, (db) => {
    try {
      const result = db.prepare(`UPDATE identity SET status = 'active', state_digest = ?, operation_id = NULL,
        activated_at = ?, updated_at = ? WHERE store_id = ? AND operation_id = ? AND status = 'preparing'`)
        .run(stateDigest, activatedAt, activatedAt, storeId, operationId);
      if (result.changes === 1) {
        db.prepare('DELETE FROM operations WHERE operation_id = ?').run(operationId);
        return { ok: true, status: 'active', idempotent: false };
      }
      const row = db.prepare('SELECT status, state_digest FROM identity WHERE store_id = ?').get(storeId);
      if (row && row.status === 'active' && row.state_digest === stateDigest) {
        db.prepare('DELETE FROM operations WHERE operation_id = ?').run(operationId);
        return { ok: true, status: 'active', idempotent: true };
      }
      throw new CoreError('index-mismatch', 'the preparing identity row disappeared or changed during activation');
    } catch (error) {
      const mapped = mapConstraint(error);
      if (mapped) throw mapped;
      throw error;
    }
  });
}

export function abortPreparing(index, { operationId, storeId }) {
  return withTxn(index, (db) => {
    const result = db.prepare("DELETE FROM identity WHERE store_id = ? AND operation_id = ? AND status = 'preparing'").run(storeId, operationId);
    db.prepare('DELETE FROM operations WHERE operation_id = ?').run(operationId);
    return { ok: true, removed: result.changes };
  });
}

export function getByIdentity(index, storeId) {
  return index.db.prepare('SELECT * FROM identity WHERE store_id = ?').get(storeId) ?? null;
}

export function getByBinding(index, { dev, ino }) {
  return index.db.prepare('SELECT * FROM identity WHERE dev = ? AND ino = ?').all(dev, ino);
}

export function getByRealpath(index, realpath) {
  return index.db.prepare('SELECT * FROM identity WHERE realpath = ?').all(realpath);
}

export function getByName(index, home, profileName) {
  return index.db.prepare('SELECT * FROM identity WHERE home = ? AND profile_name = ?').all(home, profileName);
}

export function listIdentities(index, status) {
  if (status === undefined) return index.db.prepare('SELECT * FROM identity ORDER BY registered_at').all();
  return index.db.prepare('SELECT * FROM identity WHERE status = ? ORDER BY registered_at').all(status);
}

export function listOperations(index) {
  return index.db.prepare('SELECT * FROM operations').all();
}

/**
 * Strict verification of the active identity row for a profile. Every store
 * read/write/admit path goes through this; there is no "home missing" bypass.
 */
export function verifyActiveIdentity(index, { storeId, profileName, home, binding, stateDigest }) {
  assert(home === index.home, 'index-replaced', 'the identity index does not belong to this host home');
  const row = getByIdentity(index, storeId);
  if (row === null) throw new CoreError('index-unknown-store', 'this store identity is not registered for this host home');
  assert(row.status === 'active', 'index-mismatch', 'the store identity is not active in the global identity index', { status: row.status });
  const mismatch = [];
  if (row.profile_name !== profileName) mismatch.push('profile_name');
  if (row.realpath !== binding.realpath) mismatch.push('realpath');
  if (Number(row.dev) !== binding.dev) mismatch.push('dev');
  if (Number(row.ino) !== binding.ino) mismatch.push('ino');
  if (row.state_digest !== stateDigest) mismatch.push('state_digest');
  if (mismatch.length > 0) {
    throw new CoreError('index-mismatch', 'the identity state file does not match the global identity index', {
      fields: mismatch, indexed: { profileName: row.profile_name, realpath: row.realpath, dev: Number(row.dev), ino: Number(row.ino) },
    });
  }
  return row;
}

/** Rebind: atomically move the identity registration to the new name/binding. */
export function updateBinding(index, { storeId, from, to, stateDigest, updatedAt, capabilityConsumption = null }) {
  return withTxn(index, (db) => {
    try {
      const result = db.prepare(`UPDATE identity SET profile_name = ?, realpath = ?, dev = ?, ino = ?,
        state_digest = ?, identity_revision = ?, updated_at = ? WHERE store_id = ? AND status = 'active'
        AND profile_name = ? AND realpath = ? AND dev = ? AND ino = ?`)
        .run(to.profileName, to.binding.realpath, to.binding.dev, to.binding.ino, stateDigest, to.identityRevision,
          updatedAt, storeId, from.profileName, from.binding.realpath, from.binding.dev, from.binding.ino);
      if (result.changes !== 1) {
        const row = db.prepare('SELECT * FROM identity WHERE store_id = ?').get(storeId);
        if (row && row.status === 'active' && row.profile_name === to.profileName && row.realpath === to.binding.realpath
          && Number(row.dev) === to.binding.dev && Number(row.ino) === to.binding.ino && row.state_digest === stateDigest) {
          return { ok: true, idempotent: true };
        }
        throw new CoreError('index-mismatch', 'the identity registration changed during rebind');
      }
      if (capabilityConsumption !== null) {
        try {
          db.prepare('INSERT INTO capability_consumptions (digest, kind, op, plan_digest, token_kind, consumed_at, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(capabilityConsumption.digest, capabilityConsumption.kind ?? 'ui', capabilityConsumption.op,
              capabilityConsumption.planDigest ?? null, capabilityConsumption.tokenKind ?? null, nowIso(), capabilityConsumption.requestId ?? null);
        } catch (error) {
          if (/UNIQUE constraint failed/i.test(String(error && error.message))) {
            throw new CoreError('capability-used', 'this one-shot capability was already consumed');
          }
          throw error;
        }
      }
      return { ok: true, idempotent: false };
    } catch (error) {
      const mapped = mapConstraint(error);
      if (mapped) throw mapped;
      throw error;
    }
  });
}

export function retireIdentity(index, storeId) {
  return withTxn(index, (db) => db.prepare("UPDATE identity SET status = 'retired', updated_at = ? WHERE store_id = ? AND status = 'active'").run(nowIso(), storeId));
}
