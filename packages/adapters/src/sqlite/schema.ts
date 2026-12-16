/**
 * Frozen SQLite schema, application identifiers and DDL fingerprints for the
 * Authority storage adapter.
 *
 * The table statements below are the frozen S6-2 storage layout. Identity
 * storage holds only coordination bindings and monotonic high-water marks; the
 * per-Store registry holds the single authorization source of truth. Opening
 * compares the persisted SQLite header, compatibility vector and full
 * `sqlite_master` SQL text against these expectations.
 */

import { DatabaseSync } from 'node:sqlite'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Hash, U64 } from '@dsh-plugin-multi-root-workspace/domain'

/** File name of the per-Store registry database inside `directory`. */
export const SQLITE_REGISTRY_FILE = 'registry.sqlite'

/** File name of the device-local identity index inside `identityDirectory`. */
export const SQLITE_IDENTITY_FILE = 'identity.sqlite'

/** SQLite `application_id` written into every registry database. */
export const SQLITE_REGISTRY_APPLICATION_ID = 0x4d525731

/** SQLite `application_id` written into the identity index database. */
export const SQLITE_IDENTITY_APPLICATION_ID = 0x4d525732

/** SQLite `user_version` written into both database files. */
export const SQLITE_SCHEMA_VERSION = 1

/** Authorization semantics generation accepted by this adapter. */
export const SQLITE_SEMANTICS_VERSION = 1

/** Authority protocol generation accepted by this adapter (mrw-authority/2). */
export const SQLITE_PROTOCOL_VERSION = 2

/** Activation contract generation accepted by this adapter. */
export const SQLITE_ACTIVATION_VERSION = 1

/** Compatibility vector compared on open; unknown higher values fail closed. */
export const SQLITE_COMPAT_VECTOR = {
  semantics: SQLITE_SEMANTICS_VERSION,
  protocol: SQLITE_PROTOCOL_VERSION,
  activation: SQLITE_ACTIVATION_VERSION,
} as const

/** Compatibility vector in canonical U64 wire form. */
export const SQLITE_COMPAT_VECTOR_U64: Readonly<{
  semantics: U64
  protocol: U64
  activation: U64
}> = {
  semantics: '1' as U64,
  protocol: '2' as U64,
  activation: '1' as U64,
}

/** SHA-256 of the empty byte string; the initial high-water receipt digest. */
export const SQLITE_EMPTY_RECEIPT_DIGEST: Hash = sha256Hex('')

/** Nonce stored in a freshly created Store before the first recovery. */
export const SQLITE_INITIAL_LEASE_NONCE: Hash = '0'.repeat(64) as Hash

/** Initial Store binding epoch; matches the first Profile binding epoch. */
export const SQLITE_INITIAL_BINDING_EPOCH: U64 = '1' as U64

/** Frozen registry DDL statements in dependency order. */
export const SQLITE_REGISTRY_DDL: readonly string[] = [
  `CREATE TABLE meta(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), s TEXT NOT NULL UNIQUE,
 gen INTEGER NOT NULL CHECK(gen>=0), rev INTEGER NOT NULL CHECK(rev>=0),
 owner_instance TEXT NOT NULL, lease_nonce BLOB NOT NULL,
 binding_epoch INTEGER NOT NULL, semantics INTEGER NOT NULL,
 protocol INTEGER NOT NULL, activation INTEGER NOT NULL,
 phase TEXT NOT NULL CHECK(phase IN ('pending','live','retired','quarantine'))
) STRICT`,
  `CREATE TABLE host_run(
 run TEXT PRIMARY KEY, process_instance BLOB NOT NULL, install BLOB NOT NULL,
 binding_epoch INTEGER NOT NULL, last_gen INTEGER NOT NULL, domains BLOB NOT NULL,
 version INTEGER NOT NULL CHECK(version>0), binding_digest BLOB,
 phase TEXT NOT NULL CHECK(phase IN ('held','admitted','uncertain','draining','retired')),
 retirement_proof BLOB,
 CHECK((phase='retired')=(retirement_proof IS NOT NULL)),
 CHECK(phase<>'admitted' OR binding_digest IS NOT NULL)
) STRICT`,
  `CREATE TABLE workspace(
 s TEXT NOT NULL REFERENCES meta(s), p BLOB NOT NULL,
 legacy_checked INTEGER NOT NULL CHECK(legacy_checked IN (0,1)),
 PRIMARY KEY(s,p)
) STRICT`,
  `CREATE TABLE root(
 r TEXT PRIMARY KEY, physical BLOB, proof_kind TEXT NOT NULL,
 CHECK((proof_kind='legacy')=(physical IS NULL))
) STRICT`,
  `CREATE TABLE member(
 s TEXT NOT NULL,p BLOB NOT NULL,m TEXT NOT NULL,r TEXT NOT NULL REFERENCES root,
 spelling BLOB NOT NULL, alias TEXT, alias_id TEXT, position INTEGER NOT NULL,
 added_at TEXT NOT NULL, skills INTEGER NOT NULL CHECK(skills IN (0,1)),
 PRIMARY KEY(s,p,m), UNIQUE(s,p,r), UNIQUE(s,p,alias_id),
 FOREIGN KEY(s,p) REFERENCES workspace(s,p)
) STRICT`,
  'CREATE INDEX by_root ON member(r)',
  `CREATE TABLE access_grant(
 s TEXT NOT NULL,p BLOB NOT NULL,m TEXT NOT NULL,canonical BLOB NOT NULL,
 access TEXT NOT NULL CHECK(access IN ('inherit','read-only','read-write')),
 incarnation TEXT NOT NULL UNIQUE, PRIMARY KEY(s,p,m),
 FOREIGN KEY(s,p,m) REFERENCES member(s,p,m) ON DELETE CASCADE
) STRICT`,
  `CREATE TABLE remote_grant(
 s TEXT NOT NULL,p BLOB NOT NULL,env TEXT NOT NULL,rid TEXT NOT NULL,
 digest BLOB NOT NULL,incarnation TEXT NOT NULL UNIQUE,target BLOB NOT NULL,
 actions BLOB NOT NULL,state TEXT NOT NULL CHECK(state IN ('registered','withheld','revoked')),
 PRIMARY KEY(s,p,env,rid),FOREIGN KEY(s,p) REFERENCES workspace(s,p)
) STRICT`,
  `CREATE TABLE commits(
 rev INTEGER PRIMARY KEY,gen INTEGER NOT NULL,request TEXT NOT NULL UNIQUE,
 actor TEXT NOT NULL,plan BLOB NOT NULL,kind TEXT NOT NULL,scope_digest BLOB NOT NULL,
 UNIQUE(request,rev)
) STRICT`,
  `CREATE TABLE consumption(
 nonce BLOB PRIMARY KEY, request TEXT NOT NULL UNIQUE REFERENCES commits(request),
 capability_digest BLOB NOT NULL
) STRICT`,
  `CREATE TABLE receipt(
 id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, rev INTEGER NOT NULL UNIQUE,
 result_digest BLOB NOT NULL, summary BLOB NOT NULL,
 FOREIGN KEY(request,rev) REFERENCES commits(request,rev)
) STRICT`,
  `CREATE TABLE migration(
 op TEXT PRIMARY KEY,source_digest BLOB NOT NULL,source_rev INTEGER,
 stage TEXT NOT NULL CHECK(stage IN ('pending','imported','sealed','conflict')),
 cursor BLOB, evidence_digest BLOB
) STRICT`,
  `CREATE TABLE export_decision(
 op TEXT PRIMARY KEY, dest TEXT NOT NULL UNIQUE, source_rev INTEGER NOT NULL,
 request TEXT NOT NULL UNIQUE REFERENCES commits(request),
 selection BLOB NOT NULL, payload_digest BLOB NOT NULL
) STRICT`,
]

/** Frozen identity index DDL: the binding table plus the high-water extension. */
export const SQLITE_IDENTITY_DDL: readonly string[] = [
  `CREATE TABLE binding(
 profile TEXT PRIMARY KEY, locator BLOB NOT NULL UNIQUE,
 anchor BLOB NOT NULL UNIQUE, store TEXT NOT NULL UNIQUE,
 epoch INTEGER NOT NULL CHECK(epoch>0),
 phase TEXT NOT NULL CHECK(phase IN ('reserved','active','rebinding','retired')),
 source_store TEXT, operation TEXT UNIQUE
) STRICT`,
  `CREATE TABLE high_water(
 store TEXT PRIMARY KEY, gen INTEGER NOT NULL CHECK(gen>=0), rev INTEGER NOT NULL CHECK(rev>=0),
 receipt_digest BLOB NOT NULL
) STRICT`,
]

/** One row of `sqlite_master` included in the DDL fingerprint. */
export type SqliteSchemaRow = Readonly<{
  type: string
  name: string
  tblName: string
  sql: string | null
}>

function expectText(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`sqlite_master column ${field} is not text`)
  return value
}

function expectNullableText(value: unknown, field: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string') throw new Error(`sqlite_master column ${field} is not text or null`)
  return value
}

/**
 * Read the schema rows that participate in the DDL fingerprint. SQLite-owned
 * entries (`sqlite_autoindex_*`, `sqlite_sequence`) are excluded.
 * @param db Open SQLite connection.
 * @returns Schema rows ordered by `type`, `name`.
 */
export function readSchemaRows(db: DatabaseSync): readonly SqliteSchemaRow[] {
  const rows = db
    .prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`)
    .all()
  return rows.map(row => ({
    type: expectText(row['type'], 'type'),
    name: expectText(row['name'], 'name'),
    tblName: expectText(row['tbl_name'], 'tbl_name'),
    sql: expectNullableText(row['sql'], 'sql'),
  }))
}

/**
 * Compute the canonical fingerprint of a set of schema rows.
 * @param rows Schema rows in fingerprint order.
 * @returns Lowercase SHA-256 of the canonical JSON rows.
 */
export function fingerprintSchemaRows(rows: readonly SqliteSchemaRow[]): Hash {
  return sha256Hex(canonicalJson(rows))
}

function expectedSchemaRows(statements: readonly string[]): readonly SqliteSchemaRow[] {
  const db = new DatabaseSync(':memory:')
  try {
    for (const statement of statements) db.exec(statement)
    return readSchemaRows(db)
  } finally {
    db.close()
  }
}

/** Expected registry schema rows, derived from the frozen DDL through SQLite itself. */
export const SQLITE_REGISTRY_SCHEMA_ROWS: readonly SqliteSchemaRow[] = expectedSchemaRows(SQLITE_REGISTRY_DDL)

/** Expected identity schema rows, derived from the frozen DDL through SQLite itself. */
export const SQLITE_IDENTITY_SCHEMA_ROWS: readonly SqliteSchemaRow[] = expectedSchemaRows(SQLITE_IDENTITY_DDL)

/** Frozen DDL fingerprint of `registry.sqlite`. */
export const SQLITE_REGISTRY_DDL_FINGERPRINT: Hash = fingerprintSchemaRows(SQLITE_REGISTRY_SCHEMA_ROWS)

/** Frozen DDL fingerprint of `identity.sqlite`. */
export const SQLITE_IDENTITY_DDL_FINGERPRINT: Hash = fingerprintSchemaRows(SQLITE_IDENTITY_SCHEMA_ROWS)

/** Registry table names in schema order, for diagnostics and open checks. */
export const SQLITE_REGISTRY_TABLES: readonly string[] = SQLITE_REGISTRY_SCHEMA_ROWS
  .filter(row => row.type === 'table')
  .map(row => row.name)

/** Identity table names in schema order, for diagnostics and open checks. */
export const SQLITE_IDENTITY_TABLES: readonly string[] = SQLITE_IDENTITY_SCHEMA_ROWS
  .filter(row => row.type === 'table')
  .map(row => row.name)
