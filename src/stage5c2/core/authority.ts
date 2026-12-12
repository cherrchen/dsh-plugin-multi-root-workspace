// @ts-nocheck
/**
 * Live single-source SQLite authority (SP-27B).
 *
 * The Profile-specific SQLite database is the ONLY authorization truth source:
 * grants, settings, commits, receipts, projection and authority state live in
 * one database and every mutation + revision + receipt is atomic in one
 * BEGIN IMMEDIATE ... COMMIT. Admission always re-reads the live committed
 * state through a live Owner handle; a projection/snapshot is display-only.
 *
 * Liveness is kernel-enforced: the Owner holds a POSIX flock lease for the whole
 * process lifetime. The DB generation/lease-id row is NOT authority by itself;
 * every transaction re-validates, inside the transaction:
 *  - the identity gate (store id + physical binding + global index),
 *  - the DB file identity, schema, protocol and store id,
 *  - the durable revision marker (detects WAL/sidecar rollback),
 *  - the authority row matches THIS live handle (owner id, generation, lease id),
 *  - the lease path inode equals the flock inode this process holds and the
 *    inode recorded in the database,
 *  - the WAL/SHM sidecar identities captured when this owner opened.
 *
 * Followers never get a DB handle: they use the authenticated IPC endpoint and
 * the Owner executes the same use case on their behalf. Mutations require a
 * host-issued capability; the owner API path cannot mint one.
 */
import { backup, DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CoreError, assert, toRefusal } from './errors.ts';
import { consumeCapabilityInTransaction, requireCapability } from './capability.ts';
import { assertSecureDir, assertSecureFile, createProtectedFile, ensureSecureDir, verifyStoreFiles, withSecureUmask } from './secure-store.ts';
import { openProfile } from './identity.ts';
import { AuthorityLease, loadFlock } from './kernel.ts';
import { connectNative, listenNative, receive, send } from './ipc.ts';
import { pauseAt } from './testhooks.ts';
import {
  atomicWriteJson, digestOf, fileExists, fileIdentity, hmacHex, nowIso, physicalIdentity, pidAlive,
  randomId, randomToken, readJsonIfExists, removeFile, safeEqual, sha256Hex, stableJson,
} from './util.ts';

export const AUTHORITY_SCHEMA = 2;
export const PROTOCOL = 1;
export const CORE_VERSION = '4.1.0-min';
export const RECEIPT_STATUS = 'committed';
export const REVISION_MARKER = 'revision.marker';

const SQL = {
  meta: 'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
  authority: `CREATE TABLE IF NOT EXISTS authority (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    store_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    owner_id TEXT,
    lease_id TEXT,
    lease_pid INTEGER,
    lease_started TEXT,
    lease_dev INTEGER,
    lease_ino INTEGER,
    protocol INTEGER NOT NULL,
    updated_at TEXT NOT NULL)`,
  grants: `CREATE TABLE IF NOT EXISTS grants (
    key TEXT PRIMARY KEY,
    access TEXT NOT NULL,
    canonical_path TEXT NOT NULL,
    dev INTEGER,
    ino INTEGER,
    revision INTEGER NOT NULL,
    granted_at TEXT NOT NULL,
    provenance TEXT)`,
  settings: `CREATE TABLE IF NOT EXISTS settings (
    namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    revision INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key))`,
  commits: `CREATE TABLE IF NOT EXISTS commits (
    revision INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    op TEXT NOT NULL,
    args_digest TEXT NOT NULL,
    args TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    lease_id TEXT NOT NULL,
    committed_at TEXT NOT NULL,
    receipt_id TEXT NOT NULL)`,
  receipts: `CREATE TABLE IF NOT EXISTS receipts (
    receipt_id TEXT PRIMARY KEY,
    revision INTEGER,
    request_id TEXT,
    status TEXT NOT NULL,
    digest TEXT NOT NULL,
    created_at TEXT NOT NULL)`,
  projection: `CREATE TABLE IF NOT EXISTS projection (
    scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY (scope, key))`,
  provenance: 'CREATE TABLE IF NOT EXISTS provenance (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL)',
  secretsRef: 'CREATE TABLE IF NOT EXISTS secrets_ref (name TEXT PRIMARY KEY, ref TEXT NOT NULL)',
  activeConnections: 'CREATE TABLE IF NOT EXISTS active_connections (id TEXT PRIMARY KEY, detail TEXT NOT NULL, opened_at TEXT NOT NULL)',
  migrations: 'CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, status TEXT NOT NULL, detail TEXT, updated_at TEXT NOT NULL)',
  audit: 'CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL)',
  capabilities: `CREATE TABLE IF NOT EXISTS capability_consumptions (
    digest TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    op TEXT NOT NULL,
    plan_digest TEXT,
    token_kind TEXT,
    consumed_at TEXT NOT NULL,
    request_id TEXT)`,
};

export const markerPath = (paths) => join(paths.authorityDir, REVISION_MARKER);
export const pendingMigrationMarker = (paths) => join(paths.migrationsDir, 'pending-legacy-v1.json');
export const legacyMigratedMarker = (paths) => join(paths.migrationsDir, 'legacy-v1.migrated.json');
export const legacyLockPath = (paths) => join(paths.migrationsDir, 'legacy-v1.lock');

export function readPendingMigration(paths) {
  const value = readJsonIfExists(pendingMigrationMarker(paths));
  if (value === null || value.schema !== 1 || typeof value.sourceHash !== 'string') return null;
  return value;
}

function assertNoPendingMigration(paths) {
  const pending = readPendingMigration(paths);
  if (pending !== null) {
    throw new CoreError('migration-pending',
      'a legacy v1 migration is pending for this Profile; admission is refused until it is completed or rolled back',
      { sourceHash: pending.sourceHash });
  }
}

function mapDbError(error) {
  const message = String((error && error.message) || error);
  if (/busy|locked/i.test(message)) return new CoreError('authority-busy', 'the authority database is locked by another writer', { message });
  if (/disk I\/O|SQLITE_IOERR|unable to open/i.test(message)) return new CoreError('authority-io-error', 'the authority database write failed', { message });
  if (/database or disk is full|SQLITE_FULL/i.test(message)) return new CoreError('authority-full', 'the authority database cannot grow (disk full)', { message });
  if (/readonly database|read-only database|SQLITE_READONLY/i.test(message)) return new CoreError('authority-io-error', 'the authority database refused the write (injected/real I/O failure)', { message });
  return null;
}

function openDb(path, { readonly = false, busyMs = 250, create = false } = {}) {
  if (!existsSync(path)) {
    if (!create) throw new CoreError('authority-missing', 'the authority database does not exist', { path });
    createProtectedFile(path);
  }
  // FR-01: the DB file must already be 0600 (pre-created or verified) before
  // SQLite opens it, and SQLite-internal file creation runs under umask 077 so
  // WAL/SHM are created protected instead of being chmod-ed afterwards.
  assertSecureFile(path, { exactMode: 0o600 });
  let db;
  try {
    db = readonly
      ? new DatabaseSync(path, { readOnly: true })
      : withSecureUmask(() => {
        const handle = new DatabaseSync(path);
        try { handle.exec('PRAGMA busy_timeout = ' + busyMs); } catch {}
        try { handle.exec('PRAGMA journal_mode = WAL'); } catch {}
        try { handle.exec('PRAGMA synchronous = FULL'); } catch {}
        try { handle.exec('PRAGMA foreign_keys = ON'); } catch {}
        return handle;
      });
  } catch (error) {
    const mapped = mapDbError(error);
    if (mapped) throw mapped;
    throw new CoreError('authority-missing', 'cannot open the authority database', { cause: String((error && error.message) || error) });
  }
  if (readonly) {
    try { db.exec('PRAGMA busy_timeout = ' + busyMs); } catch {}
  }
  verifyStoreFiles({ db: path }, { allowMissingSidecars: true });
  return db;
}

function readMeta(db) {
  const rows = db.prepare('SELECT k, v FROM meta').all();
  const meta = {};
  for (const row of rows) meta[row.k] = row.v;
  return meta;
}

function writeMeta(db, key, value) {
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, String(value));
}

const readAuthorityRow = (db) => db.prepare('SELECT * FROM authority WHERE id = 1').get() ?? null;

export function readRevisionMarker(profile) {
  const value = readJsonIfExists(markerPath(profile.paths));
  if (value === null) return null;
  if (value.schema !== 1 || typeof value.store_id !== 'string' || !Number.isInteger(value.revision)) return null;
  return value;
}

function writeRevisionMarker(profile, { revision, storeId, receiptDigest, generation }) {
  atomicWriteJson(markerPath(profile.paths), {
    schema: 1, store_id: storeId, revision, generation,
    receipt_digest: receiptDigest ?? null, at: nowIso(),
  });
  try { chmodSync(markerPath(profile.paths), 0o600); } catch {}
}

function statSidecar(paths, suffix) {
  try {
    const id = fileIdentity(paths.authorityDb + suffix);
    return { dev: id.dev, ino: id.ino };
  } catch { return null; }
}

function createSchema(db) {
  for (const statement of Object.values(SQL)) db.exec(statement);
}

function insertAudit(db, event, detail) {
  db.prepare('INSERT INTO audit (event, detail, at) VALUES (?, ?, ?)').run(event, JSON.stringify(detail ?? null), nowIso());
}

/**
 * Shared transaction-time validation of the authority store. Used by owner
 * transactions and by read-only display; never optional and never skippable.
 */
function verifyStore(profile, db, { ownerRevision = null } = {}) {
  const meta = readMeta(db);
  assert(meta.schema_version === String(AUTHORITY_SCHEMA), 'db-schema-unsupported',
    'the authority database schema is not supported', { found: meta.schema_version ?? null });
  assert(meta.store_id === profile.storeId, 'db-replaced',
    'the authority database belongs to a different store identity (copied/replaced)', { expected: profile.storeId, found: meta.store_id ?? null });
  assert(Number(meta.protocol) === PROTOCOL, 'protocol-mismatch', 'authority protocol mismatch', { found: meta.protocol });
  assert(Number(meta.dir_dev) === profile.binding.dev && Number(meta.dir_ino) === profile.binding.ino, 'store-replaced',
    'the Profile directory physical identity changed');
  let dbFile;
  try { dbFile = fileIdentity(profile.paths.authorityDb); } catch (error) {
    throw new CoreError('db-file-replaced', 'the authority database file disappeared or was replaced', { cause: error.code });
  }
  assert(Number(meta.db_dev) === dbFile.dev && Number(meta.db_ino) === dbFile.ino, 'db-file-replaced',
    'the authority database file was replaced', { recorded: { dev: Number(meta.db_dev), ino: Number(meta.db_ino) }, current: dbFile });
  const revision = Number(meta.revision);
  const marker = readRevisionMarker(profile);
  if (marker === null) throw new CoreError('authority-missing', 'the authority revision marker is missing or invalid; explicit repair is required');
  if (marker.store_id !== profile.storeId) throw new CoreError('db-replaced', 'the revision marker belongs to another store');
  if (marker.revision > revision) {
    throw new CoreError('authority-rolled-back',
      'the durable revision marker is ahead of the database (WAL/sidecar loss or rollback); failing closed',
      { marker: marker.revision, db: revision });
  }
  if (ownerRevision !== null && revision !== ownerRevision) {
    throw new CoreError('authority-changed', 'the committed revision changed behind this live owner', {
      expected: ownerRevision, found: revision,
    });
  }
  const row = readAuthorityRow(db);
  if (row === null) throw new CoreError('authority-missing', 'the authority row is missing');
  assert(row.store_id === profile.storeId, 'db-replaced', 'the authority row belongs to another store');
  assert(Number(row.protocol) === PROTOCOL, 'protocol-mismatch', 'the authority row protocol mismatch');
  return { meta, row, revision, marker };
}

function verifyOwner(profile, db, handle) {
  const state = verifyStore(profile, db, { ownerRevision: handle.revision });
  assert(state.row.owner_id === handle.ownerId, 'authority-changed',
    'the live authority owner changed (stale generation/owner)', { expected: handle.ownerId, found: state.row.owner_id });
  assert(Number(state.row.generation) === handle.generation, 'authority-changed',
    'the authority generation was superseded', { expected: handle.generation, found: Number(state.row.generation) });
  assert(state.row.lease_id === handle.leaseId, 'authority-changed', 'the authority lease was superseded');
  let live;
  try { live = handle.lease.liveIdentity(); } catch (error) {
    throw new CoreError('lease-closed', 'the owner lease handle is no longer open', { cause: String((error && error.message) || error) });
  }
  const pathId = fileIdentity(profile.paths.lease);
  assert(pathId.dev === live.dev && pathId.ino === live.ino, 'lock-replaced',
    'the lease path was unlinked/recreated while this owner holds the old inode', { path: pathId, held: live });
  assert(Number(state.row.lease_dev) === live.dev && Number(state.row.lease_ino) === live.ino, 'lock-replaced',
    'the database records a different lease inode than this owner holds');
  const wal = statSidecar(profile.paths, '-wal');
  const shm = statSidecar(profile.paths, '-shm');
  assert(wal !== null && shm !== null && handle.walIdentity !== null && handle.shmIdentity !== null
    && wal.dev === handle.walIdentity.dev && wal.ino === handle.walIdentity.ino
    && shm.dev === handle.shmIdentity.dev && shm.ino === handle.shmIdentity.ino,
    'wal-missing', 'the WAL/SHM sidecars changed under a live owner; failing closed',
    { wal, shm, recorded: { wal: handle.walIdentity, shm: handle.shmIdentity } });
  return state;
}

const HANDLES = new WeakMap();

function assertLiveHandle(handle, method) {
  if (handle === null || typeof handle !== 'object' || !HANDLES.has(handle)) {
    throw new CoreError('invalid-handle', 'a live Owner handle is required for ' + method + '; DB rows or tokens are not authority');
  }
  if (handle.pid !== process.pid) {
    throw new CoreError('invalid-handle', 'the Owner handle belongs to another process; followers must use the authenticated IPC endpoint');
  }
  return handle;
}

export class Owner {
  #profile; #paths; #db; #lease; #generation; #leaseId; #ownerId; #revision;
  #walIdentity; #shmIdentity; #stopping = false; #disposed = false; #disposing = null;
  #queue = Promise.resolve(); #server = null; #subscribers = new Set(); #channels = new Set();
  #peers = []; #rejections = []; #testHooksDir; #requestCount = 0;

  constructor(fields) {
    this.#profile = fields.profile;
    this.#paths = fields.profile.paths;
    this.#db = fields.db;
    this.#lease = fields.lease;
    this.#generation = fields.generation;
    this.#leaseId = fields.leaseId;
    this.#ownerId = fields.ownerId;
    this.#revision = fields.revision;
    this.#walIdentity = fields.walIdentity;
    this.#shmIdentity = fields.shmIdentity;
    this.#testHooksDir = fields.testHooksDir ?? null;
    this.pid = process.pid;
    HANDLES.set(this, fields);
  }

  get lease() { return this.#lease; }
  get revision() { return this.#revision; }
  get generation() { return this.#generation; }
  get ownerId() { return this.#ownerId; }
  get leaseId() { return this.#leaseId; }
  get testHooksDir() { return this.#testHooksDir; }
  get leaseIdentity() { return this.#lease.liveIdentity(); }
  get walIdentity() { return this.#walIdentity; }
  get shmIdentity() { return this.#shmIdentity; }

  get info() {
    return {
      ok: true, storeId: this.#profile.storeId, profileName: this.#profile.ctx.profileName,
      ownerId: this.#ownerId, generation: this.#generation, revision: this.#revision,
      pid: process.pid, stopping: this.#stopping, disposed: this.#disposed,
      protocol: PROTOCOL, coreVersion: CORE_VERSION, schema: AUTHORITY_SCHEMA,
    };
  }

  #assertUsable(method) {
    assertLiveHandle(this, method);
    if (this.#stopping) throw new CoreError('authority-stopping', 'the owner is disposing; new requests are refused');
    if (this.#disposed) throw new CoreError('handle-disposed', 'the owner handle was disposed');
  }

  #exclusive(fn) {
    const run = this.#queue.then(() => fn());
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async #pause(point) {
    if (!this.#testHooksDir) return;
    await pauseAt(point, this.#testHooksDir);
  }

  #refreshSidecars() {
    this.#walIdentity = statSidecar(this.#paths, '-wal');
    this.#shmIdentity = statSidecar(this.#paths, '-shm');
  }

  async #mutate({ op, args, actorKind, actorId, capability, requestId, apply, capabilityOp, capabilityPlanDigest = null, allowPending = false, exclusive = true }) {
    this.#assertUsable(op);
    if (allowPending !== true) assertNoPendingMigration(this.#paths);
    const planDigest = capabilityPlanDigest ?? digestOf({ op: capabilityOp ?? op, args });
    const capabilityRecord = requireCapability(this.#profile.ctx.home, capability, {
      op: capabilityOp ?? op, storeId: this.#profile.storeId, profileName: this.#profile.ctx.profileName,
      planDigest,
    });
    const safeRequestId = typeof requestId === 'string' && requestId.length > 0 ? requestId : randomId();
    const body = async () => {
      this.#assertUsable(op);
      let inTransaction = false;
      try {
        this.#db.exec('BEGIN IMMEDIATE');
        inTransaction = true;
        verifyOwner(this.#profile, this.#db, this);
        const prior = this.#db.prepare('SELECT * FROM commits WHERE request_id = ?').get(safeRequestId);
        if (prior !== undefined) {
          if (prior.args_digest !== digestOf(args)) {
            throw new CoreError('request-conflict', 'this request id was already committed with different arguments', { requestId: safeRequestId });
          }
          this.#db.exec('ROLLBACK');
          inTransaction = false;
          const receipt = this.#db.prepare('SELECT * FROM receipts WHERE request_id = ?').get(safeRequestId);
          return { ok: true, idempotent: true, revision: Number(prior.revision), requestId: safeRequestId, receiptDigest: receipt ? receipt.digest : null };
        }
        // FR-02: one-shot capabilities are consumed in THIS transaction, after
        // the idempotent-replay check and before the mutation. A crash before
        // COMMIT rolls the consumption back; a crash after COMMIT leaves it
        // consumed exactly once.
        if (capabilityRecord.oneShot) {
          consumeCapabilityInTransaction(this.#db, {
            tokenDigest: capabilityRecord.tokenDigest, op: capabilityOp ?? op, requestId: safeRequestId,
            planDigest: capabilityRecord.planDigest, kind: capabilityRecord.kind,
          });
        }
        await this.#pause('after-validate');
        const revision = this.#revision + 1;
        const outcome = apply(this.#db, revision, safeRequestId);
        if (outcome === null || outcome.noop === true) {
          this.#db.exec('ROLLBACK');
          inTransaction = false;
          return { ok: true, noop: true, revision: this.#revision, requestId: safeRequestId };
        }
        const receiptId = randomId();
        const receiptDigest = sha256Hex(stableJson({
          revision, requestId: safeRequestId, op, argsDigest: digestOf(args), actorKind, actorId,
          generation: this.#generation, leaseId: this.#leaseId, storeId: this.#profile.storeId,
        }));
        this.#db.prepare(`INSERT INTO commits (revision, request_id, op, args_digest, args, actor_kind, actor_id, generation, lease_id, committed_at, receipt_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(revision, safeRequestId, op, digestOf(args), JSON.stringify(args ?? {}), actorKind, actorId,
            this.#generation, this.#leaseId, nowIso(), receiptId);
        this.#db.prepare('INSERT INTO receipts (receipt_id, revision, request_id, status, digest, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(receiptId, revision, safeRequestId, RECEIPT_STATUS, receiptDigest, nowIso());
        insertAudit(this.#db, 'commit', { op, requestId: safeRequestId, revision, actorKind, actorId, generation: this.#generation });
        writeMeta(this.#db, 'revision', revision);
        this.#refreshSidecars();
        await this.#pause('after-mutate');
        this.#db.exec('COMMIT');
        inTransaction = false;
        this.#revision = revision;
        writeRevisionMarker(this.#profile, { revision, storeId: this.#profile.storeId, receiptDigest, generation: this.#generation });
        await this.#pause('after-commit-before-notify');
        this.#notify({ type: 'committed', op, revision, requestId: safeRequestId });
        return { ok: true, revision, requestId: safeRequestId, receiptId, receiptDigest, ...(outcome ?? {}) };
      } catch (error) {
        if (inTransaction) { try { this.#db.exec('ROLLBACK'); } catch {} }
        const mapped = mapDbError(error);
        if (mapped) throw mapped;
        throw error;
      }
    };
    return exclusive === false ? await body() : await this.#exclusive(body);
  }

  async grantRoot({ key, path, access = 'read-write', capability, requestId, provenance = null, actor = null }) {
    assert(typeof key === 'string' && key.length > 0, 'invalid-argument', 'a grant key is required');
    assert(access === 'inherit' || access === 'read-only' || access === 'read-write', 'invalid-argument', 'access must be inherit, read-only or read-write');
    let binding;
    try { binding = physicalIdentity(path); } catch (error) {
      throw new CoreError('invalid-argument', 'the grant path is not a usable local directory', { cause: String((error && error.message) || error) });
    }
    this.#assertUsable('grant-root');
    return this.#mutate({
      op: 'grant-root', args: { key, path: binding.realpath, access }, actorKind: actor?.kind ?? 'owner',
      actorId: actor?.id ?? this.#ownerId, capability, requestId,
      apply: (db, revision) => {
        db.prepare(`INSERT INTO grants (key, access, canonical_path, dev, ino, revision, granted_at, provenance)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET access = excluded.access,
          canonical_path = excluded.canonical_path, dev = excluded.dev, ino = excluded.ino,
          revision = excluded.revision, granted_at = excluded.granted_at, provenance = excluded.provenance`)
          .run(key, access, binding.realpath, binding.dev, binding.ino, revision, nowIso(),
            provenance === null ? null : JSON.stringify(provenance));
        db.prepare('INSERT INTO projection (scope, key, value, revision) VALUES (?, ?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, revision = excluded.revision')
          .run('root', key, JSON.stringify({ access, canonicalPath: binding.realpath, dev: binding.dev, ino: binding.ino }), revision);
        return { key, canonicalPath: binding.realpath, access };
      },
    });
  }

  async revokeRoot({ key, capability, requestId, actor = null }) {
    assert(typeof key === 'string' && key.length > 0, 'invalid-argument', 'a grant key is required');
    this.#assertUsable('revoke-root');
    return this.#mutate({
      op: 'revoke-root', args: { key }, actorKind: actor?.kind ?? 'owner', actorId: actor?.id ?? this.#ownerId, capability, requestId,
      apply: (db, _revision) => {
        const existing = db.prepare('SELECT key FROM grants WHERE key = ?').get(key);
        if (existing === undefined) return { noop: true, key };
        db.prepare('DELETE FROM grants WHERE key = ?').run(key);
        db.prepare("DELETE FROM projection WHERE scope = 'root' AND key = ?").run(key);
        return { key, revoked: true };
      },
    });
  }

  async setSetting({ namespace, key, value, capability, requestId, actor = null }) {
    assert(typeof namespace === 'string' && namespace.length > 0, 'invalid-argument', 'a settings namespace is required');
    assert(typeof key === 'string' && key.length > 0, 'invalid-argument', 'a settings key is required');
    assert(typeof value === 'string', 'invalid-argument', 'settings values are strings');
    this.#assertUsable('set-setting');
    return this.#mutate({
      op: 'set-setting', args: { namespace, key, value }, actorKind: actor?.kind ?? 'owner', actorId: actor?.id ?? this.#ownerId,
      capability, requestId, capabilityOp: 'set-setting',
      apply: (db, revision) => {
        db.prepare(`INSERT INTO settings (namespace, key, value, revision, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, revision = excluded.revision, updated_at = excluded.updated_at`)
          .run(namespace, key, value, revision, nowIso());
        db.prepare('INSERT INTO projection (scope, key, value, revision) VALUES (?, ?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, revision = excluded.revision')
          .run('setting', namespace + ':' + key, JSON.stringify({ namespace, key, value }), revision);
        return { namespace, key, value };
      },
    });
  }


  /**
   * One-shot legacy global v1 authorization migration into this Profile.
   *
   * Sequence: source hash + backup (never the raw legacy file verbatim with
   * credentials) -> pending marker (admission fails closed) -> one SQLite
   * transaction importing revalidated roots/grants + provenance + migrations row
   * -> marker cleanup. Idempotent by source hash; a different source hash is a
   * legacy-conflict (never an implicit second migration).
   */
  async migrateLegacyV1({ legacyPath, capability, requestId, backupLabel = 'legacy-v1' }) {
    this.#assertUsable('migrate-legacy-v1');
    if (!fileExists(legacyPath)) throw new CoreError('legacy-source-missing', 'the legacy v1 source does not exist', { legacyPath });
    const sourceBytes = readFileSync(legacyPath);
    const sourceHash = sha256Hex(sourceBytes);
    let legacy;
    try { legacy = JSON.parse(sourceBytes.toString('utf8')); } catch { throw new CoreError('legacy-source-invalid', 'the legacy v1 source is not valid JSON'); }
    const migrationEntries = normalizeLegacyV1(legacy);
    const migrationPlanDigest = digestOf({ op: 'migrate-legacy-v1', sourceHash, entries: migrationEntries.length });
    requireCapability(this.#profile.ctx.home, capability, {
      op: 'migrate-legacy-v1', storeId: this.#profile.storeId, profileName: this.#profile.ctx.profileName,
      planDigest: migrationPlanDigest,
    });
    return this.#exclusive(async () => {
      this.#assertUsable('migrate-legacy-v1');
      const prior = this.#db.prepare("SELECT status, detail FROM migrations WHERE name = 'legacy-v1'").get();
      if (prior !== undefined) {
        const detail = JSON.parse(prior.detail ?? '{}');
        if (detail.sourceHash === sourceHash) {
          removeFile(pendingMigrationMarker(this.#paths));
          return { ok: true, alreadyMigrated: true, sourceHash, revision: Number(detail.migrationRevision ?? this.#revision), migrated: detail.migrated ?? [], rejected: detail.rejected ?? [] };
        }
        throw new CoreError('legacy-conflict',
          'a different legacy v1 source was already migrated into this Profile; refusing an implicit second migration',
          { migratedHash: detail.sourceHash, sourceHash });
      }
      mkdirSync(this.#paths.migrationsDir, { recursive: true, mode: 0o700 });
      const backupPath = join(this.#paths.migrationsDir, backupLabel + '-' + sourceHash.slice(0, 16) + '.json');
      if (!fileExists(backupPath)) {
        writeFileSync(backupPath, sourceBytes, { mode: 0o600 });
        chmodSync(backupPath, 0o600);
      }
      atomicWriteJson(pendingMigrationMarker(this.#paths), {
        schema: 1, sourceHash, backupPath, pid: process.pid, startedAt: nowIso(),
        legacyPath: String(legacyPath),
      });
      // Old-writer block: an exclusive non-blocking flock is held for the whole
      // migration; a legacy writer that respects the lock is refused.
      const flock = await loadFlock();
      const lockFd = openSync(legacyLockPath(this.#paths), 'w', 0o600);
      let lockHeld = false;
      try { await flock.tryLockExclusive(lockFd); lockHeld = true; } catch (error) {
        closeSync(lockFd);
        throw new CoreError('legacy-migration-in-progress', 'another legacy writer/migration holds the legacy v1 lock', { cause: error.code ?? null });
      }
      try {
      await this.#pause('during-migration');
      const entries = migrationEntries;
      const result = await this.#mutate({
        op: 'migrate-legacy-v1', args: { sourceHash, entries: entries.length },
        actorKind: 'owner', actorId: this.#ownerId, capability, requestId, allowPending: true, exclusive: false,
        capabilityPlanDigest: migrationPlanDigest,
        apply: (db, revision) => {
          const migrated = [];
          const rejected = [];
          for (const entry of entries) {
            if (typeof entry.path !== 'string' || entry.path === '') { rejected.push({ key: entry.key, reason: 'invalid-path' }); continue; }
            let current;
            try { current = physicalIdentity(entry.path); } catch { rejected.push({ key: entry.key, path: entry.path, reason: 'path-missing' }); continue; }
            if (!current.isDirectory) { rejected.push({ key: entry.key, path: entry.path, reason: 'not-a-directory' }); continue; }
            db.prepare(`INSERT INTO grants (key, access, canonical_path, dev, ino, revision, granted_at, provenance)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET access = excluded.access,
              canonical_path = excluded.canonical_path, dev = excluded.dev, ino = excluded.ino,
              revision = excluded.revision, granted_at = excluded.granted_at, provenance = excluded.provenance`)
              .run(entry.key, entry.access, current.realpath, current.dev, current.ino, revision, nowIso(),
                JSON.stringify({ source: 'legacy-global-v1', sourceHash }));
            db.prepare('INSERT INTO projection (scope, key, value, revision) VALUES (?, ?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, revision = excluded.revision')
              .run('root', entry.key, JSON.stringify({ access: entry.access, canonicalPath: current.realpath, dev: current.dev, ino: current.ino }), revision);
            migrated.push({ key: entry.key, path: current.realpath, access: entry.access });
          }
          const detail = { sourceHash, migrationRevision: revision, migrated: migrated.map((item) => item.key), rejected, migrationId: 'legacy-v1:' + sourceHash.slice(0, 16), migratedAt: nowIso() };
          db.prepare("INSERT INTO migrations (name, status, detail, updated_at) VALUES ('legacy-v1', 'done', ?, ?) ON CONFLICT(name) DO UPDATE SET status = excluded.status, detail = excluded.detail, updated_at = excluded.updated_at")
            .run(JSON.stringify(detail), nowIso());
          db.prepare('INSERT INTO provenance (kind, detail, at) VALUES (?, ?, ?)')
            .run('legacy-v1-migration', JSON.stringify({ sourceHash, backupPath, migrated: detail.migrated, rejected }), nowIso());
          return { migrated, rejected, sourceHash, migrationId: detail.migrationId };
        },
      });
      removeFile(pendingMigrationMarker(this.#paths));
      atomicWriteJson(legacyMigratedMarker(this.#paths), {
        schema: 1, sourceHash, migrationRevision: Number(result.revision ?? this.#revision), at: nowIso(), backupPath,
      });
      return { ok: true, alreadyMigrated: false, ...result, sourceHash, backupPath };
      } finally {
        if (lockHeld) closeSync(lockFd);
      }
    });
  }

  async admit({ root, sessionMode }) {
    this.#assertUsable('admit');
    assertNoPendingMigration(this.#paths);
    assert(typeof root === 'string' && root.length > 0, 'invalid-argument', 'a root key is required for admission');
    return this.#exclusive(async () => {
      this.#assertUsable('admit');
      this.#db.exec('BEGIN');
      try {
        verifyOwner(this.#profile, this.#db, this);
        const row = this.#db.prepare('SELECT * FROM grants WHERE key = ?').get(root);
        if (row === undefined) {
          this.#db.exec('COMMIT');
          return { ok: true, allowed: false, code: 'not-granted', root, revision: this.#revision, generation: this.#generation };
        }
        let current;
        try { current = physicalIdentity(row.canonical_path); } catch {
          this.#db.exec('COMMIT');
          return { ok: true, allowed: false, code: 'missing', root, revision: this.#revision, generation: this.#generation };
        }
        const redirected = current.realpath !== row.canonical_path
          || (row.dev !== null && (Number(row.dev) !== current.dev || Number(row.ino) !== current.ino));
        this.#db.exec('COMMIT');
        if (redirected) {
          return { ok: true, allowed: false, code: 'redirected', root, revision: this.#revision, generation: this.#generation };
        }
        return { ok: true, allowed: true, root, access: row.access, effectiveAccess: effectiveGrantAccess(row.access, sessionMode),
          sessionMode: typeof sessionMode === 'string' ? sessionMode : null,
          canonicalPath: row.canonical_path,
          revision: this.#revision, generation: this.#generation, storeId: this.#profile.storeId };
      } catch (error) {
        try { this.#db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    });
  }

  async status() {
    this.#assertUsable('status');
    return this.#exclusive(async () => {
      this.#db.exec('BEGIN');
      try {
        const state = verifyOwner(this.#profile, this.#db, this);
        const grants = this.#db.prepare('SELECT key, access, canonical_path, revision FROM grants ORDER BY key').all();
        const settings = this.#db.prepare('SELECT namespace, key, value, revision FROM settings ORDER BY namespace, key').all();
        const commits = this.#db.prepare('SELECT revision, request_id, op, actor_kind, actor_id, generation, committed_at FROM commits ORDER BY revision').all();
        const receipts = this.#db.prepare('SELECT receipt_id, revision, request_id, status, digest FROM receipts ORDER BY revision').all();
        this.#db.exec('COMMIT');
        return {
          ok: true, storeId: this.#profile.storeId, ownerId: this.#ownerId, generation: this.#generation,
          revision: state.revision, protocol: PROTOCOL, schema: AUTHORITY_SCHEMA, pid: process.pid,
          grants: Object.fromEntries(grants.map((row) => [row.key, { access: row.access, canonicalPath: row.canonical_path, revision: row.revision }])),
          settings: Object.fromEntries(settings.map((row) => [row.namespace + ':' + row.key, row.value])),
          commits, receipts, marker: state.marker, live: true,
        };
      } catch (error) {
        try { this.#db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    });
  }

  async projection() {
    this.#assertUsable('projection');
    return this.#exclusive(async () => {
      this.#db.exec('BEGIN');
      try {
        const state = verifyOwner(this.#profile, this.#db, this);
        const rows = this.#db.prepare('SELECT scope, key, value, revision FROM projection ORDER BY scope, key').all();
        this.#db.exec('COMMIT');
        return {
          ok: true, displayOnly: true, authorityLive: true, storeId: this.#profile.storeId,
          generation: this.#generation, revision: state.revision,
          entries: Object.fromEntries(rows.map((row) => [row.scope + ':' + row.key, { value: JSON.parse(row.value), revision: row.revision }])),
        };
      } catch (error) {
        try { this.#db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    });
  }

  /** Consistent SQLite backup of the live authority database (fork source). */
  async snapshot(outPath) {
    this.#assertUsable('snapshot');
    return this.#exclusive(async () => {
      this.#db.exec('BEGIN');
      try { verifyOwner(this.#profile, this.#db, this); this.#db.exec('COMMIT'); } catch (error) {
        try { this.#db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      if (fileExists(outPath)) removeFile(outPath);
      createProtectedFile(outPath);
      const previousUmask = process.umask(0o077);
      try { await backup(this.#db, outPath); } finally { process.umask(previousUmask); }
      assertSecureFile(outPath, { exactMode: 0o600 });
      verifyStoreFiles({ db: outPath }, { allowMissingSidecars: true });
      const snapshotDb = openDb(outPath, { readonly: true });
      try {
        const integrity = snapshotDb.prepare('PRAGMA integrity_check').get();
        const meta = readMeta(snapshotDb);
        const count = snapshotDb.prepare('SELECT count(*) AS c FROM commits').get();
        return { ok: true, outPath, integrity: Object.values(integrity)[0], revision: Number(meta.revision),
          storeId: meta.store_id, commits: Number(count.c) };
      } finally { snapshotDb.close(); }
    });
  }

  async serve({ socketPath, policy }) {
    this.#assertUsable('serve');
    if (policy === null || typeof policy !== 'object' || typeof policy.requireUnrestricted !== 'boolean') {
      throw new CoreError('invalid-argument', 'serve requires an explicit peer policy {expectedUid, requireUnrestricted}');
    }
    if (this.#server !== null) throw new CoreError('invalid-argument', 'this owner already serves an endpoint');
    const serverSecret = randomToken(32);
    const channels = this.#channels;
    const owner = this;
    const endpoint = await listenNative(socketPath, (channel) => {
      channels.add(channel);
      channel.on('close', () => channels.delete(channel));
      attachConnection(owner, channel, serverSecret);
    }, { ...policy }, (error) => {
      owner.__recordRejection({ code: (error && error.code) || 'ipc-refused', message: String((error && error.message) || error) });
      owner.#notify({ type: 'peer-rejected', code: (error && error.code) || 'ipc-refused', message: String((error && error.message) || error) });
    });
    this.#server = { endpoint, socketPath };
    return { ok: true, socketPath, generation: this.#generation, pid: process.pid };
  }

  async closeServer() {
    if (this.#server !== null) {
      try { this.#server.endpoint.close(); } catch {}
      this.#server = null;
    }
    for (const channel of this.#channels) { try { channel.destroy(); } catch {} }
    this.#channels.clear();
  }

  #notify(event) {
    for (const channel of this.#subscribers) {
      try { send(channel, { kind: 'event', ...event }); } catch { this.#subscribers.delete(channel); }
    }
  }

  subscribeChannel(channel) { this.#subscribers.add(channel); }

  __enterRequest() { this.#requestCount += 1; }
  __exitRequest() { if (this.#requestCount > 0) this.#requestCount -= 1; }

  __recordPeer(peer) { this.#peers.push({ ...peer, at: nowIso() }); }
  __recordRejection(event) { this.#rejections.push({ ...event, at: nowIso() }); }
  get diagnostics() { return { peers: [...this.#peers], rejections: [...this.#rejections] }; }

  /** Test-only write-failure injection (R4_TEST_HOOKS=1): SQLite query_only. */
  async __testForceReadOnly() {
    if (!this.#testHooksDir) throw new CoreError('invalid-argument', 'test hooks are not enabled for this owner');
    this.#db.exec('PRAGMA query_only = ON');
    return { ok: true, queryOnly: Number(Object.values(this.#db.prepare('PRAGMA query_only').get())[0]) };
  }

  /** Test-only error injection (R4_TEST_HOOKS=1): force SQLITE_FULL on writes. */
  async __testInjectFull(extraPages = 2) {
    if (!this.#testHooksDir) throw new CoreError('invalid-argument', 'test hooks are not enabled for this owner');
    const pageCount = Number(Object.values(this.#db.prepare('PRAGMA page_count').get())[0]);
    this.#db.exec('PRAGMA max_page_count = ' + (pageCount + Number(extraPages)));
    return { ok: true, pageCount, maxPageCount: pageCount + Number(extraPages) };
  }

  async __testSetMaxPageCount(pages) {
    if (!this.#testHooksDir) throw new CoreError('invalid-argument', 'test hooks are not enabled for this owner');
    this.#db.exec('PRAGMA max_page_count = ' + Number(pages));
    const row = this.#db.prepare('PRAGMA max_page_count').get();
    return { ok: true, maxPageCount: Number(Object.values(row)[0]) };
  }

  async dispose({ reason = '' } = {}) {
    if (this.#disposed) return { ok: true, already: true };
    if (this.#disposing !== null) return this.#disposing;
    this.#disposing = (async () => {
      // 1. stop new admissions/requests immediately
      this.#stopping = true;
      // 2. stop accepting new IPC connections
      if (this.#server !== null) { try { this.#server.endpoint.close(); } catch {} this.#server = null; }
      // 3. drain already-admitted legitimate transactions and their responses
      await this.#queue.catch(() => {});
      const drainDeadline = Date.now() + 5000;
      while (this.#requestCount > 0 && Date.now() < drainDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // 4. invalidate runtime state + DB generation (durable), release ownership row
      let dbClosed = false;
      try {
        this.#db.exec('BEGIN IMMEDIATE');
        const state = verifyOwner(this.#profile, this.#db, this);
        const generation = this.#generation + 1;
        this.#db.prepare('UPDATE authority SET owner_id = NULL, generation = ?, lease_id = NULL, lease_pid = NULL, lease_started = NULL, updated_at = ? WHERE id = 1')
          .run(generation, nowIso());
        insertAudit(this.#db, 'dispose', { ownerId: this.#ownerId, generation: this.#generation, nextGeneration: generation, reason });
        this.#db.exec('COMMIT');
        writeRevisionMarker(this.#profile, { revision: state.revision, storeId: this.#profile.storeId, generation, receiptDigest: null });
        this.#generation = generation;
      } catch (error) {
        try { this.#db.exec('ROLLBACK'); } catch {}
        throw error;
      } finally {
        try { this.#db.close(); dbClosed = true; } catch {}
      }
      // 5. invalidate handle + release kernel lease + close channels
      this.#disposed = true;
      this.#subscribers.clear();
      for (const channel of this.#channels) { try { channel.destroy(); } catch {} }
      this.#channels.clear();
      try { await this.#lease.release(); } catch {}
      return { ok: true, disposed: true, generation: this.#generation, dbClosed, reason };
    })();
    try { return await this.#disposing; } finally { this.#disposing = null; }
  }
}

/* ------------------------------------------------------------------ *
 * IPC protocol: hello -> challenge -> attach -> request/response/event
 * ------------------------------------------------------------------ */

const RESERVED_FIELDS = new Set(['token', 'ownerid', 'leaseid', 'generation', 'handle', 'sessionsecret', 'owner', 'secret', 'lease']);

function findReserved(value, depth = 0) {
  if (depth > 3 || value === null || typeof value !== 'object') return null;
  for (const [key, nested] of Object.entries(value)) {
    if (RESERVED_FIELDS.has(key.toLowerCase())) return key;
    const found = findReserved(nested, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function refusal(code, message, detail) {
  return { ok: false, code, message, detail: detail ?? {} };
}

function helloRefusal(owner, frame) {
  const info = owner.info;
  if (frame.v !== PROTOCOL || frame.protocol !== PROTOCOL) return refusal('protocol-mismatch', 'unsupported IPC protocol', { found: frame.v ?? frame.protocol ?? null, expected: PROTOCOL });
  if (frame.role !== 'follower') return refusal('ipc-handshake-failed', 'only follower role may attach', { role: frame.role ?? null });
  if (typeof frame.profileName !== 'string' || frame.profileName !== info.profileName) {
    return refusal('cross-profile-refused', 'the peer requested a different Profile identity', { requested: frame.profileName ?? null, owner: info.profileName });
  }
  if (typeof frame.storeId !== 'string' || frame.storeId !== info.storeId) {
    return refusal('cross-store-refused', 'the peer requested a different store identity', { requested: frame.storeId ?? null, owner: info.storeId });
  }
  if (typeof frame.clientNonce !== 'string' || frame.clientNonce.length < 8 || frame.clientNonce.length > 128) {
    return refusal('ipc-handshake-failed', 'the peer supplied no valid nonce');
  }
  if (!Number.isInteger(frame.pid) || frame.pid <= 0) return refusal('ipc-handshake-failed', 'the peer supplied no PID');
  return null;
}

async function dispatch(owner, conn, frame, requestId) {
  const op = frame.op;
  const args = isObject(frame.args) ? frame.args : {};
  if (op === 'status') return await owner.status();
  if (op === 'projection') return await owner.projection();
  if (op === 'admit') return await owner.admit({ root: String(args.root ?? '') });
  if (op === 'grant-root') {
    return await owner.grantRoot({
      key: args.key, path: args.path, access: args.access, capability: frame.capability, requestId,
      provenance: { source: 'follower', session: conn.session.id.slice(0, 8) },
      actor: { kind: 'follower', id: conn.session.id.slice(0, 12) },
    });
  }
  if (op === 'revoke-root') {
    return await owner.revokeRoot({
      key: args.key, capability: frame.capability, requestId,
      actor: { kind: 'follower', id: conn.session.id.slice(0, 12) },
    });
  }
  if (op === 'set-setting') {
    return await owner.setSetting({
      namespace: args.namespace, key: args.key, value: args.value, capability: frame.capability, requestId,
      actor: { kind: 'follower', id: conn.session.id.slice(0, 12) },
    });
  }
  if (op === 'migrate-legacy-v1') {
    return await owner.migrateLegacyV1({
      legacyPath: args.legacyPath, capability: frame.capability, requestId,
      backupLabel: typeof args.backupLabel === 'string' ? args.backupLabel : 'legacy-v1',
    });
  }
  if (op === 'subscribe') {
    owner.subscribeChannel(conn.channel);
    conn.subscribed = true;
    return { ok: true, subscribed: true, generation: owner.info.generation, storeId: owner.info.storeId };
  }
  if (op === 'bye') return { ok: true, bye: true };
  if (op === 'acquire' || op === 'takeover' || op === 'repair-lock' || op === 'release' || op === 'commit-token') {
    throw new CoreError('follower-cannot-acquire', 'a follower cannot acquire, repair or release authority; only the host lifecycle owns the lease');
  }
  throw new CoreError('unknown-op', 'unsupported follower operation', { op: op ?? null });
}

function attachConnection(owner, channel, _serverSecret) {
  const conn = {
    channel, peer: channel.peer ?? null, session: null, attached: false,
    expecting: 1, subscribed: false, closed: false,
  };
  const close = () => {
    if (conn.closed) return;
    conn.closed = true;
    try { channel.destroy(); } catch {}
  };
  channel.on('close', () => { conn.closed = true; });
  receive(channel, async (frame) => {
    try {
      if (conn.closed) return;
      if (!isObject(frame)) return close();
      if (conn.session === null) {
        if (frame.kind !== 'hello') { send(channel, { kind: 'refusal', ...refusal('ipc-handshake-failed', 'hello is required first') }); return close(); }
        const denied = helloRefusal(owner, frame);
        if (denied !== null) { send(channel, { kind: 'refusal', ...denied }); return close(); }
        conn.session = {
          id: randomToken(16), serverNonce: randomToken(16), clientNonce: frame.clientNonce,
          pid: frame.pid, storeId: frame.storeId, profileName: frame.profileName, peer: conn.peer,
        };
        send(channel, {
          kind: 'challenge', ok: true, sessionId: conn.session.id, serverNonce: conn.session.serverNonce,
          storeId: owner.info.storeId, protocol: PROTOCOL, coreVersion: CORE_VERSION,
        });
        return;
      }
      if (!conn.attached) {
        if (frame.kind !== 'attach' || frame.sessionId !== conn.session.id) {
          send(channel, { kind: 'refusal', ...refusal('ipc-handshake-failed', 'attach is required with the issued session') });
          return close();
        }
        const sharedKey = sha256Hex(stableJson({
          storeId: owner.info.storeId, protocol: PROTOCOL,
          serverNonce: conn.session.serverNonce, clientNonce: conn.session.clientNonce,
        }));
        const expected = hmacHex(sharedKey, ['attach', conn.session.id, conn.session.serverNonce,
          conn.session.clientNonce, conn.session.pid, PROTOCOL].join('|'));
        if (!safeEqual(String(frame.hmac ?? ''), expected)) {
          send(channel, { kind: 'refusal', ...refusal('ipc-handshake-failed', 'the attach proof does not bind this challenge') });
          return close();
        }
        conn.attached = true;
        owner.__recordPeer({ uid: conn.peer ? conn.peer.uid : null, pid: conn.peer ? conn.peer.pid : null,
          helloPid: conn.session.pid, sessionId: conn.session.id, storeId: owner.info.storeId, generation: owner.info.generation });
        send(channel, {
          kind: 'attached', ok: true, sessionId: conn.session.id, generation: owner.info.generation,
          storeId: owner.info.storeId, protocol: PROTOCOL,
        });
        return;
      }
      if (frame.sessionId !== conn.session.id) {
        send(channel, { kind: 'refusal', ...refusal('ipc-protocol-violation', 'wrong session for this channel') });
        return close();
      }
      if (frame.kind === 'bye') {
        send(channel, { kind: 'response', requestId: frame.requestId ?? null, ok: true, bye: true });
        return close();
      }
      if (frame.kind !== 'request') {
        send(channel, { kind: 'refusal', ...refusal('ipc-protocol-violation', 'expected a request frame') });
        return close();
      }
      if (Number(frame.seq) !== conn.expecting) {
        send(channel, { kind: 'refusal', ...refusal('ipc-protocol-violation', 'out-of-order frame sequence', { expected: conn.expecting, found: frame.seq ?? null }) });
        return close();
      }
      conn.expecting += 1;
      const reserved = findReserved(frame);
      if (reserved !== null) {
        send(channel, { kind: 'response', requestId: frame.requestId ?? null, ...refusal('reserved-field-refused', 'the peer attempted to inject a reserved authority field: ' + reserved) });
        return;
      }
      const requestId = typeof frame.requestId === 'string' && frame.requestId.length > 0 ? frame.requestId : randomId();
      owner.__enterRequest();
      let result;
      try {
        result = await dispatch(owner, conn, frame, requestId);
      } catch (error) {
        result = toRefusal(error);
      } finally {
        try { send(channel, { kind: 'response', requestId, ...result }); } finally { owner.__exitRequest(); }
      }
    } catch (error) {
      try { send(channel, { kind: 'refusal', ...refusal('ipc-protocol-violation', String((error && error.message) || error)) }); } catch {}
      close();
    }
  });
}

/**
 * Provision a Profile-specific authority database. Host lifecycle only, gated
 * by the identity transaction: there is no way to provision authority for an
 * unregistered or copied Profile.
 */
export async function provisionAuthority(ctx) {
  const profile = openProfile(ctx);
  const paths = profile.paths;
  if (existsSync(paths.authorityDb)) throw new CoreError('already-initialized', 'the authority database already exists');
  ensureSecureDir(paths.authorityDir);
  ensureSecureDir(paths.migrationsDir);
  createProtectedFile(paths.authorityDb);
  const lease = await AuthorityLease.acquire(paths.lease);
  let db;
  try {
    const lockId = fileIdentity(paths.lease);
    db = openDb(paths.authorityDb, { create: true, busyMs: 1000 });
    db.exec('BEGIN IMMEDIATE');
    createSchema(db);
    const dbFile = fileIdentity(paths.authorityDb);
    const directory = profile.binding;
    writeMeta(db, 'schema_version', AUTHORITY_SCHEMA);
    writeMeta(db, 'core_version', CORE_VERSION);
    writeMeta(db, 'protocol', PROTOCOL);
    writeMeta(db, 'store_id', profile.storeId);
    writeMeta(db, 'dir_dev', directory.dev);
    writeMeta(db, 'dir_ino', directory.ino);
    writeMeta(db, 'db_dev', dbFile.dev);
    writeMeta(db, 'db_ino', dbFile.ino);
    writeMeta(db, 'revision', 0);
    writeMeta(db, 'created_at', nowIso());
    db.prepare(`INSERT INTO authority (id, store_id, generation, owner_id, lease_id, lease_pid, lease_started, lease_dev, lease_ino, protocol, updated_at)
      VALUES (1, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?, ?)`)
      .run(profile.storeId, lockId.dev, lockId.ino, PROTOCOL, nowIso());
    insertAudit(db, 'init', { storeId: profile.storeId, protocol: PROTOCOL, coreVersion: CORE_VERSION });
    db.exec('COMMIT');
    writeRevisionMarker(profile, { revision: 0, storeId: profile.storeId, receiptDigest: 'init', generation: 0 });
    try { chmodSync(markerPath(paths), 0o600); } catch {}
    const modes = verifyStoreFiles({ db: paths.authorityDb });
    assertSecureFile(markerPath(paths), { exactMode: 0o600 });
    return { ok: true, storeId: profile.storeId, db: paths.authorityDb, protocol: PROTOCOL, schema: AUTHORITY_SCHEMA, revision: 0, modes };
  } catch (error) {
    try { if (db) db.close(); } catch {}
    const mapped = mapDbError(error);
    if (mapped) throw mapped;
    throw error;
  } finally { await lease.release(); }
}

/* ------------------------------------------------------------------ *
 * Owner open / repair / read-only projection
 * ------------------------------------------------------------------ */

export async function openOwner(ctx, { ownerId = 'owner-' + process.pid, busyMs = 250, testHooksDir = null } = {}) {
  const profile = openProfile(ctx);
  // A genuinely absent authority store is "authority-missing" (first-class
  // fail-closed verdict); directory/file mode violations are "store-dir-unsafe"/
  // "store-file-unsafe". Check absence first so the two are distinguishable.
  if (!fileExists(profile.paths.authorityDb)) {
    throw new CoreError('authority-missing', 'no authority database exists for this Profile; host provisioning is required');
  }
  assertSecureDir(profile.paths.authorityDir);
  assertSecureDir(profile.paths.migrationsDir);
  const lease = await AuthorityLease.acquire(profile.paths.lease);
  let db;
  try {
    db = openDb(profile.paths.authorityDb, { busyMs });
    const fileModes = verifyStoreFiles({ db: profile.paths.authorityDb });
    db.exec('BEGIN IMMEDIATE');
    const state = verifyStore(profile, db);
    const quick = db.prepare('PRAGMA quick_check').get();
    const quickValue = quick ? Object.values(quick)[0] : null;
    assert(quickValue === 'ok', 'authority-corrupt', 'the authority database failed its integrity check', { integrity: quickValue });
    const held = lease.liveIdentity();
    const pathId = fileIdentity(profile.paths.lease);
    assert(held.dev === pathId.dev && held.ino === pathId.ino, 'lock-replaced', 'the lease path is not the inode this process holds');
    assert(Number(state.row.lease_dev) === held.dev && Number(state.row.lease_ino) === held.ino, 'lock-replaced',
      'the database records a different lease inode than this process holds',
      { recorded: { dev: Number(state.row.lease_dev), ino: Number(state.row.lease_ino) }, held });
    if (state.row.owner_id !== null) {
      const previousPid = state.row.lease_pid === null ? null : Number(state.row.lease_pid);
      if (previousPid !== null && previousPid !== process.pid && pidAlive(previousPid)) {
        throw new CoreError('owner-stale-live-pid', 'a previous owner process is still alive; refusing to create a second authority', { previousPid });
      }
      insertAudit(db, 'takeover', { previousOwner: state.row.owner_id, previousPid, previousGeneration: Number(state.row.generation) });
    }
    const generation = Number(state.row.generation) + 1;
    const leaseId = randomToken(16);
    db.prepare(`UPDATE authority SET owner_id = ?, generation = ?, lease_id = ?, lease_pid = ?, lease_started = ?,
      lease_dev = ?, lease_ino = ?, protocol = ?, updated_at = ? WHERE id = 1`)
      .run(ownerId, generation, leaseId, process.pid, nowIso(), held.dev, held.ino, PROTOCOL, nowIso());
    insertAudit(db, 'acquire', { ownerId, generation, leaseId, pid: process.pid });
    db.exec('COMMIT');
    if (state.marker.revision < state.revision) {
      writeRevisionMarker(profile, { revision: state.revision, storeId: profile.storeId, generation, receiptDigest: 'marker-repair' });
    }
    // A migration that committed but crashed before removing its pending marker
    // must not block admission forever: the committed migrations row is proof.
    if (readPendingMigration(profile.paths) !== null) {
      const migrated = db.prepare("SELECT status, detail FROM migrations WHERE name = 'legacy-v1'").get();
      if (migrated !== undefined && migrated.status === 'done') removeFile(pendingMigrationMarker(profile.paths));
    }
    const walIdentity = statSidecar(profile.paths, '-wal');
    const shmIdentity = statSidecar(profile.paths, '-shm');
    assert(walIdentity !== null && shmIdentity !== null, 'wal-missing', 'the WAL/SHM sidecars are missing after owner acquisition');
    return new Owner({
      profile, db, lease, generation, leaseId, ownerId, revision: state.revision,
      walIdentity, shmIdentity, testHooksDir, fileModes,
    });
  } catch (error) {
    try { if (db) db.exec('ROLLBACK'); } catch {}
    try { if (db) db.close(); } catch {}
    try { await lease.release(); } catch {}
    const mapped = mapDbError(error);
    if (mapped) throw mapped;
    throw error;
  }
}

/**
 * Read-only display snapshot. It is explicitly display-only: consumers must not
 * use it to authorise a new operation, and it never carries a live handle.
 */
export function projectionSnapshot(ctx) {
  const profile = openProfile(ctx);
  if (!fileExists(profile.paths.authorityDb)) throw new CoreError('authority-missing', 'no authority database exists for this Profile');
  const db = openDb(profile.paths.authorityDb, { readonly: true, busyMs: 500 });
  try {
    const state = verifyStore(profile, db);
    const rows = db.prepare('SELECT scope, key, value, revision FROM projection ORDER BY scope, key').all();
    return {
      ok: true, displayOnly: true, authorityLive: false, storeId: profile.storeId,
      generation: Number(state.row.generation), ownerId: state.row.owner_id, revision: state.revision,
      marker: state.marker, schema: AUTHORITY_SCHEMA, protocol: PROTOCOL,
      entries: Object.fromEntries(rows.map((row) => [row.scope + ':' + row.key, { value: JSON.parse(row.value), revision: row.revision }])),
    };
  } finally { db.close(); }
}

/**
 * FR-03: open the LATEST committed source authority for a fork commit and hold
 * a serialization point (BEGIN IMMEDIATE) until the caller closes it. This is
 * how commitFork revalidates against live source authorization instead of the
 * planning-time snapshot: no revoke/downgrade can commit between the read and
 * the target DB commit, so the target can never inherit a grant that was not
 * valid at the serialization point.
 */
export function openLatestAuthorityForFork(profile, { busyMs = 2000 } = {}) {
  const db = openDb(profile.paths.authorityDb, { busyMs });
  verifyStoreFiles({ db: profile.paths.authorityDb }, { allowMissingSidecars: true });
  try {
    db.exec('BEGIN IMMEDIATE');
    const state = verifyStore(profile, db);
    const grants = db.prepare('SELECT key, access, canonical_path, dev, ino, provenance FROM grants ORDER BY key').all();
    const authorityRow = readAuthorityRow(db);
    assert(authorityRow !== null, 'authority-missing', 'the source authority row is missing');
    return {
      ok: true,
      storeId: profile.storeId,
      revision: state.revision,
      generation: Number(authorityRow.generation),
      grants,
      close({ commit = false } = {}) {
        try { db.exec(commit ? 'COMMIT' : 'ROLLBACK'); } catch {}
        try { db.close(); } catch {}
      },
    };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    try { db.close(); } catch {}
    const mapped = mapDbError(error);
    if (mapped) throw mapped;
    throw error;
  }
}

/**
 * Crash repair of a replaced lease path. Explicit confirmation required. Repair
 * never re-authorizes while a recorded owner process can still operate: the old
 * PID must be dead, otherwise the refusal is repair-refused.
 */
export async function repairLock(ctx, { confirmToken, mode = 'crash', busyMs = 1000 } = {}) {
  const profile = openProfile(ctx);
  const repairPlanDigest = digestOf({ op: 'repair-lock', storeId: profile.storeId, mode });
  const capabilityRecord = requireCapability(ctx.home, confirmToken, {
    op: 'repair-lock', storeId: profile.storeId, profileName: ctx.profileName, planDigest: repairPlanDigest,
  });
  if (!fileExists(profile.paths.authorityDb)) throw new CoreError('authority-missing', 'no authority database exists for this Profile');
  const lease = await AuthorityLease.acquire(profile.paths.lease);
  let db;
  try {
    db = openDb(profile.paths.authorityDb, { busyMs });
    db.exec('BEGIN IMMEDIATE');
    const state = verifyStore(profile, db);
    if (capabilityRecord.oneShot) {
      consumeCapabilityInTransaction(db, {
        tokenDigest: capabilityRecord.tokenDigest, op: 'repair-lock', planDigest: repairPlanDigest, kind: capabilityRecord.kind,
      });
    }
    const held = lease.liveIdentity();
    const pathId = fileIdentity(profile.paths.lease);
    assert(held.dev === pathId.dev && held.ino === pathId.ino, 'lock-replaced', 'the lease path is not the inode this process holds');
    const previousOwnerPid = state.row.lease_pid === null ? null : Number(state.row.lease_pid);
    if (state.row.owner_id !== null && previousOwnerPid !== null && pidAlive(previousOwnerPid)) {
      throw new CoreError('repair-refused',
        'a recorded owner process is still alive; repair would create two valid authorities', { previousOwnerPid });
    }
    const generation = Number(state.row.generation) + 1;
    db.prepare(`UPDATE authority SET owner_id = NULL, generation = ?, lease_id = NULL, lease_pid = NULL, lease_started = NULL,
      lease_dev = ?, lease_ino = ?, protocol = ?, updated_at = ? WHERE id = 1`)
      .run(generation, held.dev, held.ino, PROTOCOL, nowIso());
    insertAudit(db, 'repair-lock', { mode, generation, held, previousOwnerPid });
    db.exec('COMMIT');
    writeRevisionMarker(profile, { revision: state.revision, storeId: profile.storeId, generation, receiptDigest: 'repair-lock' });
    return { ok: true, generation, mode, previousOwnerPid, lease: held };
  } catch (error) {
    try { if (db) db.exec('ROLLBACK'); } catch {}
    const mapped = mapDbError(error);
    if (mapped) throw mapped;
    throw error;
  } finally {
    try { if (db) db.close(); } catch {}
    await lease.release();
  }
}

/* ------------------------------------------------------------------ *
 * Follower client (authenticated IPC only; never a DB handle)
 * ------------------------------------------------------------------ */



export class Follower {
  #channel; #sessionId; #storeId; #timeoutMs; #seq = 1; #pending = new Map();
  #events = new Set(); #closeListeners = new Set(); #closed = false; #generation;

  constructor({ channel, sessionId, storeId, generation, timeoutMs }) {
    this.#channel = channel;
    this.#sessionId = sessionId;
    this.#storeId = storeId;
    this.#generation = generation;
    this.#timeoutMs = timeoutMs ?? 4000;
    receive(channel, (frame) => {
      if (!isObject(frame)) return;
      if (frame.kind === 'event') {
        for (const listener of this.#events) { try { listener(frame); } catch {} }
        return;
      }
      if (frame.kind === 'response' && typeof frame.requestId === 'string') {
        const pending = this.#pending.get(frame.requestId);
        if (pending !== undefined) {
          this.#pending.delete(frame.requestId);
          pending.resolve(frame);
        }
        return;
      }
      if (frame.kind === 'refusal') {
        const error = new CoreError(frame.code ?? 'ipc-refused', frame.message ?? 'IPC refused', frame.detail ?? {});
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
        return;
      }
    });
    channel.on('close', () => {
      this.#closed = true;
      for (const pending of this.#pending.values()) {
        pending.reject(new CoreError('authority-unavailable', 'the owner IPC connection closed'));
      }
      this.#pending.clear();
      for (const listener of this.#closeListeners) { try { listener(); } catch {} }
      this.#closeListeners.clear();
    });
  }

  get info() { return { storeId: this.#storeId, sessionId: this.#sessionId, generation: this.#generation, closed: this.#closed }; }

  async request(op, args = {}, { capability = null, timeoutMs, requestId } = {}) {
    if (this.#closed) throw new CoreError('authority-unavailable', 'the owner IPC connection is closed');
    const id = typeof requestId === 'string' && requestId.length > 0 ? requestId : randomId();
    const seq = this.#seq;
    this.#seq += 1;
    const bound = timeoutMs ?? this.#timeoutMs;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CoreError('authority-unresponsive', 'the owner did not respond within the bound (no TTL takeover)'));
      }, bound);
      this.#pending.set(id, {
        resolve: (frame) => {
          clearTimeout(timer);
          // A refusal is a refusal, not a successful value. The owner encodes
          // use-case errors as {ok:false,code}; surface them as CoreErrors so a
          // follower cannot mistake a denied mutation for a committed one.
          if (frame?.ok === false) reject(new CoreError(String(frame.code ?? 'ipc-refused'), String(frame.message ?? 'the owner refused the request'), frame.detail ?? {}));
          else resolve(frame);
        },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      send(this.#channel, { kind: 'request', sessionId: this.#sessionId, seq, requestId: id, op, args, capability });
    });
  }

  onEvent(listener) { this.#events.add(listener); return () => this.#events.delete(listener); }

  /** Observe an owner/channel close; used to withdraw enforcement before a poll. */
  onClose(listener) {
    if (typeof listener !== 'function') return () => {};
    if (this.#closed) { queueMicrotask(listener); return () => {}; }
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  async subscribe() { return await this.request('subscribe', {}); }

  async close() {
    try { await this.request('bye', {}, { timeoutMs: 300 }); } catch {}
    try { this.#channel.destroy(); } catch {}
    this.#closed = true;
  }
}

export async function connectFollower({ ctx, socketPath, policy, timeoutMs = 4000 }) {
  const profile = openProfile(ctx);
  const storeId = profile.storeId;
  const channel = await connectNative(socketPath, policy);
  const clientNonce = randomToken(16);
  let route = null;
  receive(channel, (frame) => { if (route !== null) { const next = route; route = null; next(frame); } });
  const awaitFrame = (ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { route = null; reject(new CoreError('authority-unresponsive', 'the owner endpoint did not complete the handshake')); }, ms);
    route = (frame) => { clearTimeout(timer); resolve(frame); };
  });
  try {
    send(channel, {
      kind: 'hello', v: PROTOCOL, protocol: PROTOCOL, role: 'follower',
      profileName: ctx.profileName, storeId, clientNonce, pid: process.pid, coreVersion: CORE_VERSION,
    });
    const challenge = await awaitFrame(timeoutMs);
    if (challenge.kind === 'refusal' || challenge.ok === false) {
      throw new CoreError(challenge.code ?? 'ipc-handshake-failed', challenge.message ?? 'the owner refused the handshake', challenge.detail ?? {});
    }
    if (challenge.kind !== 'challenge') throw new CoreError('ipc-handshake-failed', 'unexpected handshake frame');
    const sharedKey = sha256Hex(stableJson({ storeId, protocol: PROTOCOL, serverNonce: challenge.serverNonce, clientNonce }));
    const hmac = hmacHex(sharedKey, ['attach', challenge.sessionId, challenge.serverNonce, clientNonce, process.pid, PROTOCOL].join('|'));
    send(channel, { kind: 'attach', sessionId: challenge.sessionId, hmac });
    const attached = await awaitFrame(timeoutMs);
    if (attached.kind === 'refusal' || attached.ok === false) {
      throw new CoreError(attached.code ?? 'ipc-handshake-failed', attached.message ?? 'the owner refused the attach proof', attached.detail ?? {});
    }
    if (attached.kind !== 'attached') throw new CoreError('ipc-handshake-failed', 'unexpected attach response');
    const follower = new Follower({ channel, sessionId: attached.sessionId, storeId, generation: attached.generation, timeoutMs });
    return follower;
  } catch (error) {
    try { channel.destroy(); } catch {}
    throw error;
  }
}

/* ------------------------------------------------------------------ *
 * Public facade (stable API consumed by SP-26/SP-28): every entry point
 * takes a real Owner handle; tokens/DB rows are never authority.
 * ------------------------------------------------------------------ */

export function assertOwnerHandle(handle, method = 'operation') {
  return assertLiveHandle(handle, method);
}

export async function grantRoot(handle, args) {
  assertLiveHandle(handle, 'grant-root');
  return await handle.grantRoot(args);
}
export async function revokeRoot(handle, args) {
  assertLiveHandle(handle, 'revoke-root');
  return await handle.revokeRoot(args);
}
export async function setSetting(handle, args) {
  assertLiveHandle(handle, 'set-setting');
  return await handle.setSetting(args);
}
export async function admit(handle, args) {
  assertLiveHandle(handle, 'admit');
  return await handle.admit(args);
}
export async function status(handle) {
  assertLiveHandle(handle, 'status');
  return await handle.status();
}
export async function disposeOwner(handle, options) {
  assertLiveHandle(handle, 'dispose');
  return await handle.dispose(options);
}
export async function snapshotAuthority(handle, outPath) {
  assertLiveHandle(handle, 'snapshot');
  return await handle.snapshot(outPath);
}
export function isInlineOwner(handle) {
  return Boolean(handle && typeof handle === 'object' && HANDLES.has(handle) && handle.pid === process.pid);
}


/**
 * Stored access -> effective access for one standing session.
 *
 * `inherit` is a policy reference, not a third permission bit: an Enhanced
 * session resolves it from the session's own mode; Native maps it to
 * read-write under its sandbox/tool cap. Unknown input fails closed to
 * read-only.
 */
export function effectiveGrantAccess(access, sessionMode) {
  if (access === 'read-only') return 'read-only';
  if (access === 'read-write') return 'read-write';
  if (access === 'inherit') return sessionMode === 'read-only' ? 'read-only' : 'read-write';
  return 'read-only';
}

function normalizeLegacyV1(legacy) {
  const entries = new Map();
  // Historical global shape (Round 3/4 v1 fixtures).
  const roots = legacy && typeof legacy === 'object' && legacy.roots && typeof legacy.roots === 'object' ? legacy.roots : {};
  for (const [key, value] of Object.entries(roots)) {
    const path = typeof value === 'string' ? value : (value && typeof value === 'object' ? value.path : null);
    const access = value && typeof value === 'object' && value.access ? value.access : 'read-write';
    if (typeof path === 'string' && path !== '') entries.set(key, { key, path, access: access === 'inherit' || access === 'read-only' ? access : 'read-write' });
  }
  const grants = legacy && typeof legacy === 'object' && legacy.grants && typeof legacy.grants === 'object' ? legacy.grants : {};
  for (const [key, value] of Object.entries(grants)) {
    if (entries.has(key)) continue;
    const path = value && typeof value === 'object' ? value.path ?? value.canonicalPath : null;
    if (typeof path === 'string' && path !== '') entries.set(key, { key, path, access: value.access === 'inherit' || value.access === 'read-only' ? value.access : 'read-write' });
  }
  // The real AS-IS Registry document: $DSH_HOME/storages/multi_root_workspace.json
  // { tables: { roots: { [primarySpelling]: { roots: PersistedRoot[] } } } }
  const tables = legacy && typeof legacy === 'object' ? legacy.tables ?? legacy.document?.tables : null;
  const persisted = tables && typeof tables === 'object' && tables.roots && typeof tables.roots === 'object' ? tables.roots : {};
  for (const [primary, record] of Object.entries(persisted)) {
    const list = record && typeof record === 'object' && Array.isArray(record.roots) ? record.roots : [];
    for (const item of list) {
      if (item === null || typeof item !== 'object') continue;
      const grantFields = ['recordedPath', 'readOnlyRecordedPath', 'readWriteRecordedPath'].filter(key => typeof item[key] === 'string' && item[key] !== '');
      // Historical invalid records (no grant or multiple grants) never gain
      // authority during migration; the old registry already withheld them.
      if (grantFields.length !== 1) continue;
      const field = grantFields[0];
      const path = item[field];
      // A stable, human-readable key that cannot collide with another primary.
      const key = 'legacy-' + sha256Hex(primary + ':' + String(item.id ?? path)).slice(0, 20);
      if (entries.has(key)) continue;
      entries.set(key, {
        key, path,
        // recordedPath (inherit) follows the standing session in the old
        // contract; the fixed Core grant cannot express that. The explicit
        // migration preview marks it `read-write`, which the user confirms.
        access: field === 'readOnlyRecordedPath' ? 'read-only' : field === 'recordedPath' ? 'inherit' : 'read-write',
        primary, sourceId: item.id ?? null, sourceField: field,
      });
    }
  }
  return [...entries.values()];
}

/**
 * Read-only migration preview used by the management plane to mint a
 * plan-bound capability. It performs no write and no store access.
 */
export function previewLegacyMigration(legacyPath) {
  if (!fileExists(legacyPath)) throw new CoreError('legacy-source-missing', 'the legacy source does not exist', { legacyPath });
  const bytes = readFileSync(legacyPath);
  const sourceHash = sha256Hex(bytes);
  let legacy;
  try { legacy = JSON.parse(bytes.toString('utf8')); } catch { throw new CoreError('legacy-source-invalid', 'the legacy source is not valid JSON'); }
  const entries = normalizeLegacyV1(legacy);
  return {
    sourceHash,
    entries,
    planDigest: digestOf({ op: 'migrate-legacy-v1', sourceHash, entries: entries.length }),
  };
}

/** Consistent snapshot of a Profile authority DB (source for fork). */
export async function snapshotProfileAuthority(profile, outPath) {
  if (!fileExists(profile.paths.authorityDb)) throw new CoreError('authority-missing', 'no authority database exists for this Profile');
  const db = openDb(profile.paths.authorityDb, { readonly: true, busyMs: 1000 });
  try {
    const state = verifyStore(profile, db);
    const integrity = Object.values(db.prepare('PRAGMA integrity_check').get())[0];
    if (fileExists(outPath)) removeFile(outPath);
    // FR-01: pre-create the backup target 0600 so the backup never exists with
    // an ambient-umask mode, then verify it.
    createProtectedFile(outPath);
    const previousUmask = process.umask(0o077);
    try { await backup(db, outPath); } finally { process.umask(previousUmask); }
    assertSecureFile(outPath, { exactMode: 0o600 });
    return {
      ok: true, outPath, integrity, revision: state.revision,
      generation: Number(state.row.generation), storeId: profile.storeId,
      digest: sha256Hex(readFileSync(outPath)),
    };
  } finally { db.close(); }
}

