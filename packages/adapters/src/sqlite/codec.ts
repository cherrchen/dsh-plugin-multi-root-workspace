/**
 * Strict byte codecs for durable SQLite columns and bounded wire-derived
 * values. Encoding rejects malformed in-memory records; decoding rejects
 * malformed stored bytes, non-canonical JSON, unknown versions, unknown
 * providers, bad digest lengths and invalid enums.
 */

import { isLosslessText } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  Hash,
  Id,
  Platform,
  StoreId,
  StorePhase,
  U64,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  AdmissionDomain,
  AdmissionDomainRoute,
  Change,
  HostRunPhase,
  IdentityBinding,
  MigrationStage,
  PhysicalAnchor,
  RemoteAction,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson } from '@dsh-plugin-multi-root-workspace/application/use-cases'

/** Largest non-negative signed 64-bit integer SQLite can store. */
export const SQLITE_I64_MAX = 9223372036854775807n

/** Canonical U64 spelling of {@link SQLITE_I64_MAX}. */
export const SQLITE_I64_MAX_U64 = '9223372036854775807' as U64

/** Codec version of the physical anchor BLOB. */
export const PHYSICAL_ANCHOR_CODEC_VERSION = 1

/** Codec version of the remote actions BLOB. */
export const REMOTE_ACTIONS_CODEC_VERSION = 1

/** Codec version of the host_run admission domains BLOB. */
export const ADMISSION_DOMAINS_CODEC_VERSION = 1

/** Maximum encoded physical anchor bytes. */
export const PHYSICAL_ANCHOR_MAX_BYTES = 8192

/** Maximum encoded remote actions bytes. */
export const REMOTE_ACTIONS_MAX_BYTES = 256

/** Maximum encoded admission domains bytes. */
export const ADMISSION_DOMAINS_MAX_BYTES = 65_536

/** Maximum canonical plan document bytes accepted in a commit. */
export const PLAN_CANONICAL_MAX_BYTES = 1_048_576

/** Maximum canonical receipt summary bytes. */
export const SUMMARY_MAX_BYTES = 65_536

/** Maximum number of receipt summary lines. */
export const SUMMARY_MAX_LINES = 256

/** Maximum bytes of a short identifier-like text column. */
export const SHORT_TEXT_MAX_BYTES = 256

/** Maximum bytes of a path-like text column. */
export const PATH_TEXT_MAX_BYTES = 4096

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const U64_PATTERN = /^(?:0|[1-9][0-9]*)$/
const UTF8 = new TextEncoder()
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function exactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record)
  return keys.length === expected.length && expected.every(key => Object.prototype.hasOwnProperty.call(record, key))
}

function hashText(value: unknown): Hash | null {
  return typeof value === 'string' && SHA256_PATTERN.test(value) ? (value as Hash) : null
}

function nonEmptyText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string'
    && value.length > 0
    && isLosslessText(value)
    && !value.includes('\0')
    && UTF8.encode(value).byteLength <= maxBytes
}

function nullableNonEmptyText(value: unknown, maxBytes: number): value is string | null {
  return value === null || nonEmptyText(value, maxBytes)
}

function validU64(value: unknown): value is string {
  if (typeof value !== 'string' || !U64_PATTERN.test(value)) return false
  return BigInt(value) <= SQLITE_I64_MAX
}

/**
 * Check that a value is a canonical U64 that fits SQLite's signed INTEGER range.
 * @param value Candidate value.
 * @returns True when the value is a canonical non-negative SQLite-range U64.
 */
export function isSqliteU64(value: unknown): value is U64 {
  return typeof value === 'string' && validU64(value)
}

/**
 * Check that a value is one of the frozen platform providers.
 * @param value Candidate value.
 * @returns True for darwin, linux or win32.
 */
export function isPlatform(value: unknown): value is Platform {
  return value === 'darwin' || value === 'linux' || value === 'win32'
}

/**
 * Check that a value is one of the frozen Store phases.
 * @param value Candidate value.
 * @returns True for pending, live, retired or quarantine.
 */
export function isStorePhase(value: unknown): value is StorePhase {
  return value === 'pending' || value === 'live' || value === 'retired' || value === 'quarantine'
}

/**
 * Check that a value is one of the frozen Host run phases.
 * @param value Candidate value.
 * @returns True for held, admitted, uncertain, draining or retired.
 */
export function isHostRunPhase(value: unknown): value is HostRunPhase {
  return value === 'held'
    || value === 'admitted'
    || value === 'uncertain'
    || value === 'draining'
    || value === 'retired'
}

/**
 * Check that a value is one of the frozen migration stages.
 * @param value Candidate value.
 * @returns True for pending, imported, sealed or conflict.
 */
export function isMigrationStage(value: unknown): value is MigrationStage {
  return value === 'pending' || value === 'imported' || value === 'sealed' || value === 'conflict'
}

/**
 * Check that a value is one of the frozen identity binding phases.
 * @param value Candidate value.
 * @returns True for reserved, active, rebinding or retired.
 */
export function isBindingPhase(value: unknown): value is IdentityBinding['phase'] {
  return value === 'reserved' || value === 'active' || value === 'rebinding' || value === 'retired'
}

/**
 * Check that a value is one of the frozen remote actions.
 * @param value Candidate value.
 * @returns True for read, write or exec.
 */
export function isRemoteAction(value: unknown): value is RemoteAction {
  return value === 'read' || value === 'write' || value === 'exec'
}

/**
 * Check that a value is one of the frozen stored access states.
 * @param value Candidate value.
 * @returns True for inherit, read-only or read-write.
 */
export function isAccess(value: unknown): value is Access {
  return value === 'inherit' || value === 'read-only' || value === 'read-write'
}

/**
 * Check that a value is one of the frozen change kinds.
 * @param value Candidate value.
 * @returns True for the frozen Change kind enum.
 */
export function isChangeKind(value: unknown): value is Change['kind'] {
  return value === 'add'
    || value === 'remove'
    || value === 'revoke'
    || value === 'access'
    || value === 'alias'
    || value === 'alias-id'
    || value === 'skills'
    || value === 'order'
    || value === 'rebind'
    || value === 'fork'
    || value === 'migrate'
    || value === 'restore'
    || value === 'remote-bind'
}

/**
 * Encode a non-negative U64 as a SQLite INTEGER value.
 * @param value Canonical U64 spelling.
 * @returns BigInt in the SQLite signed 64-bit non-negative range.
 */
export function encodeU64(value: U64): Result<bigint> {
  if (!validU64(value)) {
    return fail('store-invariant', `u64 value is not canonical or exceeds the SQLite INTEGER range: ${String(value)}`)
  }
  return ok(BigInt(value))
}

/**
 * Decode a SQLite INTEGER value read with BigInt semantics.
 * @param value BigInt or integer number returned by node:sqlite.
 * @returns Canonical U64 spelling.
 */
export function decodeU64(value: bigint | number): Result<U64> {
  const asBigInt = typeof value === 'bigint'
    ? value
    : Number.isSafeInteger(value)
      ? BigInt(value)
      : null
  if (asBigInt === null || asBigInt < 0n || asBigInt > SQLITE_I64_MAX) {
    return fail('store-corrupt', 'stored integer is outside the non-negative SQLite 64-bit range')
  }
  return ok(asBigInt.toString() as U64)
}

/**
 * Encode a lowercase SHA-256 hex digest as 32 raw bytes.
 * @param hash Digest in lowercase hex.
 * @returns 32-byte digest BLOB.
 */
export function encodeDigest(hash: Hash): Result<Uint8Array> {
  if (!SHA256_PATTERN.test(hash)) return fail('store-invariant', 'digest must be 64 lowercase hexadecimal characters')
  const bytes = new Uint8Array(32)
  for (let index = 0; index < 32; index += 1) bytes[index] = Number.parseInt(hash.slice(index * 2, index * 2 + 2), 16)
  return ok(bytes)
}

/**
 * Decode a 32-byte digest BLOB into lowercase hex.
 * @param value SQLite BLOB value.
 * @returns Lowercase SHA-256 hex digest.
 */
export function decodeDigest(value: unknown): Result<Hash> {
  if (!(value instanceof Uint8Array)) return fail('store-corrupt', 'digest column is not a BLOB')
  if (value.byteLength !== 32) {
    return fail('store-corrupt', `digest column has length ${value.byteLength}; expected 32 bytes`)
  }
  let text = ''
  for (const byte of value) text += byte.toString(16).padStart(2, '0')
  return ok(text as Hash)
}

/**
 * Encode lossless text as UTF-8 bytes.
 * @param value Text that must contain no unpaired surrogate and no NUL byte.
 * @param maxBytes Maximum UTF-8 byte length.
 * @returns UTF-8 BLOB bytes.
 */
export function encodeLosslessText(value: string, maxBytes: number = PATH_TEXT_MAX_BYTES): Result<Uint8Array> {
  if (!nonEmptyText(value, maxBytes)) {
    return fail('store-invariant', `text must be non-empty, lossless and at most ${maxBytes} UTF-8 bytes`)
  }
  return ok(UTF8.encode(value))
}

/**
 * Decode a strict UTF-8 text BLOB.
 * @param value SQLite BLOB value.
 * @param maxBytes Maximum UTF-8 byte length.
 * @returns Decoded lossless text.
 */
export function decodeLosslessText(value: unknown, maxBytes: number = PATH_TEXT_MAX_BYTES): Result<string> {
  if (!(value instanceof Uint8Array)) return fail('store-corrupt', 'text column is not a BLOB')
  if (value.byteLength === 0 || value.byteLength > maxBytes) {
    return fail('store-corrupt', `text column has invalid byte length ${value.byteLength}`)
  }
  let text: string
  try {
    text = STRICT_UTF8.decode(value)
  } catch {
    return fail('store-corrupt', 'text column is not valid UTF-8')
  }
  if (!isLosslessText(text) || text.includes('\0')) {
    return fail('store-corrupt', 'text column is not lossless text')
  }
  return ok(text)
}

function encodeIdent(value: Id | string): Result<Uint8Array> {
  return encodeLosslessText(value, SHORT_TEXT_MAX_BYTES)
}

function decodeIdent(value: unknown): Result<Id> {
  const decoded = decodeLosslessText(value, SHORT_TEXT_MAX_BYTES)
  if (!decoded.ok) return decoded
  return ok(decoded.value as Id)
}

/**
 * Validate and encode a canonical plan document. The document must be a
 * bounded lossless UTF-8 JSON object; it is stored verbatim.
 * @param text Canonical plan document.
 * @returns UTF-8 BLOB bytes of the document.
 */
export function encodePlanCanonical(text: string): Result<Uint8Array> {
  const checked = checkPlanCanonical(text)
  if (!checked.ok) return checked
  if (UTF8.encode(text).byteLength > PLAN_CANONICAL_MAX_BYTES) {
    return fail('store-invariant', `plan document exceeds ${PLAN_CANONICAL_MAX_BYTES} bytes`)
  }
  return ok(UTF8.encode(text))
}

function checkPlanCanonical(text: string): Result<string> {
  if (!isLosslessText(text) || text.length === 0 || UTF8.encode(text).byteLength > PLAN_CANONICAL_MAX_BYTES) {
    return fail('store-invariant', 'plan document must be bounded lossless UTF-8 text')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return fail('store-invariant', 'plan document is not valid JSON')
  }
  if (!isPlainRecord(parsed)) return fail('store-invariant', 'plan document must be a JSON object')
  return ok(text)
}

/**
 * Decode a stored plan document and verify its bounded JSON object form.
 * @param value SQLite BLOB value.
 * @returns Verbatim canonical plan document text.
 */
export function decodePlanCanonical(value: unknown): Result<string> {
  if (!(value instanceof Uint8Array)) return fail('store-corrupt', 'plan column is not a BLOB')
  if (value.byteLength === 0 || value.byteLength > PLAN_CANONICAL_MAX_BYTES) {
    return fail('store-corrupt', `plan column has invalid byte length ${value.byteLength}`)
  }
  let text: string
  try {
    text = STRICT_UTF8.decode(value)
  } catch {
    return fail('store-corrupt', 'plan column is not valid UTF-8')
  }
  if (!isLosslessText(text)) return fail('store-corrupt', 'plan column is not lossless text')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return fail('store-corrupt', 'plan column is not valid JSON')
  }
  if (!isPlainRecord(parsed)) return fail('store-corrupt', 'plan column must be a JSON object')
  return ok(text)
}

/**
 * Validate and encode receipt summary lines as canonical JSON bytes.
 * @param lines Non-empty list of non-empty lossless summary lines.
 * @returns Canonical JSON BLOB bytes of the array.
 */
export function encodeSummary(lines: readonly string[]): Result<Uint8Array> {
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > SUMMARY_MAX_LINES) {
    return fail('store-invariant', `receipt summary must contain 1..${SUMMARY_MAX_LINES} lines`)
  }
  for (const line of lines) {
    if (!nonEmptyText(line, SHORT_TEXT_MAX_BYTES * 4)) {
      return fail('store-invariant', 'receipt summary lines must be non-empty lossless text')
    }
  }
  const text = canonicalJson(lines)
  const bytes = UTF8.encode(text)
  if (bytes.byteLength > SUMMARY_MAX_BYTES) {
    return fail('store-invariant', `receipt summary exceeds ${SUMMARY_MAX_BYTES} bytes`)
  }
  return ok(bytes)
}

/**
 * Decode and validate stored receipt summary bytes.
 * @param value SQLite BLOB value.
 * @returns Canonical JSON summary text and decoded lines.
 */
export function decodeSummary(value: unknown): Result<{ text: string; lines: readonly string[] }> {
  if (!(value instanceof Uint8Array)) return fail('store-corrupt', 'receipt summary column is not a BLOB')
  if (value.byteLength === 0 || value.byteLength > SUMMARY_MAX_BYTES) {
    return fail('store-corrupt', `receipt summary column has invalid byte length ${value.byteLength}`)
  }
  let text: string
  try {
    text = STRICT_UTF8.decode(value)
  } catch {
    return fail('store-corrupt', 'receipt summary column is not valid UTF-8')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return fail('store-corrupt', 'receipt summary column is not valid JSON')
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > SUMMARY_MAX_LINES) {
    return fail('store-corrupt', 'receipt summary column is not a bounded non-empty array')
  }
  if (canonicalJson(parsed) !== text) return fail('store-corrupt', 'receipt summary column is not canonical JSON')
  const lines: string[] = []
  for (const entry of parsed) {
    if (!nonEmptyText(entry, SHORT_TEXT_MAX_BYTES * 4)) {
      return fail('store-corrupt', 'receipt summary entry is not non-empty lossless text')
    }
    lines.push(entry)
  }
  return ok({ text, lines })
}

function decodeCanonicalObject(value: unknown, maxBytes: number, label: string): Result<Record<string, unknown>> {
  if (!(value instanceof Uint8Array)) return fail('store-corrupt', `${label}: value is not a BLOB`)
  if (value.byteLength === 0 || value.byteLength > maxBytes) {
    return fail('store-corrupt', `${label}: invalid byte length ${value.byteLength}`)
  }
  let text: string
  try {
    text = STRICT_UTF8.decode(value)
  } catch {
    return fail('store-corrupt', `${label}: value is not valid UTF-8`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return fail('store-corrupt', `${label}: value is not valid JSON`)
  }
  if (!isPlainRecord(parsed)) return fail('store-corrupt', `${label}: value is not a JSON object`)
  if (canonicalJson(parsed) !== text) return fail('store-corrupt', `${label}: value is not canonical JSON`)
  return ok(parsed)
}

const PHYSICAL_ANCHOR_KEYS = [
  'v',
  'platform',
  'proofKind',
  'format',
  'method',
  'version',
  'canonical',
  'volume',
  'object',
  'reuse',
] as const

function validateAnchorFields(record: Record<string, unknown>, code: 'store-invariant' | 'store-corrupt'): Result<PhysicalAnchor> {
  const platform = record['platform']
  if (!isPlatform(platform)) return fail(code, 'physical anchor has an unknown provider platform')
  const proofKind = record['proofKind']
  const format = record['format']
  const method = record['method']
  const version = record['version']
  const canonical = record['canonical']
  if (!nonEmptyText(proofKind, 128)) return fail(code, 'physical anchor proofKind is invalid')
  if (!nonEmptyText(format, 128)) return fail(code, 'physical anchor format is invalid')
  if (!nonEmptyText(method, 128)) return fail(code, 'physical anchor method is invalid')
  if (!nonEmptyText(version, 128)) return fail(code, 'physical anchor version is invalid')
  if (!nonEmptyText(canonical, PATH_TEXT_MAX_BYTES)) return fail(code, 'physical anchor canonical is invalid')
  const volume = hashText(record['volume'])
  const object = hashText(record['object'])
  const reuse = hashText(record['reuse'])
  if (volume === null || object === null || reuse === null) {
    return fail(code, 'physical anchor digests must be 64 lowercase hexadecimal characters')
  }
  return ok({ platform, proofKind, format, method, version, canonical, volume, object, reuse })
}

/**
 * Encode a physical anchor BLOB as a strict versioned canonical JSON record.
 * @param anchor Physical anchor provenance.
 * @returns Versioned canonical JSON BLOB bytes.
 */
export function encodePhysicalAnchor(anchor: PhysicalAnchor): Result<Uint8Array> {
  const record: unknown = anchor
  if (!isPlainRecord(record)) return fail('store-invariant', 'physical anchor must be a plain record')
  const expected = PHYSICAL_ANCHOR_KEYS.filter(key => key !== 'v')
  if (!exactKeys(record, expected)) return fail('store-invariant', 'physical anchor has missing or extra fields')
  const fields = validateAnchorFields(record, 'store-invariant')
  if (!fields.ok) return fields
  const text = canonicalJson({ v: PHYSICAL_ANCHOR_CODEC_VERSION, ...fields.value })
  const bytes = UTF8.encode(text)
  if (bytes.byteLength > PHYSICAL_ANCHOR_MAX_BYTES) return fail('store-invariant', 'physical anchor exceeds the encoded size limit')
  return ok(bytes)
}

/**
 * Decode a physical anchor BLOB, rejecting extra fields, unknown providers,
 * bad digest lengths, invalid enums and non-canonical bytes.
 * @param value SQLite BLOB value.
 * @returns Decoded physical anchor.
 */
export function decodePhysicalAnchor(value: unknown): Result<PhysicalAnchor> {
  const decoded = decodeCanonicalObject(value, PHYSICAL_ANCHOR_MAX_BYTES, 'physical anchor')
  if (!decoded.ok) return decoded
  const record = decoded.value
  if (!exactKeys(record, PHYSICAL_ANCHOR_KEYS)) {
    return fail('store-corrupt', 'physical anchor has missing or extra fields')
  }
  if (record['v'] !== PHYSICAL_ANCHOR_CODEC_VERSION) {
    return fail('store-corrupt', `physical anchor has unsupported codec version ${String(record['v'])}`)
  }
  return validateAnchorFields(record, 'store-corrupt')
}

const REMOTE_ACTIONS_KEYS = ['v', 'actions'] as const

function validateRemoteActionList(value: unknown, code: 'store-invariant' | 'store-corrupt'): Result<readonly RemoteAction[]> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 3) {
    return fail(code, 'remote actions must contain one to three entries')
  }
  const seen = new Set<RemoteAction>()
  const actions: RemoteAction[] = []
  for (const entry of value) {
    if (!isRemoteAction(entry)) return fail(code, `remote action is not a valid enum value: ${String(entry)}`)
    if (seen.has(entry)) return fail(code, `remote action is duplicated: ${entry}`)
    seen.add(entry)
    actions.push(entry)
  }
  return ok(actions)
}

/**
 * Encode remote grant actions as a strict versioned canonical JSON record.
 * @param actions Non-empty unique list of remote actions.
 * @returns Versioned canonical JSON BLOB bytes.
 */
export function encodeRemoteActions(actions: readonly RemoteAction[]): Result<Uint8Array> {
  const validated = validateRemoteActionList(actions, 'store-invariant')
  if (!validated.ok) return validated
  const bytes = UTF8.encode(canonicalJson({ v: REMOTE_ACTIONS_CODEC_VERSION, actions: validated.value }))
  if (bytes.byteLength > REMOTE_ACTIONS_MAX_BYTES) return fail('store-invariant', 'remote actions exceed the encoded size limit')
  return ok(bytes)
}

/**
 * Decode remote grant actions BLOB.
 * @param value SQLite BLOB value.
 * @returns Decoded remote actions.
 */
export function decodeRemoteActions(value: unknown): Result<readonly RemoteAction[]> {
  const decoded = decodeCanonicalObject(value, REMOTE_ACTIONS_MAX_BYTES, 'remote actions')
  if (!decoded.ok) return decoded
  const record = decoded.value
  if (!exactKeys(record, REMOTE_ACTIONS_KEYS)) return fail('store-corrupt', 'remote actions have missing or extra fields')
  if (record['v'] !== REMOTE_ACTIONS_CODEC_VERSION) {
    return fail('store-corrupt', `remote actions have unsupported codec version ${String(record['v'])}`)
  }
  const actions = validateRemoteActionList(record['actions'], 'store-corrupt')
  if (!actions.ok) return actions
  return ok(actions.value)
}

const DOMAIN_KEYS = ['key', 'scope', 'version', 'use', 'routes'] as const
const DOMAIN_KEY_KEYS = ['store', 'primarySpelling'] as const
const DOMAIN_ROUTE_KEYS = ['id', 'class'] as const
const DOMAIN_USES = ['grant', 'protect', 'both'] as const
const ROUTE_CLASSES = ['ordered', 'local'] as const

function validateDomainList(value: unknown, code: 'store-invariant' | 'store-corrupt'): Result<readonly AdmissionDomain[]> {
  if (!Array.isArray(value) || value.length > 64) {
    return fail(code, 'admission domains must be an array of at most 64 entries')
  }
  const seenKeys = new Set<string>()
  const domains: AdmissionDomain[] = []
  for (const entry of value) {
    if (!isPlainRecord(entry) || !exactKeys(entry, DOMAIN_KEYS)) {
      return fail(code, 'admission domain has missing or extra fields')
    }
    const rawKey = entry['key']
    if (!isPlainRecord(rawKey) || !exactKeys(rawKey, DOMAIN_KEY_KEYS)) {
      return fail(code, 'admission domain key has missing or extra fields')
    }
    const store = rawKey['store']
    const primarySpelling = rawKey['primarySpelling']
    if (!nonEmptyText(store, SHORT_TEXT_MAX_BYTES)) return fail(code, 'admission domain key store is invalid')
    if (!nonEmptyText(primarySpelling, PATH_TEXT_MAX_BYTES)) {
      return fail(code, 'admission domain key primarySpelling is invalid')
    }
    const keyIdentity = `${store}\0${primarySpelling}`
    if (seenKeys.has(keyIdentity)) return fail(code, 'admission domains contain a duplicate workspace key')
    seenKeys.add(keyIdentity)
    const scope = hashText(entry['scope'])
    if (scope === null) return fail(code, 'admission domain scope must be a SHA-256 digest')
    const version = entry['version']
    if (!validU64(version)) return fail(code, 'admission domain version is not a canonical SQLite-range U64')
    const use = entry['use']
    if (typeof use !== 'string' || !DOMAIN_USES.includes(use as (typeof DOMAIN_USES)[number])) {
      return fail(code, 'admission domain use is not a valid enum value')
    }
    const rawRoutes = entry['routes']
    if (!Array.isArray(rawRoutes) || rawRoutes.length === 0 || rawRoutes.length > 64) {
      return fail(code, 'admission domain routes must contain 1..64 entries')
    }
    const routeIds = new Set<string>()
    const routes: AdmissionDomainRoute[] = []
    for (const rawRoute of rawRoutes) {
      if (!isPlainRecord(rawRoute) || !exactKeys(rawRoute, DOMAIN_ROUTE_KEYS)) {
        return fail(code, 'admission domain route has missing or extra fields')
      }
      const id = rawRoute['id']
      const routeClass = rawRoute['class']
      if (!nonEmptyText(id, SHORT_TEXT_MAX_BYTES)) return fail(code, 'admission domain route id is invalid')
      if (routeIds.has(id)) return fail(code, 'admission domain routes contain a duplicate id')
      routeIds.add(id)
      if (typeof routeClass !== 'string' || !ROUTE_CLASSES.includes(routeClass as (typeof ROUTE_CLASSES)[number])) {
        return fail(code, 'admission domain route class is not a valid enum value')
      }
      routes.push({ id: id as Id, class: routeClass as (typeof ROUTE_CLASSES)[number] })
    }
    domains.push({
      key: { store: store as StoreId, primarySpelling },
      scope,
      version: version as U64,
      use: use as AdmissionDomain['use'],
      routes,
    })
  }
  return ok(domains)
}

/**
 * Encode Host risk-domain registrations as a strict versioned canonical JSON
 * record.
 * @param domains Admission domains in registration order.
 * @returns Versioned canonical JSON BLOB bytes.
 */
export function encodeAdmissionDomains(domains: readonly AdmissionDomain[]): Result<Uint8Array> {
  const validated = validateDomainList(domains, 'store-invariant')
  if (!validated.ok) return validated
  const bytes = UTF8.encode(canonicalJson({ v: ADMISSION_DOMAINS_CODEC_VERSION, domains: validated.value }))
  if (bytes.byteLength > ADMISSION_DOMAINS_MAX_BYTES) {
    return fail('store-invariant', 'admission domains exceed the encoded size limit')
  }
  return ok(bytes)
}

/**
 * Decode a host_run admission domains BLOB.
 * @param value SQLite BLOB value.
 * @returns Decoded admission domains.
 */
export function decodeAdmissionDomains(value: unknown): Result<readonly AdmissionDomain[]> {
  const decoded = decodeCanonicalObject(value, ADMISSION_DOMAINS_MAX_BYTES, 'admission domains')
  if (!decoded.ok) return decoded
  const record = decoded.value
  if (!exactKeys(record, ['v', 'domains'])) return fail('store-corrupt', 'admission domains have missing or extra fields')
  if (record['v'] !== ADMISSION_DOMAINS_CODEC_VERSION) {
    return fail('store-corrupt', `admission domains have unsupported codec version ${String(record['v'])}`)
  }
  return validateDomainList(record['domains'], 'store-corrupt')
}

/**
 * Validate a Host run ID or other short non-empty lossless identifier.
 * @param value Candidate value.
 * @returns True for a bounded non-empty lossless identifier.
 */
export function isShortIdentifier(value: unknown): value is string {
  return nonEmptyText(value, SHORT_TEXT_MAX_BYTES)
}

/**
 * Validate a path-like non-empty lossless string.
 * @param value Candidate value.
 * @returns True for a bounded non-empty lossless path.
 */
export function isPathText(value: unknown): value is string {
  return nonEmptyText(value, PATH_TEXT_MAX_BYTES)
}

/**
 * Check that a nullable identifier field is either null or a short identifier.
 * @param value Candidate value.
 * @returns True for null or a bounded non-empty lossless identifier.
 */
export function isNullableIdentifier(value: unknown): value is string | null {
  return nullableNonEmptyText(value, SHORT_TEXT_MAX_BYTES)
}

/**
 * Encode an identifier as UTF-8 BLOB bytes.
 * @param value Non-empty lossless identifier.
 * @returns UTF-8 BLOB bytes.
 */
export function encodeIdentifier(value: string): Result<Uint8Array> {
  return encodeIdent(value)
}

/**
 * Decode an identifier BLOB.
 * @param value SQLite BLOB value.
 * @returns Decoded identifier.
 */
export function decodeIdentifier(value: unknown): Result<Id> {
  return decodeIdent(value)
}

/**
 * Encode a path-like text value as UTF-8 BLOB bytes.
 * @param value Non-empty lossless path text.
 * @returns UTF-8 BLOB bytes.
 */
export function encodePathText(value: string): Result<Uint8Array> {
  return encodeLosslessText(value, PATH_TEXT_MAX_BYTES)
}

/**
 * Decode a path-like text BLOB.
 * @param value SQLite BLOB value.
 * @returns Decoded path text.
 */
export function decodePathText(value: unknown): Result<string> {
  return decodeLosslessText(value, PATH_TEXT_MAX_BYTES)
}

/**
 * Check that a value is a lowercase SHA-256 hex digest.
 * @param value Candidate value.
 * @returns True for exactly 64 lowercase hexadecimal characters.
 */
export function isHashText(value: unknown): value is Hash {
  return hashText(value) !== null
}

/**
 * Decode a SQLite INTEGER column value read with BigInt semantics into a canonical U64.
 * @param value SQLite INTEGER value.
 * @returns Canonical U64 spelling.
 */
export function decodeSqlU64(value: unknown): Result<U64> {
  if (typeof value === 'bigint' || typeof value === 'number') return decodeU64(value)
  return fail('store-corrupt', 'integer column is not numeric')
}

/**
 * Encode an optional digest as a nullable 32-byte BLOB.
 * @param value Digest or null.
 * @returns 32-byte BLOB or null.
 */
export function encodeNullableDigest(value: Hash | null): Result<Uint8Array | null> {
  if (value === null) return ok(null)
  return encodeDigest(value)
}

/**
 * Decode a nullable 32-byte digest BLOB.
 * @param value SQLite BLOB value or null.
 * @returns Decoded digest or null.
 */
export function decodeNullableDigest(value: unknown): Result<Hash | null> {
  if (value === null || value === undefined) return ok(null)
  return decodeDigest(value)
}
