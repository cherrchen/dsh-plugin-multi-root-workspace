/**
 * Device-local identity index and shared private-file SQLite opening helpers.
 *
 * The identity database holds only Profile bindings and monotonic rollback
 * high-water marks; it never stores grants or authorization decisions. The
 * same module exposes the private-file checks, pragma configuration and
 * header/schema verification shared with the per-Store registry database.
 */

import { preparePrivateEntry } from '../platform/protected-store.ts'
import { randomUUID } from 'node:crypto'
import { createWindowsPrivateFile, verifyWindowsDatabaseFiles, verifyWindowsObject } from '../platform/windows.ts'
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeSync,
  unlinkSync,
  type Stats,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Hash, Id, Platform, StoreId, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  HighWaterMark,
  IdentityBinding,
  IdentityIndex,
  Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  decodeDigest,
  decodeU64,
  encodeDigest,
  encodeLosslessText,
  encodeU64,
  isBindingPhase,
  isNullableIdentifier,
  isShortIdentifier,
  isSqliteU64,
  SQLITE_I64_MAX,
} from './codec.ts'
import {
  SQLITE_EMPTY_RECEIPT_DIGEST,
  SQLITE_IDENTITY_APPLICATION_ID,
  SQLITE_IDENTITY_DDL,
  SQLITE_IDENTITY_DDL_FINGERPRINT,
  SQLITE_IDENTITY_FILE,
  SQLITE_IDENTITY_SCHEMA_ROWS,
  SQLITE_SCHEMA_VERSION,
  fingerprintSchemaRows,
  readSchemaRows,
  type SqliteSchemaRow,
} from './schema.ts'

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const
const SQLITE_NOTADB = 26
const SQLITE_CORRUPT = 11
const SQLITE_CONSTRAINT = 19
const BUSY_TIMEOUT_MS = 5000

/** Options for opening the identity index database on its own. */
export type OpenSqliteIdentityIndexOptions = {
  /** Directory containing `identity.sqlite`. Created with mode 0700 when absent. */
  identityDirectory: string
  /** Platform used for private-file verification; defaults to the running platform. */
  platform?: Platform
  /** Create `identity.sqlite` when missing (default true). */
  createIfMissing?: boolean
  requireInitialized?: boolean
  initializationCurrent?: () => boolean
}

/** Connection pragma values verified after every open. */
export type SqlitePragmaSnapshot = {
  foreignKeys: boolean
  trustedSchema: boolean
  journalMode: string
  synchronous: number
  tempStore: number
}

/** Options for opening one private SQLite database file. */
export type OpenPrivateDatabaseOptions = {
  path: string
  applicationId: number
  userVersion: number
  ddl: readonly string[]
  expectedRows: readonly SqliteSchemaRow[]
  expectedFingerprint: Hash
  label: string
  platform: Platform
  createIfMissing: boolean
  missingCode: string
  missingMessage: string
  beforeInitialize?: () => Result<void>
  initialize?: (db: DatabaseSync) => Result<void>
}

/** Result of opening one private database file. */
export type OpenedPrivateDatabase = {
  db: DatabaseSync
  created: boolean
}

function errorProperty(error: unknown, key: string): unknown {
  if (typeof error !== 'object' || error === null) return undefined
  return Reflect.get(error, key)
}

function errnoCode(error: unknown): string | null {
  const code = errorProperty(error, 'code')
  return typeof code === 'string' ? code : null
}

function isErrno(error: unknown, code: string): boolean {
  return errnoCode(error) === code
}

/**
 * Render an unknown thrown value as diagnostic text.
 * @param error Thrown value.
 * @returns Human-readable message.
 */
export function sqliteErrorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

/**
 * Identify SQLite corruption or not-a-database failures.
 * @param error Thrown SQLite error.
 * @returns True when the database bytes cannot be trusted.
 */
export function isSqliteCorruption(error: unknown): boolean {
  const errcode = errorProperty(error, 'errcode')
  if (errcode === SQLITE_CORRUPT || errcode === SQLITE_NOTADB) return true
  const message = sqliteErrorText(error).toLowerCase()
  return message.includes('not a database')
    || message.includes('malformed')
    || message.includes('file is encrypted')
    || message.includes('sqlite_corrupt')
    || message.includes('sqlite_notadb')
}

/**
 * Identify SQLite constraint violations.
 * @param error Thrown SQLite error.
 * @returns True when a UNIQUE, NOT NULL, CHECK or FOREIGN KEY constraint failed.
 */
export function isSqliteConstraint(error: unknown): boolean {
  const errcode = errorProperty(error, 'errcode')
  if (errcode === SQLITE_CONSTRAINT) return true
  const message = sqliteErrorText(error).toLowerCase()
  return message.includes('constraint failed') || message.includes('constraint violation')
}

/**
 * Resolve the effective platform for private-file verification.
 * @param platform Explicit platform option, when supplied.
 * @returns One of the frozen platform providers.
 */
export function resolveAdapterPlatform(platform?: Platform): Platform {
  if (platform !== undefined) return platform
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'win32') return 'win32'
  return 'linux'
}

/**
 * Check whether a path exists without following a final symlink.
 * @param path Absolute or relative path.
 * @returns True when lstat resolves an entry.
 */
export function pathExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false
    return true
  }
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

function verifyPosixStats(stats: Stats, label: string, expectDirectory: boolean): Result<true> {
  const unsafeCode = expectDirectory ? 'store-dir-unsafe' : 'store-file-unsafe'
  if (stats.isSymbolicLink()) return fail(unsafeCode, `${label} must not be a symbolic link`)
  if (expectDirectory) {
    if (!stats.isDirectory()) return fail('store-dir-unsafe', `${label} is not a directory`)
  } else if (!stats.isFile()) {
    return fail('store-file-unsafe', `${label} is not a regular file`)
  }
  const uid = currentUid()
  if (uid === null) return fail('capability-missing', 'private file ownership cannot be verified on this platform')
  if (stats.uid !== uid) return fail(unsafeCode, `${label} is owned by uid ${stats.uid}, not ${uid}`)
  if ((stats.mode & 0o077) !== 0) {
    return fail(unsafeCode, `${label} mode ${(stats.mode & 0o777).toString(8)} grants group or other access`)
  }
  if (!expectDirectory && stats.nlink !== 1) {
    return fail('store-file-unsafe', `${label} has link count ${stats.nlink}; private files must have one link`)
  }
  return ok(true)
}

/**
 * Verify that an existing directory is private (owned by this uid, no group or
 * other permission bits, not a symlink).
 * @param directory Directory path.
 * @returns True when the directory is acceptable.
 */
export function verifyPrivateDirectory(directory: string): Result<true> {
  if (process.platform === 'win32') return verifyWindowsObject(directory, true)
  let stats: Stats
  try {
    stats = lstatSync(directory)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return fail('store-dir-unsafe', `directory does not exist: ${directory}`)
    return fail('store-dir-unsafe', `cannot inspect directory ${directory}: ${sqliteErrorText(error)}`)
  }
  const checked = verifyPosixStats(stats, `directory ${directory}`, true)
  if (!checked.ok) return checked
  if (stats.mode & 0o077) return fail('store-dir-unsafe', `directory ${directory} is not private`)
  return ok(true)
}

/**
 * Ensure a private directory exists. Missing paths are created with mode 0700;
 * existing paths are verified and never repaired by chmod.
 * @param directory Directory path.
 * @param platform Effective platform.
 * @returns True when the directory exists and is private.
 */
export function ensurePrivateDirectory(directory: string, platform: Platform): Result<true> {
  if (platform !== process.platform) return fail('capability-missing', 'cross-platform storage unavailable')
  if (platform === 'win32') {
    if (!pathExists(directory)) return fail('capability-missing', 'Windows requires pre-created protected media')
    return verifyPrivateDirectory(directory)
  }
  if (!pathExists(directory)) {
    const prepared = preparePrivateEntry(directory)
    if (!prepared.ok) return prepared
  }
  return verifyPrivateDirectory(directory)
}

/**
 * Verify one private file. Missing files are reported unless disallowed.
 * @param path File path.
 * @param allowMissing Whether a missing file is acceptable.
 * @returns `missing` or `present`.
 */
export function verifyPrivateFile(path: string, allowMissing: boolean): Result<'missing' | 'present'> {
  let stats: Stats
  try {
    stats = lstatSync(path)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return allowMissing
        ? ok('missing')
        : fail('store-file-unsafe', `private file is missing: ${path}`)
    }
    return fail('store-file-unsafe', `cannot inspect ${path}: ${sqliteErrorText(error)}`)
  }
  if (process.platform === 'win32') {
    const verified = verifyWindowsObject(path, false)
    return verified.ok ? ok('present') : verified
  }
  const checked = verifyPosixStats(stats, `file ${path}`, false)
  if (!checked.ok) return checked
  return ok('present')
}

/**
 * Verify the database file and every present WAL/SHM/journal sidecar. Orphan
 * sidecars without a database are rejected.
 * @param databasePath Main database path.
 * @param allowMissingDatabase Whether the main file may be absent.
 * @returns `missing` or `present` for the main database file.
 */
export function verifyDatabaseGroup(databasePath: string, allowMissingDatabase: boolean): Result<'missing' | 'present'> {
  const files = process.platform === 'win32' ? verifyWindowsDatabaseFiles(databasePath) : verifyPosixDatabaseFiles(databasePath)
  if (!files.ok) return files
  if (!files.value.main) {
    if (files.value.sidecar) {
      return fail('store-file-unsafe', `sidecar files exist without the database: ${databasePath}`)
    }
    if (!allowMissingDatabase) return fail('store-missing', `database file is missing: ${databasePath}`)
    return ok('missing')
  }
  return ok('present')
}

function verifyPosixDatabaseFiles(databasePath: string): Result<{ main: boolean; sidecar: boolean }> {
  const main = verifyPrivateFile(databasePath, true)
  if (!main.ok) return main
  let sidecarPresent = false
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = verifyPrivateFile(databasePath + suffix, true)
    if (!sidecar.ok) return sidecar
    if (sidecar.value === 'present') sidecarPresent = true
  }
  return ok({ main: main.value === 'present', sidecar: sidecarPresent })
}

/**
 * Create a database file exclusively with mode 0600, or verify an existing one.
 * @param path Database path.
 * @returns True when the file is present and private.
 */
export function ensurePrivateDatabaseFile(path: string): Result<true> {
  if (process.platform === 'win32') return fail('capability-missing', 'Windows requires pre-created protected media')
  return preparePrivateEntry(dirname(path), path, true, SIDECAR_SUFFIXES)
}

/**
 * Close a SQLite connection while preserving the physical DB/WAL/SHM group.
 *
 * SQLite checkpoints and deletes the WAL on a clean last-connection close.
 * Quarantine must keep forensic evidence, so the group bytes are snapshotted
 * before closing and written back afterwards.
 * @param db Open connection.
 * @param databasePath Main database path.
 * @returns Nothing; the connection is closed after the file group is restored.
 */
export function closeDatabasePreservingGroup(db: DatabaseSync, databasePath: string): void {
  // The Index is shared by multiple Stores. Replaying an earlier snapshot
  // here could overwrite another Store's newer binding or high-water mark.
  if (basename(databasePath) === SQLITE_IDENTITY_FILE) {
    try { db.close() } catch { /* no writes to the shared Index on quarantine */ }
    return
  }
  const groupPaths = [databasePath, ...SIDECAR_SUFFIXES.map(suffix => databasePath + suffix)]
  const snapshots: Array<{ path: string; bytes: Buffer }> = []
  for (const path of groupPaths) {
    try {
      const stats = lstatSync(path)
      if (stats.isFile() && verifyPrivateFile(path, false).ok) snapshots.push({ path, bytes: readFileSync(path) })
    } catch (error) {
      if (isErrno(error, 'ENOENT')) continue
      void error // unreadable evidence cannot be snapshotted; the group stays untouched
    }
  }
  try {
    db.close()
  } catch (error) {
    void error // closing an unusable handle is best effort; files remain in place
  }
  for (const snapshot of snapshots) {
    try {
      if (process.platform === 'win32') {
        if (!pathExists(snapshot.path) && !createWindowsPrivateFile(snapshot.path).ok) continue
      } else if (!preparePrivateEntry(dirname(snapshot.path), snapshot.path).ok) continue
      if (!verifyPrivateFile(snapshot.path, false).ok) continue
      const named = lstatSync(snapshot.path, { bigint: true })
      const fd = openSync(snapshot.path, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const held = fstatSync(fd, { bigint: true })
        if (held.dev !== named.dev || held.ino !== named.ino || held.nlink !== 1n || !held.isFile()) continue
        ftruncateSync(fd)
        let offset = 0
        while (offset < snapshot.bytes.length) {
          const written = writeSync(fd, snapshot.bytes, offset)
          if (!written) throw new Error('short quarantine write')
          offset += written
        }
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      void error // evidence preservation is best effort once the connection is gone
    }
  }
}

function readPragmaScalar(db: DatabaseSync, statement: string): unknown {
  const row: unknown = db.prepare(statement).get()
  if (typeof row !== 'object' || row === null) return undefined
  const values = Object.values(row)
  return values.length === 1 ? values[0] : undefined
}

function pragmaInteger(db: DatabaseSync, statement: string): number | null {
  const value = readPragmaScalar(db, statement)
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number') return value
  return null
}

function readPragmaInteger(db: DatabaseSync, statement: string, expected: number, label: string): Result<number> {
  const value = pragmaInteger(db, statement)
  if (value !== expected) {
    return fail('store-incompatible', `${label} pragma is ${String(value)}; expected ${expected}`)
  }
  return ok(value)
}

/**
 * Configure and verify the required connection pragmas.
 * @param db Open connection.
 * @returns Verified pragma values.
 */
export function configureConnectionPragmas(db: DatabaseSync): Result<SqlitePragmaSnapshot> {
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA trusted_schema = OFF')
    const journalRow: unknown = db.prepare('PRAGMA journal_mode = WAL').get()
    const journalValue = typeof journalRow === 'object' && journalRow !== null
      ? Reflect.get(journalRow, 'journal_mode')
      : undefined
    if (journalValue !== 'wal') {
      return fail('store-incompatible', `journal_mode is ${String(journalValue)}; expected wal`)
    }
    db.exec('PRAGMA synchronous = FULL')
    db.exec('PRAGMA temp_store = MEMORY')
    const foreignKeys = readPragmaInteger(db, 'PRAGMA foreign_keys', 1, 'foreign_keys')
    if (!foreignKeys.ok) return foreignKeys
    const trustedSchema = readPragmaInteger(db, 'PRAGMA trusted_schema', 0, 'trusted_schema')
    if (!trustedSchema.ok) return trustedSchema
    const synchronous = readPragmaInteger(db, 'PRAGMA synchronous', 2, 'synchronous')
    if (!synchronous.ok) return synchronous
    const tempStore = readPragmaInteger(db, 'PRAGMA temp_store', 2, 'temp_store')
    if (!tempStore.ok) return tempStore
    return ok({
      foreignKeys: true,
      trustedSchema: false,
      journalMode: 'wal',
      synchronous: synchronous.value,
      tempStore: tempStore.value,
    })
  } catch (error) {
    if (isSqliteCorruption(error)) {
      return fail('store-corrupt', `connection pragmas failed: ${sqliteErrorText(error)}`)
    }
    return fail('store-incompatible', `connection pragmas failed: ${sqliteErrorText(error)}`)
  }
}

function probeBigIntReads(db: DatabaseSync): Result<true> {
  try {
    const defaultRow: unknown = db.prepare('SELECT 1 AS value').get()
    const defaultValue = typeof defaultRow === 'object' && defaultRow !== null ? Reflect.get(defaultRow, 'value') : undefined
    if (typeof defaultValue !== 'bigint') {
      return fail('capability-missing', 'node:sqlite did not return INTEGER values as BigInt under readBigInts')
    }
    const statement = db.prepare('SELECT CAST(? AS INTEGER) AS value')
    statement.setReadBigInts(true)
    const row: unknown = statement.get(SQLITE_I64_MAX)
    const value = typeof row === 'object' && row !== null ? Reflect.get(row, 'value') : undefined
    if (typeof value !== 'bigint' || value !== SQLITE_I64_MAX) {
      return fail('capability-missing', 'node:sqlite does not round-trip signed 64-bit integers as BigInt')
    }
    return ok(true)
  } catch (error) {
    if (isSqliteCorruption(error)) {
      return fail('store-corrupt', `node:sqlite BigInt support probe failed on a corrupt database: ${sqliteErrorText(error)}`)
    }
    return fail('capability-missing', `node:sqlite BigInt support probe failed: ${sqliteErrorText(error)}`)
  }
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK')
  } catch (error) {
    void error // a failed transaction may already have rolled back on its own
  }
}

function closeAndFail(db: DatabaseSync, path: string, result: Result<never>): Result<never> {
  closeDatabasePreservingGroup(db, path)
  return result
}

function classifyDatabaseError(error: unknown, label: string): Result<never> {
  if (isSqliteCorruption(error)) return fail('store-corrupt', `${label}: ${sqliteErrorText(error)}`)
  return fail('store-failed', `${label}: ${sqliteErrorText(error)}`)
}

// Exercise the actual driver in the protected directory before it can
// create sidecars on the real Store. Only a freshly created probe is removed.
function proveWindowsSidecars(directory: string): Result<true> {
  const path = join(directory, '.sqlite-probe-' + randomUUID())
  const created = createWindowsPrivateFile(path)
  if (!created.ok) return created
  try {
    const probe = new DatabaseSync(path)
    try {
      probe.exec('PRAGMA temp_store=MEMORY; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; CREATE TABLE probe(x)')
      const journal = verifyWindowsObject(path + '-journal', false)
      if (!journal.ok) return journal
      probe.exec('COMMIT; PRAGMA journal_mode=WAL; INSERT INTO probe VALUES (1)')
      for (const suffix of ['-wal', '-shm']) {
        const checked = verifyWindowsObject(path + suffix, false)
        if (!checked.ok) return checked
      }
    } finally { probe.close() }
    return ok(true)
  } catch (error) {
    return fail('store-file-unsafe', sqliteErrorText(error))
  } finally { unlinkSync(path) }
}

/**
 * Open (and, for an uninitialized file, initialize) one private SQLite
 * database after verifying privacy, pragmas, BigInt support, application id,
 * user version and frozen DDL fingerprint.
 * @param options Database path, expected schema and verification settings.
 * @returns Open connection plus whether the file was newly created.
 */
export async function openPrivateDatabase(
  options: OpenPrivateDatabaseOptions,
): Promise<Result<OpenedPrivateDatabase>> {
  if (options.platform !== process.platform) {
    return fail('capability-missing', 'cross-platform SQLite verification unavailable')
  }
  const directoryCheck = ensurePrivateDirectory(dirname(options.path), options.platform)
  if (!directoryCheck.ok) return directoryCheck
  const before = verifyDatabaseGroup(options.path, true)
  if (!before.ok) return before
  const existed = before.value === 'present'
  if (!existed && !options.createIfMissing) {
    return fail(options.missingCode, options.missingMessage)
  }
  if (process.platform === 'win32') {
    if (!existed) return fail('capability-missing', 'protected database missing')
    try {
      const proven = proveWindowsSidecars(dirname(options.path))
      if (!proven.ok) return proven
    } catch (error) { return fail('store-file-unsafe', sqliteErrorText(error)) }
  } else {
    const created = existed ? preparePrivateEntry(dirname(options.path), options.path, false, SIDECAR_SUFFIXES) : ensurePrivateDatabaseFile(options.path)
    if (!created.ok) return created
  }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(options.path, {
      enableForeignKeyConstraints: true,
      allowExtension: false,
      readBigInts: true,
      timeout: BUSY_TIMEOUT_MS,
    })
  } catch (error) {
    return classifyDatabaseError(error, options.label)
  }
  try {
    db.enableLoadExtension(false)
  } catch (error) {
    void error // allowExtension was already false at construction; disable is defensive
  }
  // Read identity and schema BEFORE enabling WAL or any other persistent
  // pragma: an unknown higher user_version or foreign application must be
  // rejected without changing the journal mode or creating -wal/-shm files.
  const bigInts = probeBigIntReads(db)
  if (!bigInts.ok) return closeAndFail(db, options.path, fail(bigInts.error.code, bigInts.error.message))

  let applicationId: number | null
  let userVersion: number | null
  let schemaRows: readonly SqliteSchemaRow[]
  try {
    applicationId = pragmaInteger(db, 'PRAGMA application_id')
    userVersion = pragmaInteger(db, 'PRAGMA user_version')
    schemaRows = readSchemaRows(db)
  } catch (error) {
    return closeAndFail(db, options.path, classifyDatabaseError(error, options.label))
  }

  const isEmpty = applicationId === 0 && userVersion === 0 && schemaRows.length === 0
  if (isEmpty) {
    const allowed = options.beforeInitialize?.()
    if (allowed && !allowed.ok) return closeAndFail(db, options.path, allowed)
    try {
      db.exec('BEGIN IMMEDIATE')
      db.exec(`PRAGMA application_id = ${options.applicationId}`)
      db.exec(`PRAGMA user_version = ${options.userVersion}`)
      for (const statement of options.ddl) db.exec(statement)
      if (options.initialize !== undefined) {
        const initialized = options.initialize(db)
        if (!initialized.ok) {
          rollbackQuietly(db)
          return closeAndFail(db, options.path, fail(initialized.error.code, initialized.error.message))
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      rollbackQuietly(db)
      return closeAndFail(db, options.path, classifyDatabaseError(error, options.label))
    }
    try {
      applicationId = pragmaInteger(db, 'PRAGMA application_id')
      userVersion = pragmaInteger(db, 'PRAGMA user_version')
      schemaRows = readSchemaRows(db)
    } catch (error) {
      return closeAndFail(db, options.path, classifyDatabaseError(error, options.label))
    }
  }

  if (applicationId !== options.applicationId) {
    return closeAndFail(db, options.path, fail(
      'store-incompatible',
      `${options.label}: application_id mismatch (found ${String(applicationId)}, expected ${options.applicationId})`,
    ))
  }
  if (userVersion !== options.userVersion) {
    const higher = userVersion !== null && userVersion > options.userVersion
    return closeAndFail(db, options.path, fail(
      'store-incompatible',
      `${options.label}: ${higher ? 'unsupported higher' : 'unsupported'} user_version ${String(userVersion)}; expected ${options.userVersion}`,
    ))
  }
  const actualFingerprint = fingerprintSchemaRows(schemaRows)
  if (actualFingerprint !== options.expectedFingerprint) {
    return closeAndFail(db, options.path, fail(
      'store-incompatible',
      `${options.label}: DDL fingerprint mismatch (found ${actualFingerprint}, expected ${options.expectedFingerprint})`,
    ))
  }
  // Only a verified compatible schema (or the fresh schema just created by
  // this module) may switch the database into WAL mode.
  const pragmas = configureConnectionPragmas(db)
  if (!pragmas.ok) {
    return closeAndFail(db, options.path, fail(pragmas.error.code, pragmas.error.message))
  }
  const after = verifyDatabaseGroup(options.path, false)
  if (!after.ok) return closeAndFail(db, options.path, fail(after.error.code, after.error.message))
  return ok({ db, created: !existed })
}

function readIntegerU64(value: unknown): Result<U64> {
  if (typeof value === 'bigint' || typeof value === 'number') return decodeU64(value)
  return fail('store-corrupt', 'integer column is not numeric')
}

/**
 * Convert a node:sqlite row into a plain key/value record.
 * @param value Row returned by node:sqlite.
 * @returns Plain record, or null when the value is not an object.
 */
export function sqliteRowToRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record: Record<string, unknown> = {}
  for (const key of Object.keys(value)) record[key] = Reflect.get(value, key)
  return record
}

type BindingWrite = {
  profile: string
  locator: Uint8Array
  anchor: Uint8Array
  store: string
  epoch: bigint
  phase: IdentityBinding['phase']
  sourceStore: string | null
  operation: string | null
}

function validateBinding(binding: IdentityBinding): Result<{ binding: IdentityBinding; write: BindingWrite }> {
  if (!isShortIdentifier(binding.profile)) return fail('identity-invalid', 'binding profile must be a non-empty lossless identifier')
  if (!isShortIdentifier(binding.store)) return fail('identity-invalid', 'binding store must be a non-empty lossless identifier')
  if (!isSqliteU64(binding.epoch)) return fail('identity-invalid', 'binding epoch must be a canonical U64 within the SQLite range')
  if (BigInt(binding.epoch) === 0n) return fail('identity-invalid', 'binding epoch must be greater than zero')
  if (!isBindingPhase(binding.phase)) return fail('identity-invalid', 'binding phase is not a valid enum value')
  if (!isNullableIdentifier(binding.sourceStore)) return fail('identity-invalid', 'binding sourceStore must be null or a non-empty identifier')
  if (!isNullableIdentifier(binding.operation)) return fail('identity-invalid', 'binding operation must be null or a non-empty identifier')
  const locator = encodeDigest(binding.locator)
  if (!locator.ok) return fail('identity-invalid', `binding locator is invalid: ${locator.error.message}`)
  const anchor = encodeDigest(binding.anchor)
  if (!anchor.ok) return fail('identity-invalid', `binding anchor is invalid: ${anchor.error.message}`)
  const profile = encodeLosslessText(binding.profile)
  const store = encodeLosslessText(binding.store)
  if (!profile.ok) return fail('identity-invalid', 'binding profile is invalid')
  if (!store.ok) return fail('identity-invalid', 'binding store is invalid')
  const epoch = encodeU64(binding.epoch)
  if (!epoch.ok) return fail('identity-invalid', 'binding epoch is outside the SQLite range')
  return ok({
    binding: { ...binding },
    write: {
      profile: binding.profile,
      locator: locator.value,
      anchor: anchor.value,
      store: binding.store,
      epoch: epoch.value,
      phase: binding.phase,
      sourceStore: binding.sourceStore,
      operation: binding.operation,
    },
  })
}

function decodeBindingRow(record: Record<string, unknown>): Result<IdentityBinding> {
  const profile = record['profile']
  if (!isShortIdentifier(profile)) return fail('store-corrupt', 'binding row profile is invalid')
  const locator = decodeDigest(record['locator'])
  if (!locator.ok) return fail('store-corrupt', `binding row locator: ${locator.error.message}`)
  const anchor = decodeDigest(record['anchor'])
  if (!anchor.ok) return fail('store-corrupt', `binding row anchor: ${anchor.error.message}`)
  const store = record['store']
  if (!isShortIdentifier(store)) return fail('store-corrupt', 'binding row store is invalid')
  const epoch = readIntegerU64(record['epoch'])
  if (!epoch.ok) return fail('store-corrupt', `binding row epoch: ${epoch.error.message}`)
  if (BigInt(epoch.value) === 0n) return fail('store-corrupt', 'binding row epoch must be greater than zero')
  const phase = record['phase']
  if (!isBindingPhase(phase)) return fail('store-corrupt', 'binding row phase is not a valid enum value')
  const sourceStore = record['source_store']
  if (!isNullableIdentifier(sourceStore)) return fail('store-corrupt', 'binding row source_store is invalid')
  const operation = record['operation']
  if (!isNullableIdentifier(operation)) return fail('store-corrupt', 'binding row operation is invalid')
  return ok({
    profile: profile as Id,
    locator: locator.value,
    anchor: anchor.value,
    store: store as StoreId,
    epoch: epoch.value,
    phase,
    sourceStore: sourceStore as StoreId | null,
    operation: operation as Id | null,
  })
}

function decodeHighWaterRow(record: Record<string, unknown>): Result<HighWaterMark> {
  const store = record['store']
  if (!isShortIdentifier(store)) return fail('store-corrupt', 'high-water row store is invalid')
  const gen = readIntegerU64(record['gen'])
  if (!gen.ok) return fail('store-corrupt', `high-water row gen: ${gen.error.message}`)
  const rev = readIntegerU64(record['rev'])
  if (!rev.ok) return fail('store-corrupt', `high-water row rev: ${rev.error.message}`)
  const digest = decodeDigest(record['receipt_digest'])
  if (!digest.ok) return fail('store-corrupt', `high-water row receipt_digest: ${digest.error.message}`)
  return ok({ store: store as StoreId, gen: gen.value, rev: rev.value, receiptDigest: digest.value })
}

function validateHighWater(mark: HighWaterMark): Result<{ mark: HighWaterMark; gen: bigint; rev: bigint; digest: Uint8Array }> {
  if (!isShortIdentifier(mark.store)) return fail('identity-invalid', 'high-water store must be a non-empty identifier')
  if (!isSqliteU64(mark.gen)) return fail('identity-invalid', 'high-water gen must be a canonical U64 within the SQLite range')
  if (!isSqliteU64(mark.rev)) return fail('identity-invalid', 'high-water rev must be a canonical U64 within the SQLite range')
  const gen = encodeU64(mark.gen)
  if (!gen.ok) return fail('identity-invalid', 'high-water gen is outside the SQLite range')
  const rev = encodeU64(mark.rev)
  if (!rev.ok) return fail('identity-invalid', 'high-water rev is outside the SQLite range')
  const digest = encodeDigest(mark.receiptDigest)
  if (!digest.ok) return fail('identity-invalid', 'high-water receiptDigest must be a SHA-256 digest')
  return ok({ mark: { ...mark }, gen: gen.value, rev: rev.value, digest: digest.value })
}

/**
 * Device-local identity index holding Profile bindings and monotonic
 * rollback high-water marks. All access is synchronous over one connection;
 * malformed rows close the index and fail closed.
 */
export class SqliteIdentityIndex implements IdentityIndex {
  private db: DatabaseSync | null
  private readonly databasePath: string
  private readonly platform: Platform
  private closed = false
  private corrupted = false
  private corruptionReason: string | null = null

  private constructor(db: DatabaseSync, databasePath: string, platform: Platform) {
    this.db = db
    this.databasePath = databasePath
    this.platform = platform
  }

  /**
   * Open or create the identity index database.
   * @param options Identity directory and optional platform.
   * @returns Open identity index or a structured denial.
   */
  static async open(options: OpenSqliteIdentityIndexOptions): Promise<Result<SqliteIdentityIndex>> {
    const platform = resolveAdapterPlatform(options.platform)
    if (platform !== process.platform) {
      return fail('capability-missing', 'cross-platform identity index unavailable')
    }
    const directory = ensurePrivateDirectory(options.identityDirectory, platform)
    if (!directory.ok) return directory
    const databasePath = join(options.identityDirectory, SQLITE_IDENTITY_FILE)
    const opened = await openPrivateDatabase({
      path: databasePath,
      applicationId: SQLITE_IDENTITY_APPLICATION_ID,
      userVersion: SQLITE_SCHEMA_VERSION,
      ddl: SQLITE_IDENTITY_DDL,
      expectedRows: SQLITE_IDENTITY_SCHEMA_ROWS,
      expectedFingerprint: SQLITE_IDENTITY_DDL_FINGERPRINT,
      label: 'identity index',
      platform,
      createIfMissing: options.createIfMissing ?? true,
      ...(options.requireInitialized || options.initializationCurrent ? {
        beforeInitialize: () => !options.requireInitialized && options.initializationCurrent?.() ? ok(undefined) : fail<void>('identity-missing', 'an existing registry requires an initialized identity index'),
      } : {}),
      missingCode: 'identity-missing',
      missingMessage: `identity index database is missing: ${databasePath}`,
    })
    if (!opened.ok) return opened
    return ok(new SqliteIdentityIndex(opened.value.db, databasePath, platform))
  }

  /** Effective platform used for private-file checks. */
  get effectivePlatform(): Platform {
    return this.platform
  }

  /** True when the index is open and has not failed closed on corruption. */
  get available(): boolean {
    return !this.closed && !this.corrupted && this.db !== null
  }

  /** Reason recorded when the index failed closed, if any. */
  get failureReason(): string | null {
    return this.corruptionReason
  }

  private guard(): Result<DatabaseSync> {
    if (this.closed) return fail('storage-unavailable', 'the identity index is closed')
    if (this.corrupted) return fail('store-corrupt', this.corruptionReason ?? 'the identity index failed closed')
    const db = this.db
    if (db === null) return fail('storage-unavailable', 'the identity index is closed')
    if (!pathExists(this.databasePath)) {
      return fail('identity-missing', `identity index database is missing: ${this.databasePath}`)
    }
    const group = verifyDatabaseGroup(this.databasePath, false)
    if (!group.ok) return group
    return ok(db)
  }

  private failCorrupt(message: string): Result<never> {
    this.corrupted = true
    this.corruptionReason = message
    const db = this.db
    this.db = null
    if (db !== null) closeDatabasePreservingGroup(db, this.databasePath)
    return fail('store-corrupt', message)
  }

  private readRawBinding(record: Record<string, unknown> | null): Result<IdentityBinding | null> {
    if (record === null) return ok(null)
    return decodeBindingRow(record)
  }

  private selectBinding(db: DatabaseSync, key: string | Uint8Array): Result<IdentityBinding | null> {
    let row: unknown
    try {
      const column = typeof key === 'string' ? 'profile' : 'locator'
      row = db.prepare(`SELECT profile, locator, anchor, store, epoch, phase, source_store, operation FROM binding WHERE ${column} = ?`).get(key)
    } catch (error) {
      if (isSqliteCorruption(error)) return this.failCorrupt(`identity index read failed: ${sqliteErrorText(error)}`)
      return fail('store-failed', `identity index read failed: ${sqliteErrorText(error)}`)
    }
    const record = sqliteRowToRecord(row)
    if (row !== undefined && record === null) return this.failCorrupt('binding row is not an object')
    const decoded = this.readRawBinding(record)
    if (!decoded.ok) return this.failCorrupt(decoded.error.message)
    return decoded
  }

  private conflictField(db: DatabaseSync, write: BindingWrite, excludeProfile: string | null): Result<string | null> {
    const checks: Array<{ field: string; sql: string; value: string | Uint8Array; nullable: boolean }> = [
      { field: 'profile', sql: 'SELECT profile FROM binding WHERE profile = ?', value: write.profile, nullable: false },
      { field: 'locator', sql: 'SELECT profile FROM binding WHERE locator = ?', value: write.locator, nullable: false },
      { field: 'anchor', sql: 'SELECT profile FROM binding WHERE anchor = ?', value: write.anchor, nullable: false },
      { field: 'store', sql: 'SELECT profile FROM binding WHERE store = ?', value: write.store, nullable: false },
    ]
    if (write.operation !== null) {
      checks.push({ field: 'operation', sql: 'SELECT profile FROM binding WHERE operation = ?', value: write.operation, nullable: false })
    }
    for (const check of checks) {
      let rows: unknown
      try {
        rows = db.prepare(check.sql).all(check.value)
      } catch (error) {
        if (isSqliteCorruption(error)) return fail('store-corrupt', sqliteErrorText(error))
        return fail('store-failed', sqliteErrorText(error))
      }
      if (!Array.isArray(rows)) continue
      for (const row of rows) {
        const record = sqliteRowToRecord(row)
        const owner = record?.['profile']
        if (owner === excludeProfile) continue
        return ok(check.field)
      }
    }
    return ok(null)
  }

  private afterWriteRead(db: DatabaseSync, profile: string): Result<IdentityBinding> {
    const selected = this.selectBinding(db, profile)
    if (!selected.ok) return selected
    if (selected.value === null) return this.failCorrupt(`binding row for ${profile} is missing after write`)
    return ok(selected.value)
  }

  /** Look up one Profile binding. */
  binding(profile: Id): Result<IdentityBinding | null> {
    const dbResult = this.guard()
    if (!dbResult.ok) return dbResult
    if (!isShortIdentifier(profile)) return fail('identity-invalid', 'profile must be a non-empty lossless identifier')
    return this.selectBinding(dbResult.value, profile)
  }

  /** Resolve the trusted lexical locator without inferring a Store from the directory. */
  bindingForLocator(locator: IdentityBinding['locator']): Result<IdentityBinding | null> {
    const db = this.guard()
    if (!db.ok) return db
    const encoded = encodeDigest(locator)
    if (!encoded.ok) return fail('identity-invalid', 'invalid Profile locator')
    return this.selectBinding(db.value, encoded.value)
  }

  /** List every binding pointing at one Store, ordered by profile. */
  bindingsForStore(store: StoreId): Result<readonly IdentityBinding[]> {
    const dbResult = this.guard()
    if (!dbResult.ok) return dbResult
    if (!isShortIdentifier(store)) return fail('identity-invalid', 'store must be a non-empty lossless identifier')
    let rows: unknown
    try {
      rows = dbResult.value
        .prepare('SELECT profile, locator, anchor, store, epoch, phase, source_store, operation FROM binding WHERE store = ? ORDER BY profile')
        .all(store)
    } catch (error) {
      if (isSqliteCorruption(error)) return this.failCorrupt(`identity index read failed: ${sqliteErrorText(error)}`)
      return fail('store-failed', `identity index read failed: ${sqliteErrorText(error)}`)
    }
    if (!Array.isArray(rows)) return this.failCorrupt('binding query returned a non-array result')
    const bindings: IdentityBinding[] = []
    for (const row of rows) {
      const record = sqliteRowToRecord(row)
      if (record === null) return this.failCorrupt('binding row is not an object')
      const decoded = decodeBindingRow(record)
      if (!decoded.ok) return this.failCorrupt(decoded.error.message)
      bindings.push(decoded.value)
    }
    return ok(bindings)
  }

  /** Insert a new Profile binding; any uniqueness conflict is rejected. */
  bind(binding: IdentityBinding): Result<IdentityBinding> {
    const dbResult = this.guard()
    if (!dbResult.ok) return dbResult
    const db = dbResult.value
    const validated = validateBinding(binding)
    if (!validated.ok) return validated
    const write = validated.value.write
    try {
      db.exec('BEGIN IMMEDIATE')
      const conflict = this.conflictField(db, write, null)
      if (!conflict.ok) {
        rollbackQuietly(db)
        if (conflict.error.code === 'store-corrupt') return this.failCorrupt(conflict.error.message)
        return conflict
      }
      if (conflict.value !== null) {
        rollbackQuietly(db)
        return fail('identity-conflict', `binding ${conflict.value} is already registered for another profile`)
      }
      db.prepare(
        'INSERT INTO binding(profile, locator, anchor, store, epoch, phase, source_store, operation) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(write.profile, write.locator, write.anchor, write.store, write.epoch, write.phase, write.sourceStore, write.operation)
      db.exec('COMMIT')
    } catch (error) {
      rollbackQuietly(db)
      if (isSqliteConstraint(error)) return fail('identity-conflict', 'binding conflicts with an existing identity record')
      if (isSqliteCorruption(error)) return this.failCorrupt(`identity index write failed: ${sqliteErrorText(error)}`)
      return fail('store-failed', `identity index write failed: ${sqliteErrorText(error)}`)
    }
    const readBack = this.afterWriteRead(db, write.profile)
    if (!readBack.ok) return readBack
    return readBack
  }

  /** Update an existing Profile binding; epoch may not regress. */
  update(binding: IdentityBinding, expected?: IdentityBinding): Result<IdentityBinding> {
    const dbResult = this.guard()
    if (!dbResult.ok) return dbResult
    const db = dbResult.value
    const validated = validateBinding(binding)
    if (!validated.ok) return validated
    const write = validated.value.write
    try {
      db.exec('BEGIN IMMEDIATE')
      const existing = this.selectBinding(db, write.profile)
      if (!existing.ok) {
        rollbackQuietly(db)
        if (existing.error.code === 'store-corrupt') return this.failCorrupt(existing.error.message)
        return existing
      }
      if (existing.value === null) {
        rollbackQuietly(db)
        return fail('identity-not-found', `binding for profile ${write.profile} does not exist`)
      }
      const current = existing.value
      if (expected && (current.profile !== expected.profile || current.locator !== expected.locator ||
        current.anchor !== expected.anchor || current.store !== expected.store || current.epoch !== expected.epoch ||
        current.phase !== expected.phase || current.operation !== expected.operation || current.sourceStore !== expected.sourceStore)) {
        rollbackQuietly(db)
        return fail('identity-conflict', 'the reserved binding changed before publication')
      }
      if (BigInt(write.epoch) < BigInt(existing.value.epoch)) {
        rollbackQuietly(db)
        return fail('identity-invalid', 'binding epoch cannot regress')
      }
      const conflict = this.conflictField(db, write, write.profile)
      if (!conflict.ok) {
        rollbackQuietly(db)
        if (conflict.error.code === 'store-corrupt') return this.failCorrupt(conflict.error.message)
        return conflict
      }
      if (conflict.value !== null) {
        rollbackQuietly(db)
        return fail('identity-conflict', `binding ${conflict.value} is already registered for another profile`)
      }
      const changes = db.prepare(
        'UPDATE binding SET locator = ?, anchor = ?, store = ?, epoch = ?, phase = ?, source_store = ?, operation = ? WHERE profile = ?',
      ).run(write.locator, write.anchor, write.store, write.epoch, write.phase, write.sourceStore, write.operation, write.profile)
      if (Number(changes.changes) !== 1) {
        rollbackQuietly(db)
        return fail('identity-not-found', `binding for profile ${write.profile} does not exist`)
      }
      db.exec('COMMIT')
    } catch (error) {
      rollbackQuietly(db)
      if (isSqliteConstraint(error)) return fail('identity-conflict', 'binding update conflicts with another identity record')
      if (isSqliteCorruption(error)) return this.failCorrupt(`identity index write failed: ${sqliteErrorText(error)}`)
      return fail('store-failed', `identity index write failed: ${sqliteErrorText(error)}`)
    }
    return this.afterWriteRead(db, write.profile)
  }

  /** Read one Store's rollback high-water mark. */
  highWater(store: StoreId): Result<HighWaterMark | null> {
    const dbResult = this.guard()
    if (!dbResult.ok) return dbResult
    if (!isShortIdentifier(store)) return fail('identity-invalid', 'store must be a non-empty lossless identifier')
    let row: unknown
    try {
      row = dbResult.value.prepare('SELECT store, gen, rev, receipt_digest FROM high_water WHERE store = ?').get(store)
    } catch (error) {
      if (isSqliteCorruption(error)) return this.failCorrupt(`high-water read failed: ${sqliteErrorText(error)}`)
      return fail('store-failed', `high-water read failed: ${sqliteErrorText(error)}`)
    }
    if (row === undefined) return ok(null)
    const record = sqliteRowToRecord(row)
    if (record === null) return this.failCorrupt('high-water row is not an object')
    const decoded = decodeHighWaterRow(record)
    if (!decoded.ok) return this.failCorrupt(decoded.error.message)
    return decoded
  }

  /**
   * Advance one Store's high-water mark with a monotonic CAS. The first call
   * initializes the empty mark (gen 0, rev 0, fixed empty digest) before
   * advancing; regressions and same-revision digest conflicts fail closed.
   */
  advanceHighWater(mark: HighWaterMark): Result<HighWaterMark> {
    const dbResult = this.guard()
    if (!dbResult.ok) return dbResult
    const db = dbResult.value
    const validated = validateHighWater(mark)
    if (!validated.ok) return validated
    const target = validated.value
    const emptyDigest = encodeDigest(SQLITE_EMPTY_RECEIPT_DIGEST)
    if (!emptyDigest.ok) return fail('store-invariant', 'fixed empty receipt digest is invalid')
    try {
      db.exec('BEGIN IMMEDIATE')
      let current: HighWaterMark | null = null
      const row: unknown = db.prepare('SELECT store, gen, rev, receipt_digest FROM high_water WHERE store = ?').get(target.mark.store)
      if (row !== undefined) {
        const record = sqliteRowToRecord(row)
        if (record === null) {
          rollbackQuietly(db)
          return this.failCorrupt('high-water row is not an object')
        }
        const decoded = decodeHighWaterRow(record)
        if (!decoded.ok) {
          rollbackQuietly(db)
          return this.failCorrupt(decoded.error.message)
        }
        current = decoded.value
      } else {
        db.prepare('INSERT INTO high_water(store, gen, rev, receipt_digest) VALUES (?, ?, ?, ?)').run(
          target.mark.store,
          0n,
          0n,
          emptyDigest.value,
        )
        current = {
          store: target.mark.store,
          gen: '0' as U64,
          rev: '0' as U64,
          receiptDigest: SQLITE_EMPTY_RECEIPT_DIGEST,
        }
      }
      const currentGen = BigInt(current.gen)
      const currentRev = BigInt(current.rev)
      const currentDigest = current.receiptDigest
      const currentDigestBytes = encodeDigest(currentDigest)
      if (!currentDigestBytes.ok) {
        rollbackQuietly(db)
        return this.failCorrupt('high-water stored digest is not a SHA-256 digest')
      }

      if (target.rev < currentRev) {
        rollbackQuietly(db)
        return fail('high-water-regression', `high-water rev ${target.mark.rev} is behind stored rev ${current.rev}`)
      }
      if (target.rev === currentRev) {
        if (target.mark.receiptDigest !== currentDigest) {
          rollbackQuietly(db)
          return fail('high-water-conflict', `high-water digest conflicts at revision ${current.rev}`)
        }
        if (target.gen < currentGen) {
          rollbackQuietly(db)
          return fail('high-water-regression', `high-water gen ${target.mark.gen} is behind stored gen ${current.gen}`)
        }
        if (target.gen === currentGen) {
          db.exec('COMMIT')
          return ok({ ...current })
        }
      } else if (target.gen < currentGen) {
        rollbackQuietly(db)
        return fail('high-water-regression', `high-water gen ${target.mark.gen} is behind stored gen ${current.gen}`)
      }

      const update = db.prepare(
        'UPDATE high_water SET gen = ?, rev = ?, receipt_digest = ? WHERE store = ? AND gen = ? AND rev = ? AND receipt_digest = ?',
      ).run(
        target.gen,
        target.rev,
        target.digest,
        target.mark.store,
        currentGen,
        currentRev,
        currentDigestBytes.value,
      )
      if (Number(update.changes) !== 1) {
        rollbackQuietly(db)
        return fail('high-water-conflict', 'high-water CAS did not match exactly one row')
      }
      db.exec('COMMIT')
      return ok({ ...target.mark })
    } catch (error) {
      rollbackQuietly(db)
      if (isSqliteConstraint(error)) return fail('high-water-conflict', 'high-water update conflicted with a concurrent record')
      if (isSqliteCorruption(error)) return this.failCorrupt(`high-water write failed: ${sqliteErrorText(error)}`)
      return fail('store-failed', `high-water write failed: ${sqliteErrorText(error)}`)
    }
  }

  /** Close the identity index. Idempotent. */
  async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const db = this.db
    this.db = null
    db?.close()
  }
}

/**
 * Open or create the device-local identity index database.
 * @param options Identity directory and optional platform.
 * @returns Open identity index or a structured denial.
 */
export async function openSqliteIdentityIndex(
  options: OpenSqliteIdentityIndexOptions,
): Promise<Result<SqliteIdentityIndex>> {
  return SqliteIdentityIndex.open(options)
}

/** Live connection state read back without changing pragmas or headers. */
export type SqliteConnectionState = {
  pragmas: SqlitePragmaSnapshot
  applicationId: number | null
  userVersion: number | null
}

/**
 * Read the current pragma and header values of an open connection.
 * @param db Open SQLite connection.
 * @returns Observed pragma and header values.
 */
export function readConnectionState(db: DatabaseSync): SqliteConnectionState {
  const journalValue = readPragmaScalar(db, 'PRAGMA journal_mode')
  const foreignKeys = pragmaInteger(db, 'PRAGMA foreign_keys')
  const trustedSchema = pragmaInteger(db, 'PRAGMA trusted_schema')
  const synchronous = pragmaInteger(db, 'PRAGMA synchronous')
  const tempStore = pragmaInteger(db, 'PRAGMA temp_store')
  return {
    pragmas: {
      foreignKeys: foreignKeys === 1,
      trustedSchema: trustedSchema === 1,
      journalMode: typeof journalValue === 'string' ? journalValue : String(journalValue),
      synchronous: synchronous ?? -1,
      tempStore: tempStore ?? -1,
    },
    applicationId: pragmaInteger(db, 'PRAGMA application_id'),
    userVersion: pragmaInteger(db, 'PRAGMA user_version'),
  }
}
