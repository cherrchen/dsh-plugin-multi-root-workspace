/**
 * Strict decoding of legacy JSON registry documents for native-safe migration.
 *
 * The module is pure: it reads only the provided bytes and never touches the
 * filesystem, clock or database. Two legacy documents are decoded:
 *
 * - `multi_root_workspace.json`: primary-root keyed `roots` records whose
 *   access is encoded by which of `recordedPath` (inherit),
 *   `readOnlyRecordedPath` (read-only) or `readWriteRecordedPath`
 *   (read-write) holds the recorded directory;
 * - `multi_root_workspace_remote.json`: primary-root keyed remote
 *   registration records with their verified target and binding digest.
 *
 * Decoding is fail-closed and lossless:
 *
 * - a record with zero, several, malformed or non-canonical grant fields is
 *   isolated with its index, workspace key, denial code and raw canonical
 *   JSON; it is never partially imported;
 * - duplicate root ids inside one workspace isolate every record of that id;
 * - a claimed root that already exists under its own spelling is never merged
 *   with a canonical-key record set;
 * - canonical-key records are copied once to the original spelling supplied by
 *   an explicit claim, and the old key is retained as an empty tombstone;
 * - the raw-byte SHA-256 of every decoded document is returned so the caller
 *   can record the source digest before any import.
 *
 * Isolation never deletes evidence: the original document remains the record
 * of truth and the caller must repair it under a new operation before a
 * corrupted set can be declared imported.
 */

import { createHash } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { TextDecoder, TextEncoder } from 'node:util'
import type { RemoteAction } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Access, Hash, Id, Platform } from '@dsh-plugin-multi-root-workspace/domain'
import { isLosslessText, isValidUuid, isSha256Hex, validateCanonicalPath } from '@dsh-plugin-multi-root-workspace/domain'

/** Legacy local-root JSON domain name (also the file stem). */
export const LEGACY_LOCAL_DOMAIN = 'multi_root_workspace'
/** Legacy remote-grant JSON domain name (also the file stem). */
export const LEGACY_REMOTE_DOMAIN = 'multi_root_workspace_remote'
/** Domain version accepted by the legacy JSON backend; only exact 1 is decodable. */
export const LEGACY_DOMAIN_VERSION = 1
/** Table name of the legacy local-root domain. */
export const LEGACY_LOCAL_TABLE = 'roots'
/** Table name of the legacy remote-grant domain. */
export const LEGACY_REMOTE_TABLE = 'grants'
/** Maximum legacy display-alias length, matching the legacy add-time rule. */
export const LEGACY_MAX_ALIAS_LENGTH = 120
/** Maximum length of a legacy `aliasId` value. */
export const LEGACY_MAX_ALIAS_ID_LENGTH = 48
/**
 * Actions a migrated remote registration carries. Legacy grants did not
 * enumerate actions, so the migration records the complete legacy remote
 * action universe; the deployment manifest binding is still revalidated at
 * admission before any operation is admitted.
 */
export const LEGACY_REMOTE_ACTIONS: readonly RemoteAction[] = ['read', 'write', 'exec']
/** Reserved digest the legacy writer stored to withhold a remote grant. */
export const LEGACY_WITHHELD_BINDING_DIGEST: Hash = '0'.repeat(64) as Hash

/** Denial codes produced when a whole legacy document cannot be decoded. */
export type LegacyDenialCode =
  | 'invalid-legacy-json'
  | 'legacy-domain-mismatch'
  | 'invalid-legacy-record'
  | 'legacy-conflict'
  | 'legacy-source-unsupported'

/** Per-entry isolation codes recorded for records that cannot be imported. */
export type LegacyRecordCode =
  | 'invalid-workspace'
  | 'unclaimed-legacy-key'
  | 'legacy-conflict'
  | 'invalid-legacy-record'
  | 'unknown-field'
  | 'invalid-id'
  | 'duplicate-id'
  | 'missing-grant'
  | 'ambiguous-grant'
  | 'invalid-grant'
  | 'non-lossless-spelling'
  | 'not-absolute'
  | 'unsupported-path'
  | 'invalid-path'
  | 'invalid-added-at'
  | 'invalid-remote-grant'
  | 'invalid-digest'
  | 'invalid-grant-id'
  | 'duplicate-remote-grant'

/** Whole-document denial with the raw-byte digest it was derived from. */
export type LegacyDenial = Readonly<{
  code: LegacyDenialCode
  message: string
  sourceDigest: Hash
}>

/** One isolated legacy entry, retaining its index, workspace and original value. */
export type LegacyIsolatedEntry = Readonly<{
  kind: 'root' | 'workspace' | 'remote-grant' | 'claim'
  workspaceKey: string | null
  index: number | null
  code: LegacyRecordCode
  message: string
  /** Canonical JSON of the original entry, or null when it is not representable. */
  raw: string | null
}>

/** Successful decode: every entry was valid and losslessly importable. */
export type LegacyDecodeSuccess<T> = Readonly<{
  ok: true
  value: T
  sourceDigest: Hash
}>

/** Failed decode: the denial, every isolated entry, and valid parts kept for inspection only. */
export type LegacyDecodeFailure<T> = Readonly<{
  ok: false
  error: LegacyDenial
  sourceDigest: Hash
  isolated: readonly LegacyIsolatedEntry[]
  /** Valid entries decoded before the failure; never sufficient for an import. */
  partial: T | null
}>

/** Result of decoding one legacy document. */
export type LegacyDecodeResult<T> = LegacyDecodeSuccess<T> | LegacyDecodeFailure<T>

/** Any JSON value accepted by the strict parser. */
export type LegacyJsonValue =
  | null
  | boolean
  | number
  | string
  | LegacyJsonValue[]
  | { [key: string]: LegacyJsonValue }

/** Raw optional metadata values retained for evidence when they could not be normalized. */
export type LegacyRawMetadata = Readonly<{
  alias?: LegacyJsonValue
  aliasId?: LegacyJsonValue
  skillsEnabled?: LegacyJsonValue
}>

/** Warning codes for supplied legacy metadata that was withheld instead of guessed. */
export type LegacyMetadataWarningCode =
  | 'invalid-alias'
  | 'invalid-alias-id'
  | 'duplicate-alias-id'
  | 'invalid-skills-enabled'
  | 'alias-id-unavailable'

/** One metadata warning attached to a decoded root. */
export type LegacyMetadataWarning = Readonly<{
  code: LegacyMetadataWarningCode
  message: string
}>

/**
 * One decoded legacy root, normalized to the single Stored access enum.
 *
 * `position` is the index in the legacy `roots` array and preserves display
 * order. `alias`, `aliasId` and `skillsEnabled` are the resolved metadata:
 * missing values follow the legacy migration defaults, while supplied
 * malformed values are withheld (aliasId omitted, skills disabled) and kept in
 * `rawMetadata` plus `metadataWarnings`.
 */
export type LegacyStoredRoot = Readonly<{
  id: Id
  /** Original membership spelling, byte-for-byte as stored. */
  path: string
  access: Access
  /** The recorded canonical target the grant is pinned to. */
  recordedPath: string
  alias?: string
  aliasId?: string
  skillsEnabled: boolean
  rawMetadata: LegacyRawMetadata
  addedAt: string
  position: number
  metadataWarnings: readonly LegacyMetadataWarning[]
}>

/**
 * Explicit claim mapping one legacy stored key to the original primary
 * spelling that owns the target WorkspaceKey. When `legacyKey` is omitted the
 * spelling itself is the stored key. The caller is responsible for proving the
 * mapping (for example that the stored key is the legacy canonical spelling of
 * the original spelling) before passing a claim.
 */
export type LegacyWorkspaceClaim = Readonly<{
  /** Original session primary spelling; becomes the target WorkspaceKey spelling. */
  primarySpelling: string
  /** Stored legacy key whose records are claimed; defaults to `primarySpelling`. */
  legacyKey?: string
}>

/**
 * One workspace decoded from a legacy local registry.
 *
 * A workspace with `tombstone: true` and no entries is the retained empty
 * record of a legacy key: it must be created without members so that no
 * earlier record set can be re-read under that key.
 */
export type LegacyLocalWorkspace = Readonly<{
  primarySpelling: string
  /** Stored keys the entries came from; empty when the spelling had no record. */
  sourceKeys: readonly string[]
  entries: readonly LegacyStoredRoot[]
  tombstone: boolean
  /** True when the legacy document itself held a record under `primarySpelling`. */
  direct: boolean
  /** True when the claimed source key existed in the document. */
  present: boolean
}>

/** Decoded legacy local-root registry. */
export type LegacyLocalRegistry = Readonly<{
  platform: Platform
  workspaces: readonly LegacyLocalWorkspace[]
  /** Stored keys present in the document, in source order. */
  storedKeys: readonly string[]
}>

/** Verified remote target as the legacy verifier proved it at registration time. */
export type LegacyVerifiedTarget = Readonly<{ kind: 'object' | 'path'; value: string }>

/**
 * One decoded legacy remote registration.
 *
 * `state` is `withheld` only for the reserved all-zero digest; a non-zero
 * digest is `registered` against its recorded binding and is revalidated
 * against the deployment manifest before any admission.
 */
export type LegacyRemoteGrant = Readonly<{
  environmentId: Id
  rootId: Id
  displayPath: string
  verifiedTarget: LegacyVerifiedTarget
  configVersion: string
  bindingDigest: Hash
  addedAt: string
  /** Durable incarnation when the old writer recorded one; null for old rows. */
  grantId: Id | null
  state: 'registered' | 'withheld'
  actions: readonly RemoteAction[]
  position: number
}>

/** One workspace's decoded remote registrations. */
export type LegacyRemoteWorkspace = Readonly<{
  primarySpelling: string
  sourceKeys: readonly string[]
  grants: readonly LegacyRemoteGrant[]
}>

/** Decoded legacy remote-grant registry. */
export type LegacyRemoteRegistry = Readonly<{
  platform: Platform
  workspaces: readonly LegacyRemoteWorkspace[]
  /** Stored keys present in the document, in source order. */
  storedKeys: readonly string[]
}>

const MAX_JSON_DEPTH = 64
const ALIAS_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}
const ROOT_RECORD_FIELDS = [
  'id', 'path', 'recordedPath', 'readOnlyRecordedPath', 'readWriteRecordedPath',
  'alias', 'aliasId', 'skillsEnabled', 'addedAt',
] as const
const REMOTE_GRANT_FIELDS = [
  'environmentId', 'rootId', 'displayPath', 'verifiedTarget', 'configVersion',
  'bindingDigest', 'addedAt', 'grantId',
] as const
const ENVELOPE_FIELDS = ['unit', 'global', 'tables'] as const
const UNIT_FIELDS = ['name', 'version'] as const

/* -------------------------------------------------------------------------- */
/* Strict JSON parser                                                         */
/* -------------------------------------------------------------------------- */

class LegacyJsonSyntaxError extends Error {
  constructor(message: string, offset: number) {
    super(`${message} at offset ${offset}`)
    this.name = 'LegacyJsonSyntaxError'
  }
}

/** Strict RFC 8259 parser: rejects duplicate keys, `__proto__`, unsafe integers and deep nesting. */
class StrictJsonParser {
  private index = 0
  private readonly text: string

  constructor(text: string) {
    this.text = text
  }

  parseDocument(): LegacyJsonValue {
    this.skipWhitespace()
    if (this.index >= this.text.length) this.fail('empty document')
    const value = this.parseValue(0)
    this.skipWhitespace()
    if (this.index !== this.text.length) this.fail('unexpected trailing content')
    return value
  }

  private fail(message: string): never {
    throw new LegacyJsonSyntaxError(message, this.index)
  }

  private skipWhitespace(): void {
    for (;;) {
      const char = this.text.charAt(this.index)
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r') this.index += 1
      else return
    }
  }

  private expect(char: string): void {
    if (this.text.charAt(this.index) !== char) this.fail(`expected ${JSON.stringify(char)}`)
    this.index += 1
  }

  private parseValue(depth: number): LegacyJsonValue {
    if (depth > MAX_JSON_DEPTH) this.fail('nesting exceeds the maximum depth')
    const char = this.text.charAt(this.index)
    if (char === '') this.fail('unexpected end of document')
    if (char === '{') return this.parseObject(depth)
    if (char === '[') return this.parseArray(depth)
    if (char === '"') return this.parseString()
    if (char === 't') return this.parseLiteral('true', true)
    if (char === 'f') return this.parseLiteral('false', false)
    if (char === 'n') return this.parseLiteral('null', null)
    if (char === '-' || (char >= '0' && char <= '9')) return this.parseNumber()
    this.fail(`unexpected character ${JSON.stringify(char)}`)
  }

  private parseLiteral<T extends LegacyJsonValue>(literal: string, value: T): T {
    if (!this.text.startsWith(literal, this.index)) this.fail(`expected ${literal}`)
    this.index += literal.length
    return value
  }

  private parseObject(depth: number): { [key: string]: LegacyJsonValue } {
    this.index += 1
    const result: { [key: string]: LegacyJsonValue } = {}
    this.skipWhitespace()
    if (this.text.charAt(this.index) === '}') {
      this.index += 1
      return result
    }
    for (;;) {
      this.skipWhitespace()
      if (this.text.charAt(this.index) !== '"') this.fail('expected an object key')
      const key = this.parseString()
      if (key === '__proto__') this.fail('the "__proto__" key is not accepted')
      if (Object.hasOwn(result, key)) this.fail(`duplicate object key ${JSON.stringify(key)}`)
      this.skipWhitespace()
      this.expect(':')
      this.skipWhitespace()
      result[key] = this.parseValue(depth + 1)
      this.skipWhitespace()
      const next = this.text.charAt(this.index)
      if (next === ',') {
        this.index += 1
        continue
      }
      if (next === '}') {
        this.index += 1
        return result
      }
      this.fail('expected "," or "}" in object')
    }
  }

  private parseArray(depth: number): LegacyJsonValue[] {
    this.index += 1
    const result: LegacyJsonValue[] = []
    this.skipWhitespace()
    if (this.text.charAt(this.index) === ']') {
      this.index += 1
      return result
    }
    for (;;) {
      this.skipWhitespace()
      result.push(this.parseValue(depth + 1))
      this.skipWhitespace()
      const next = this.text.charAt(this.index)
      if (next === ',') {
        this.index += 1
        continue
      }
      if (next === ']') {
        this.index += 1
        return result
      }
      this.fail('expected "," or "]" in array')
    }
  }

  private parseString(): string {
    this.index += 1
    let out = ''
    for (;;) {
      if (this.index >= this.text.length) this.fail('unterminated string')
      const char = this.text.charAt(this.index)
      if (char === '"') {
        this.index += 1
        return out
      }
      if (char === '\\') {
        this.index += 1
        const escape = this.text.charAt(this.index)
        switch (escape) {
          case '"': out += '"'; this.index += 1; break
          case '\\': out += '\\'; this.index += 1; break
          case '/': out += '/'; this.index += 1; break
          case 'b': out += '\b'; this.index += 1; break
          case 'f': out += '\f'; this.index += 1; break
          case 'n': out += '\n'; this.index += 1; break
          case 'r': out += '\r'; this.index += 1; break
          case 't': out += '\t'; this.index += 1; break
          case 'u': {
            const hex = this.text.slice(this.index + 1, this.index + 5)
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('invalid unicode escape')
            out += String.fromCharCode(Number.parseInt(hex, 16))
            this.index += 5
            break
          }
          default:
            this.fail(`invalid escape ${JSON.stringify(escape)}`)
        }
        continue
      }
      const code = char.charCodeAt(0)
      if (code < 0x20) this.fail('unescaped control character in string')
      out += char
      this.index += 1
    }
  }

  private parseNumber(): number {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(this.text.slice(this.index))
    if (match === null) this.fail('invalid number')
    const numeric = Number(match[0])
    if (!Number.isFinite(numeric)) this.fail('number is not finite')
    if (Number.isInteger(numeric) && !Number.isSafeInteger(numeric)) this.fail('integer exceeds the lossless range')
    this.index += match[0].length
    return numeric
  }
}

function parseStrictJson(text: string): { ok: true; value: LegacyJsonValue } | { ok: false; message: string } {
  try {
    return { ok: true, value: new StrictJsonParser(text).parseDocument() }
  } catch (error) {
    if (error instanceof LegacyJsonSyntaxError) return { ok: false, message: error.message }
    throw error
  }
}

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* -------------------------------------------------------------------------- */

function sha256Bytes(bytes: Uint8Array): Hash {
  return createHash('sha256').update(bytes).digest('hex') as Hash
}

function isJsonObject(value: LegacyJsonValue): value is { [key: string]: LegacyJsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ownValue(object: { [key: string]: LegacyJsonValue }, key: string): { present: false } | { present: true; value: LegacyJsonValue } {
  const value = object[key]
  return value === undefined ? { present: false } : { present: true, value }
}

type OwnValue = ReturnType<typeof ownValue>

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function asId(value: string): Id {
  return value as Id
}

function rawJsonOf(value: LegacyJsonValue): string {
  return canonicalJson(value)
}

function isolatedEntry(
  kind: LegacyIsolatedEntry['kind'],
  workspaceKey: string | null,
  index: number | null,
  code: LegacyRecordCode,
  message: string,
  raw: string | null,
): LegacyIsolatedEntry {
  return { kind, workspaceKey, index, code, message, raw }
}

function isolateSorted(entries: readonly LegacyIsolatedEntry[]): readonly LegacyIsolatedEntry[] {
  return [...entries].sort((left, right) =>
    compareText(left.kind, right.kind)
    || compareText(left.workspaceKey ?? '', right.workspaceKey ?? '')
    || (left.index ?? -1) - (right.index ?? -1)
    || compareText(left.code, right.code)
    || compareText(left.message, right.message)
    || compareText(left.raw ?? '', right.raw ?? ''))
}

function pathIssue(path: string, platform: Platform, field: string): { code: LegacyRecordCode; message: string } | null {
  if (!isLosslessText(path)) {
    return { code: 'non-lossless-spelling', message: `${field} is not a lossless spelling` }
  }
  const checked = validateCanonicalPath(path, platform)
  if (checked.ok) return null
  if (checked.error.code === 'unsupported-path') {
    return { code: 'unsupported-path', message: `${field} ${JSON.stringify(path)} is unsupported on ${platform}` }
  }
  return { code: 'not-absolute', message: `${field} ${JSON.stringify(path)} is not a canonical absolute ${platform} path` }
}

function readRawDocument(raw: string | Uint8Array): { ok: true; text: string; digest: Hash } | { ok: false; digest: Hash; message: string } {
  if (typeof raw === 'string') {
    const bytes = new TextEncoder().encode(raw)
    return { ok: true, text: raw, digest: sha256Bytes(bytes) }
  }
  const digest = sha256Bytes(raw)
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
    return { ok: true, text, digest }
  } catch {
    return { ok: false, digest, message: 'the legacy document is not valid UTF-8' }
  }
}

type Envelope = Readonly<{ table: { [key: string]: LegacyJsonValue } }>

function readEnvelope(
  text: string,
  expected: Readonly<{ name: string; table: string }>,
): { ok: true; value: Envelope } | { ok: false; code: LegacyDenialCode; message: string } {
  const parsed = parseStrictJson(text)
  if (!parsed.ok) return { ok: false, code: 'invalid-legacy-json', message: `invalid legacy JSON: ${parsed.message}` }
  if (!isJsonObject(parsed.value)) return { ok: false, code: 'invalid-legacy-json', message: 'the legacy document is not a JSON object' }
  const document = parsed.value
  for (const key of Object.keys(document)) {
    if (!(ENVELOPE_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, code: 'invalid-legacy-json', message: `unknown legacy envelope field ${JSON.stringify(key)}` }
    }
  }
  const unit = ownValue(document, 'unit')
  if (!unit.present || !isJsonObject(unit.value)) {
    return { ok: false, code: 'legacy-domain-mismatch', message: 'the legacy document has no unit descriptor' }
  }
  for (const key of Object.keys(unit.value)) {
    if (!(UNIT_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, code: 'legacy-domain-mismatch', message: `unknown legacy unit field ${JSON.stringify(key)}` }
    }
  }
  const name = ownValue(unit.value, 'name')
  const version = ownValue(unit.value, 'version')
  if (!name.present || typeof name.value !== 'string' || !version.present || typeof version.value !== 'number') {
    return { ok: false, code: 'legacy-domain-mismatch', message: 'the legacy unit descriptor is malformed' }
  }
  if (name.value !== expected.name || version.value !== LEGACY_DOMAIN_VERSION) {
    return {
      ok: false,
      code: 'legacy-domain-mismatch',
      message: `expected legacy domain ${expected.name} version ${LEGACY_DOMAIN_VERSION}, found ${name.value} version ${String(version.value)}`,
    }
  }
  const global = ownValue(document, 'global')
  if (global.present && global.value !== null) {
    return { ok: false, code: 'invalid-legacy-json', message: 'the legacy document carries an unexpected global value' }
  }
  const tables = ownValue(document, 'tables')
  if (!tables.present || !isJsonObject(tables.value)) {
    return { ok: false, code: 'invalid-legacy-json', message: 'the legacy document has no tables object' }
  }
  const tableKeys = Object.keys(tables.value)
  if (tableKeys.length !== 1 || tableKeys[0] !== expected.table) {
    return {
      ok: false,
      code: 'legacy-domain-mismatch',
      message: `the legacy domain must contain exactly the table ${JSON.stringify(expected.table)}`,
    }
  }
  const table = ownValue(tables.value, expected.table)
  if (!table.present || !isJsonObject(table.value)) {
    return { ok: false, code: 'invalid-legacy-json', message: `the legacy table ${JSON.stringify(expected.table)} is not an object` }
  }
  return { ok: true, value: { table: table.value } }
}

function normalizeClaims(rawClaims: readonly LegacyWorkspaceClaim[]): Readonly<{
  claims: readonly Readonly<{ primarySpelling: string; sourceKey: string }>[]
  issues: readonly LegacyIsolatedEntry[]
}> {
  const claims: Array<{ primarySpelling: string; sourceKey: string }> = []
  const issues: LegacyIsolatedEntry[] = []
  const seen = new Set<string>()
  for (let index = 0; index < rawClaims.length; index += 1) {
    const rawClaim = rawClaims[index]!
    const raw = rawJsonOf({ ...rawClaim })
    const primary = rawClaim.primarySpelling
    if (typeof primary !== 'string' || primary === '' || !isLosslessText(primary)) {
      issues.push(isolatedEntry('claim', null, index, 'invalid-workspace', 'a claim needs a non-empty lossless primary spelling', raw))
      continue
    }
    const legacyKey = rawClaim.legacyKey
    if (legacyKey !== undefined && (typeof legacyKey !== 'string' || legacyKey === '' || !isLosslessText(legacyKey))) {
      issues.push(isolatedEntry('claim', primary, index, 'invalid-workspace', 'a claim legacy key must be a non-empty lossless string', raw))
      continue
    }
    if (seen.has(primary)) {
      issues.push(isolatedEntry('claim', primary, index, 'legacy-conflict', `primary spelling ${JSON.stringify(primary)} is claimed more than once`, raw))
      continue
    }
    seen.add(primary)
    claims.push({ primarySpelling: primary, sourceKey: legacyKey ?? primary })
  }
  return { claims, issues }
}

function isAliasIdValid(value: string): boolean {
  return value.length <= LEGACY_MAX_ALIAS_ID_LENGTH && ALIAS_ID_PATTERN.test(value)
}

function aliasIdBase(alias: string | undefined, path: string, platform: Platform): string {
  const name = alias ?? (platform === 'win32' ? win32.basename(path) : posix.basename(path))
  const normalized = name.normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32)
    .replace(/-$/g, '')
  return normalized === '' ? 'root' : normalized
}

function resolveAlias(root: PreRoot): { alias?: string; warning?: LegacyMetadataWarning } {
  if (!root.aliasValue.present) return {}
  const value = root.aliasValue.value
  if (typeof value !== 'string') {
    return { warning: { code: 'invalid-alias', message: 'the supplied alias is not a string and was withheld' } }
  }
  if (value === '') return {}
  if (!isLosslessText(value) || hasControlCharacter(value) || value.length > LEGACY_MAX_ALIAS_LENGTH) {
    return { warning: { code: 'invalid-alias', message: 'the supplied alias is not a valid display alias and was withheld' } }
  }
  return { alias: value }
}

/* -------------------------------------------------------------------------- */
/* Local registry decoding                                                    */
/* -------------------------------------------------------------------------- */

type PreRoot = Readonly<{
  id: string
  path: string
  access: Access
  recordedPath: string
  aliasValue: OwnValue
  aliasIdValue: OwnValue
  skillsValue: OwnValue
  addedAt: string
  position: number
}>

type RawRootDecode =
  | Readonly<{ kind: 'entry'; entry: PreRoot }>
  | Readonly<{ kind: 'isolated'; issue: LegacyIsolatedEntry }>

function decodePreRoot(
  record: { [key: string]: LegacyJsonValue },
  workspaceKey: string,
  index: number,
  platform: Platform,
  duplicatedId: boolean,
): RawRootDecode {
  const raw = rawJsonOf(record)
  const isolate = (code: LegacyRecordCode, message: string): RawRootDecode => ({
    kind: 'isolated',
    issue: isolatedEntry('root', workspaceKey, index, code, message, raw),
  })
  for (const key of Object.keys(record)) {
    if (!(ROOT_RECORD_FIELDS as readonly string[]).includes(key)) {
      return isolate('unknown-field', `the root record carries unknown field ${JSON.stringify(key)}`)
    }
  }
  const idValue = ownValue(record, 'id')
  if (!idValue.present || typeof idValue.value !== 'string' || idValue.value === '' || !isLosslessText(idValue.value)) {
    return isolate('invalid-id', 'the root record has no non-empty lossless id')
  }
  if (duplicatedId) {
    return isolate('duplicate-id', `the id ${JSON.stringify(idValue.value)} is used by more than one record of this workspace`)
  }
  const pathValue = ownValue(record, 'path')
  if (!pathValue.present || typeof pathValue.value !== 'string' || pathValue.value === '') {
    return isolate('invalid-path', 'the root record has no path')
  }
  const pathCheck = pathIssue(pathValue.value, platform, 'path')
  if (pathCheck !== null) return isolate(pathCheck.code, pathCheck.message)

  const grantFields = ['recordedPath', 'readOnlyRecordedPath', 'readWriteRecordedPath'] as const
  const presentGrants: Array<{ access: Access; field: (typeof grantFields)[number]; value: string }> = []
  for (const field of grantFields) {
    const fieldValue = ownValue(record, field)
    if (!fieldValue.present) continue
    if (typeof fieldValue.value !== 'string' || fieldValue.value === '') {
      return isolate('invalid-grant', `the legacy grant field ${field} must be a non-empty string`)
    }
    const access: Access = field === 'recordedPath' ? 'inherit' : field === 'readOnlyRecordedPath' ? 'read-only' : 'read-write'
    presentGrants.push({ access, field, value: fieldValue.value })
  }
  if (presentGrants.length === 0) return isolate('missing-grant', 'the root record declares no grant field')
  if (presentGrants.length > 1) {
    return isolate('ambiguous-grant', `the root record declares more than one grant field: ${presentGrants.map(grant => grant.field).join(', ')}`)
  }
  const only = presentGrants[0]!
  const recordedCheck = pathIssue(only.value, platform, 'recorded grant')
  if (recordedCheck !== null) return isolate(recordedCheck.code, recordedCheck.message)

  const addedAtValue = ownValue(record, 'addedAt')
  if (!addedAtValue.present || typeof addedAtValue.value !== 'string' || addedAtValue.value === '' || !isLosslessText(addedAtValue.value)) {
    return isolate('invalid-added-at', 'the root record has no non-empty lossless addedAt')
  }
  return {
    kind: 'entry',
    entry: {
      id: idValue.value,
      path: pathValue.value,
      access: only.access,
      recordedPath: only.value,
      aliasValue: ownValue(record, 'alias'),
      aliasIdValue: ownValue(record, 'aliasId'),
      skillsValue: ownValue(record, 'skillsEnabled'),
      addedAt: addedAtValue.value,
      position: index,
    },
  }
}

function resolveStoredRoots(preRoots: readonly PreRoot[], platform: Platform): readonly LegacyStoredRoot[] {
  const supplied = preRoots.map((root) => {
    const present = root.aliasIdValue.present
    const valid = present && typeof root.aliasIdValue.value === 'string' && isAliasIdValid(root.aliasIdValue.value)
      ? root.aliasIdValue.value
      : undefined
    return { root, present, valid, malformed: present && valid === undefined }
  })
  const counts = new Map<string, number>()
  for (const item of supplied) {
    if (item.valid === undefined) continue
    counts.set(item.valid, (counts.get(item.valid) ?? 0) + 1)
  }
  const used = new Set<string>(supplied.flatMap(item => item.valid === undefined ? [] : [item.valid]))
  const generated = new Map<number, string>()
  const aliases = supplied.map(item => resolveAlias(item.root))
  const order = supplied.map((_, index) => index).sort((left, right) =>
    compareText(supplied[left]!.root.id, supplied[right]!.root.id) || left - right)
  for (const index of order) {
    const item = supplied[index]!
    if (item.present) continue
    const base = aliasIdBase(aliases[index]?.alias, item.root.path, platform)
    let candidate = base
    if (used.has(candidate)) {
      candidate = `${base}-${sha256Hex(item.root.id).slice(0, 12)}`
    }
    if (used.has(candidate)) continue
    used.add(candidate)
    generated.set(index, candidate)
  }
  const results: LegacyStoredRoot[] = []
  for (let index = 0; index < supplied.length; index += 1) {
    const item = supplied[index]!
    const root = item.root
    const alias = aliases[index]
    const warnings: LegacyMetadataWarning[] = []
    if (alias?.warning !== undefined) warnings.push(alias.warning)
    let aliasId: string | undefined
    if (item.malformed) {
      warnings.push({ code: 'invalid-alias-id', message: 'the supplied aliasId is malformed and was withheld' })
    } else if (item.valid !== undefined) {
      if ((counts.get(item.valid) ?? 0) > 1) {
        warnings.push({ code: 'duplicate-alias-id', message: `the aliasId ${JSON.stringify(item.valid)} is duplicated in this workspace and was withheld` })
      } else {
        aliasId = item.valid
      }
    } else if (!item.present) {
      const generatedId = generated.get(index)
      if (generatedId === undefined) {
        warnings.push({ code: 'alias-id-unavailable', message: 'no deterministic unique aliasId could be derived and Skills were withheld' })
      } else {
        aliasId = generatedId
      }
    }
    const aliasUsable = aliasId !== undefined
    let skillsEnabled: boolean
    if (root.skillsValue.present) {
      const value = root.skillsValue.value
      if (typeof value === 'boolean') {
        skillsEnabled = aliasUsable ? value : false
      } else {
        warnings.push({ code: 'invalid-skills-enabled', message: 'the supplied skillsEnabled is not a boolean and Skills were withheld' })
        skillsEnabled = false
      }
    } else {
      skillsEnabled = root.access === 'read-only' ? false : aliasUsable
    }
    const rawMetadata: LegacyRawMetadata = {
      ...(root.aliasValue.present ? { alias: root.aliasValue.value } : {}),
      ...(root.aliasIdValue.present ? { aliasId: root.aliasIdValue.value } : {}),
      ...(root.skillsValue.present ? { skillsEnabled: root.skillsValue.value } : {}),
    }
    results.push({
      id: asId(root.id),
      path: root.path,
      access: root.access,
      recordedPath: root.recordedPath,
      ...(alias?.alias === undefined ? {} : { alias: alias.alias }),
      ...(aliasId === undefined ? {} : { aliasId }),
      skillsEnabled,
      rawMetadata,
      addedAt: root.addedAt,
      position: root.position,
      metadataWarnings: warnings,
    })
  }
  return results
}

type StoredWorkspaceDecode = Readonly<{
  key: string
  value: LegacyJsonValue
  keyValid: boolean
  issues: readonly LegacyIsolatedEntry[]
  entries: readonly LegacyStoredRoot[]
}>

function decodeStoredLocalWorkspaces(table: { [key: string]: LegacyJsonValue }, platform: Platform): readonly StoredWorkspaceDecode[] {
  const result: StoredWorkspaceDecode[] = []
  for (const key of Object.keys(table)) {
    const value = table[key]
    if (value === undefined) continue
    const issues: LegacyIsolatedEntry[] = []
    const rawWorkspace = rawJsonOf(value)
    const keyCheck = pathIssue(key, platform, 'workspace key')
    if (keyCheck !== null) {
      issues.push(isolatedEntry('workspace', key, null, keyCheck.code, keyCheck.message, rawWorkspace))
      result.push({ key, value, keyValid: false, issues, entries: [] })
      continue
    }
    if (!isJsonObject(value)) {
      issues.push(isolatedEntry('workspace', key, null, 'invalid-workspace', 'the workspace entry is not an object', rawWorkspace))
      result.push({ key, value, keyValid: true, issues, entries: [] })
      continue
    }
    const keys = Object.keys(value)
    if (keys.length !== 1 || keys[0] !== 'roots') {
      issues.push(isolatedEntry('workspace', key, null, 'invalid-workspace', 'the workspace entry must hold exactly a roots array', rawWorkspace))
      result.push({ key, value, keyValid: true, issues, entries: [] })
      continue
    }
    const rootsValue = ownValue(value, 'roots')
    if (!rootsValue.present || !Array.isArray(rootsValue.value)) {
      issues.push(isolatedEntry('workspace', key, null, 'invalid-workspace', 'the workspace roots value is not an array', rawWorkspace))
      result.push({ key, value, keyValid: true, issues, entries: [] })
      continue
    }
    const rawRecords = rootsValue.value
    const idCounts = new Map<string, number>()
    for (const rawRecord of rawRecords) {
      if (!isJsonObject(rawRecord)) continue
      const idValue = ownValue(rawRecord, 'id')
      if (!idValue.present || typeof idValue.value !== 'string' || idValue.value === '') continue
      idCounts.set(idValue.value, (idCounts.get(idValue.value) ?? 0) + 1)
    }
    const preRoots: PreRoot[] = []
    for (let index = 0; index < rawRecords.length; index += 1) {
      const rawRecord = rawRecords[index]!
      if (!isJsonObject(rawRecord)) {
        issues.push(isolatedEntry('root', key, index, 'invalid-legacy-record', 'the root record is not an object', rawJsonOf(rawRecord)))
        continue
      }
      const idValue = ownValue(rawRecord, 'id')
      const duplicatedId = idValue.present && typeof idValue.value === 'string' && (idCounts.get(idValue.value) ?? 0) > 1
      const decoded = decodePreRoot(rawRecord, key, index, platform, duplicatedId)
      if (decoded.kind === 'isolated') issues.push(decoded.issue)
      else preRoots.push(decoded.entry)
    }
    result.push({ key, value, keyValid: true, issues, entries: resolveStoredRoots(preRoots, platform) })
  }
  return result
}

/**
 * Decode one legacy local-root registry document.
 *
 * @param input - raw document bytes (or text), the platform whose path rules
 *   apply, and optional explicit workspace claims.
 * @returns normalized workspaces on success, or a structured denial with every
 *   isolated entry and valid partial data (never importable as-is).
 */
export function decodeLegacyLocalRegistry(input: Readonly<{
  raw: string | Uint8Array
  platform: Platform
  claims?: readonly LegacyWorkspaceClaim[]
}>): LegacyDecodeResult<LegacyLocalRegistry> {
  const read = readRawDocument(input.raw)
  if (!read.ok) {
    return {
      ok: false,
      sourceDigest: read.digest,
      error: { code: 'invalid-legacy-json', message: read.message, sourceDigest: read.digest },
      isolated: [],
      partial: null,
    }
  }
  const envelope = readEnvelope(read.text, { name: LEGACY_LOCAL_DOMAIN, table: LEGACY_LOCAL_TABLE })
  if (!envelope.ok) {
    return {
      ok: false,
      sourceDigest: read.digest,
      error: { code: envelope.code, message: envelope.message, sourceDigest: read.digest },
      isolated: [],
      partial: null,
    }
  }
  const stored = decodeStoredLocalWorkspaces(envelope.value.table, input.platform)
  const byKey = new Map(stored.map(entry => [entry.key, entry] as const))
  const storedKeys = stored.map(entry => entry.key)
  const issues: LegacyIsolatedEntry[] = stored.flatMap(entry => entry.issues)

  const rawClaims = input.claims
  const explicitClaims = rawClaims !== undefined && rawClaims.length > 0
  let claims: ReadonlyArray<Readonly<{ primarySpelling: string; sourceKey: string }>>
  if (explicitClaims) {
    const normalized = normalizeClaims(rawClaims)
    issues.push(...normalized.issues)
    claims = normalized.claims
  } else {
    claims = stored.filter(entry => entry.keyValid).map(entry => ({ primarySpelling: entry.key, sourceKey: entry.key }))
  }

  const conflicted = new Set<string>()
  const conflict = (primarySpelling: string, index: number | null, message: string, raw: string | null): void => {
    conflicted.add(primarySpelling)
    issues.push(isolatedEntry('claim', primarySpelling, index, 'legacy-conflict', message, raw))
  }
  if (explicitClaims) {
    for (let index = 0; index < claims.length; index += 1) {
      const claim = claims[index]!
      const source = byKey.get(claim.sourceKey)
      if (claim.sourceKey !== claim.primarySpelling) {
        if (byKey.has(claim.primarySpelling)) {
          conflict(claim.primarySpelling, index, `the original spelling ${JSON.stringify(claim.primarySpelling)} already holds a record; the canonical record ${JSON.stringify(claim.sourceKey)} must not be merged into it`, null)
          continue
        }
        if (source === undefined) {
          conflict(claim.primarySpelling, index, `the claimed legacy key ${JSON.stringify(claim.sourceKey)} is not present in the document`, null)
          continue
        }
      }
      if (claim.sourceKey === claim.primarySpelling && source === undefined) {
        // A declared spelling without legacy records is a clean, empty claim.
        continue
      }
    }
  }
  for (const claim of claims) {
    if (claim.sourceKey !== claim.primarySpelling) {
      const target = claims.find(candidate => candidate.primarySpelling === claim.sourceKey)
      if (target !== undefined && target.sourceKey !== claim.sourceKey) {
        conflict(claim.primarySpelling, null, `the stored key ${JSON.stringify(claim.sourceKey)} is both a canonical source and a claimed spelling with a different source`, null)
      }
    }
  }
  const sourcesWithDifferentTarget = new Set<string>()
  for (const claim of claims) {
    if (conflicted.has(claim.primarySpelling)) continue
    if (claim.sourceKey !== claim.primarySpelling) sourcesWithDifferentTarget.add(claim.sourceKey)
  }

  const accounted = new Set<string>()
  for (const claim of claims) {
    if (byKey.has(claim.primarySpelling)) accounted.add(claim.primarySpelling)
    if (byKey.has(claim.sourceKey)) accounted.add(claim.sourceKey)
  }
  for (const entry of stored) {
    if (!entry.keyValid || accounted.has(entry.key)) continue
    issues.push(isolatedEntry('workspace', entry.key, null, 'unclaimed-legacy-key', `the stored key ${JSON.stringify(entry.key)} is not claimed by any workspace mapping`, rawJsonOf(entry.value)))
  }

  const workspaces: LegacyLocalWorkspace[] = []
  const seenTargets = new Set<string>()
  for (const claim of claims) {
    if (conflicted.has(claim.primarySpelling) || seenTargets.has(claim.primarySpelling)) continue
    seenTargets.add(claim.primarySpelling)
    const source = byKey.get(claim.sourceKey)
    const entries = source?.keyValid === true ? source.entries : []
    const direct = byKey.has(claim.primarySpelling)
    workspaces.push({
      primarySpelling: claim.primarySpelling,
      sourceKeys: source === undefined ? [] : [claim.sourceKey],
      entries,
      tombstone: direct && entries.length === 0 && claim.sourceKey === claim.primarySpelling,
      direct,
      present: source !== undefined,
    })
  }
  const targetSpellings = new Set(workspaces.map(workspace => workspace.primarySpelling))
  const tombstones: LegacyLocalWorkspace[] = []
  for (const entry of stored) {
    if (!entry.keyValid) continue
    if (!sourcesWithDifferentTarget.has(entry.key)) continue
    if (targetSpellings.has(entry.key)) continue
    tombstones.push({
      primarySpelling: entry.key,
      sourceKeys: [entry.key],
      entries: [],
      tombstone: true,
      direct: true,
      present: true,
    })
  }
  const allWorkspaces = [...workspaces, ...tombstones].sort((left, right) => compareText(left.primarySpelling, right.primarySpelling))
  const partial: LegacyLocalRegistry = { platform: input.platform, workspaces: allWorkspaces, storedKeys }
  const sortedIssues = isolateSorted(issues)
  if (sortedIssues.length > 0) {
    const codes = [...new Set(sortedIssues.map(issue => issue.code))].sort(compareText)
    const code: LegacyDenialCode = codes.includes('legacy-conflict') ? 'legacy-conflict' : 'invalid-legacy-record'
    return {
      ok: false,
      sourceDigest: read.digest,
      error: {
        code,
        message: `the legacy local registry is not losslessly importable: ${sortedIssues.length} isolated entr${sortedIssues.length === 1 ? 'y' : 'ies'} (${codes.join(', ')})`,
        sourceDigest: read.digest,
      },
      isolated: sortedIssues,
      partial,
    }
  }
  return { ok: true, value: partial, sourceDigest: read.digest }
}

/* -------------------------------------------------------------------------- */
/* Remote registry decoding                                                   */
/* -------------------------------------------------------------------------- */

type PreRemoteGrant = Readonly<{
  environmentId: string
  rootId: string
  displayPath: string
  verifiedTarget: LegacyVerifiedTarget
  configVersion: string
  bindingDigest: Hash
  addedAt: string
  grantId: string | null
  state: 'registered' | 'withheld'
  position: number
}>

function decodeRemoteGrant(
  record: { [key: string]: LegacyJsonValue },
  workspaceKey: string,
  index: number,
): { kind: 'entry'; entry: PreRemoteGrant } | { kind: 'isolated'; issue: LegacyIsolatedEntry } {
  const raw = rawJsonOf(record)
  const isolate = (code: LegacyRecordCode, message: string): { kind: 'isolated'; issue: LegacyIsolatedEntry } => ({
    kind: 'isolated',
    issue: isolatedEntry('remote-grant', workspaceKey, index, code, message, raw),
  })
  for (const key of Object.keys(record)) {
    if (!(REMOTE_GRANT_FIELDS as readonly string[]).includes(key)) {
      return isolate('unknown-field', `the remote grant carries unknown field ${JSON.stringify(key)}`)
    }
  }
  const textField = (field: string, maxLength?: number): { ok: true; value: string } | { ok: false; code: LegacyRecordCode; message: string } => {
    const value = ownValue(record, field)
    if (!value.present || typeof value.value !== 'string' || value.value === '' || !isLosslessText(value.value)) {
      return { ok: false, code: 'invalid-remote-grant', message: `the remote grant needs a non-empty lossless ${field}` }
    }
    if (maxLength !== undefined && value.value.length > maxLength) {
      return { ok: false, code: 'invalid-remote-grant', message: `the remote grant ${field} exceeds ${maxLength} characters` }
    }
    return { ok: true, value: value.value }
  }
  const environmentId = textField('environmentId')
  if (!environmentId.ok) return isolate(environmentId.code, environmentId.message)
  const rootId = textField('rootId')
  if (!rootId.ok) return isolate(rootId.code, rootId.message)
  const displayPath = textField('displayPath')
  if (!displayPath.ok) return isolate(displayPath.code, displayPath.message)
  const configVersion = textField('configVersion', 128)
  if (!configVersion.ok) return isolate(configVersion.code, configVersion.message)
  const addedAt = textField('addedAt')
  if (!addedAt.ok) return isolate(addedAt.code, addedAt.message)

  const targetValue = ownValue(record, 'verifiedTarget')
  if (!targetValue.present || !isJsonObject(targetValue.value)) {
    return isolate('invalid-remote-grant', 'the remote grant has no verifiedTarget object')
  }
  for (const key of Object.keys(targetValue.value)) {
    if (key !== 'kind' && key !== 'value') return isolate('invalid-remote-grant', `the remote verifiedTarget carries unknown field ${JSON.stringify(key)}`)
  }
  const kindValue = ownValue(targetValue.value, 'kind')
  const targetPath = ownValue(targetValue.value, 'value')
  if (!kindValue.present || (kindValue.value !== 'object' && kindValue.value !== 'path')) {
    return isolate('invalid-remote-grant', 'the remote verifiedTarget kind must be "object" or "path"')
  }
  if (!targetPath.present || typeof targetPath.value !== 'string' || targetPath.value === '' || !isLosslessText(targetPath.value) || targetPath.value.length > 512) {
    return isolate('invalid-remote-grant', 'the remote verifiedTarget value must be a non-empty lossless string of at most 512 characters')
  }
  const bindingDigest = ownValue(record, 'bindingDigest')
  if (!bindingDigest.present || typeof bindingDigest.value !== 'string' || !isSha256Hex(bindingDigest.value)) {
    return isolate('invalid-digest', 'the remote grant bindingDigest must be 64 lowercase hexadecimal characters')
  }
  const grantIdValue = ownValue(record, 'grantId')
  let grantId: string | null = null
  if (grantIdValue.present) {
    if (typeof grantIdValue.value !== 'string' || !isValidUuid(grantIdValue.value)) {
      return isolate('invalid-grant-id', 'the remote grant grantId must be a UUID when present')
    }
    grantId = grantIdValue.value
  }
  return {
    kind: 'entry',
    entry: {
      environmentId: environmentId.value,
      rootId: rootId.value,
      displayPath: displayPath.value,
      verifiedTarget: { kind: kindValue.value, value: targetPath.value },
      configVersion: configVersion.value,
      bindingDigest: bindingDigest.value as Hash,
      addedAt: addedAt.value,
      grantId,
      state: bindingDigest.value === LEGACY_WITHHELD_BINDING_DIGEST ? 'withheld' : 'registered',
      position: index,
    },
  }
}

type StoredRemoteWorkspaceDecode = Readonly<{
  key: string
  value: LegacyJsonValue
  keyValid: boolean
  issues: readonly LegacyIsolatedEntry[]
  grants: readonly PreRemoteGrant[]
}>

function decodeStoredRemoteWorkspaces(table: { [key: string]: LegacyJsonValue }, platform: Platform): readonly StoredRemoteWorkspaceDecode[] {
  const result: StoredRemoteWorkspaceDecode[] = []
  for (const key of Object.keys(table)) {
    const value = table[key]
    if (value === undefined) continue
    const issues: LegacyIsolatedEntry[] = []
    const rawWorkspace = rawJsonOf(value)
    const keyCheck = pathIssue(key, platform, 'workspace key')
    if (keyCheck !== null) {
      issues.push(isolatedEntry('workspace', key, null, keyCheck.code, keyCheck.message, rawWorkspace))
      result.push({ key, value, keyValid: false, issues, grants: [] })
      continue
    }
    if (!isJsonObject(value)) {
      issues.push(isolatedEntry('workspace', key, null, 'invalid-workspace', 'the remote workspace entry is not an object', rawWorkspace))
      result.push({ key, value, keyValid: true, issues, grants: [] })
      continue
    }
    const keys = Object.keys(value)
    if (keys.length !== 1 || keys[0] !== 'grants') {
      issues.push(isolatedEntry('workspace', key, null, 'invalid-workspace', 'the remote workspace entry must hold exactly a grants array', rawWorkspace))
      result.push({ key, value, keyValid: true, issues, grants: [] })
      continue
    }
    const grantsValue = ownValue(value, 'grants')
    if (!grantsValue.present || !Array.isArray(grantsValue.value)) {
      issues.push(isolatedEntry('workspace', key, null, 'invalid-workspace', 'the remote workspace grants value is not an array', rawWorkspace))
      result.push({ key, value, keyValid: true, issues, grants: [] })
      continue
    }
    const rawGrants = grantsValue.value
    const endpointCounts = new Map<string, number>()
    const preGrants: PreRemoteGrant[] = []
    for (let index = 0; index < rawGrants.length; index += 1) {
      const rawGrant = rawGrants[index]!
      if (!isJsonObject(rawGrant)) {
        issues.push(isolatedEntry('remote-grant', key, index, 'invalid-remote-grant', 'the remote grant is not an object', rawJsonOf(rawGrant)))
        continue
      }
      const decoded = decodeRemoteGrant(rawGrant, key, index)
      if (decoded.kind === 'isolated') {
        issues.push(decoded.issue)
        continue
      }
      const endpoint = `${decoded.entry.environmentId}\u0000${decoded.entry.rootId}`
      endpointCounts.set(endpoint, (endpointCounts.get(endpoint) ?? 0) + 1)
      preGrants.push(decoded.entry)
    }
    const validGrants: PreRemoteGrant[] = []
    for (const grant of preGrants) {
      const endpoint = `${grant.environmentId}\u0000${grant.rootId}`
      if ((endpointCounts.get(endpoint) ?? 0) > 1) {
        issues.push(isolatedEntry('remote-grant', key, grant.position, 'duplicate-remote-grant', `the remote endpoint ${grant.environmentId}:${grant.rootId} is registered more than once in this workspace`, null))
        continue
      }
      validGrants.push(grant)
    }
    result.push({ key, value, keyValid: true, issues, grants: validGrants })
  }
  return result
}

function toLegacyRemoteGrants(preGrants: readonly PreRemoteGrant[]): readonly LegacyRemoteGrant[] {
  return preGrants
    .slice()
    .sort((left, right) => left.position - right.position)
    .map(grant => ({
      environmentId: asId(grant.environmentId),
      rootId: asId(grant.rootId),
      displayPath: grant.displayPath,
      verifiedTarget: { kind: grant.verifiedTarget.kind, value: grant.verifiedTarget.value },
      configVersion: grant.configVersion,
      bindingDigest: grant.bindingDigest,
      addedAt: grant.addedAt,
      grantId: grant.grantId === null ? null : asId(grant.grantId),
      state: grant.state,
      actions: LEGACY_REMOTE_ACTIONS,
      position: grant.position,
    }))
}

/**
 * Decode one legacy remote-grant registry document.
 *
 * @param input - raw document bytes (or text), the platform whose stored-key
 *   rules apply, and the same optional workspace claims used for the local
 *   registry so canonical-key copies map to the original spelling.
 * @returns normalized remote workspaces on success, or a structured denial with
 *   every isolated entry and valid partial data (never importable as-is).
 */
export function decodeLegacyRemoteRegistry(input: Readonly<{
  raw: string | Uint8Array
  platform: Platform
  claims?: readonly LegacyWorkspaceClaim[]
}>): LegacyDecodeResult<LegacyRemoteRegistry> {
  const read = readRawDocument(input.raw)
  if (!read.ok) {
    return {
      ok: false,
      sourceDigest: read.digest,
      error: { code: 'invalid-legacy-json', message: read.message, sourceDigest: read.digest },
      isolated: [],
      partial: null,
    }
  }
  const envelope = readEnvelope(read.text, { name: LEGACY_REMOTE_DOMAIN, table: LEGACY_REMOTE_TABLE })
  if (!envelope.ok) {
    return {
      ok: false,
      sourceDigest: read.digest,
      error: { code: envelope.code, message: envelope.message, sourceDigest: read.digest },
      isolated: [],
      partial: null,
    }
  }
  const decodedStored = decodeStoredRemoteWorkspaces(envelope.value.table, input.platform)
  // A legacy grantId is the durable incarnation; it must not identify two registrations in the target Store.
  const grantIdCounts = new Map<string, number>()
  for (const entry of decodedStored) {
    for (const grant of entry.grants) {
      if (grant.grantId === null) continue
      grantIdCounts.set(grant.grantId, (grantIdCounts.get(grant.grantId) ?? 0) + 1)
    }
  }
  const duplicateGrantIds = new Set([...grantIdCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id))
  const stored: StoredRemoteWorkspaceDecode[] = decodedStored.map(entry => {
    if (!entry.grants.some(grant => grant.grantId !== null && duplicateGrantIds.has(grant.grantId))) return entry
    const issues: LegacyIsolatedEntry[] = [...entry.issues]
    const grants: PreRemoteGrant[] = []
    for (const grant of entry.grants) {
      if (grant.grantId !== null && duplicateGrantIds.has(grant.grantId)) {
        issues.push(isolatedEntry('remote-grant', entry.key, grant.position, 'duplicate-remote-grant', `the remote grantId ${grant.grantId} is reused by more than one registration`, null))
        continue
      }
      grants.push(grant)
    }
    return { ...entry, issues, grants }
  })
  const byKey = new Map(stored.map(entry => [entry.key, entry] as const))
  const storedKeys = stored.map(entry => entry.key)
  const issues: LegacyIsolatedEntry[] = stored.flatMap(entry => entry.issues)
  const rawClaims = input.claims
  const explicitClaims = rawClaims !== undefined && rawClaims.length > 0
  let claims: ReadonlyArray<Readonly<{ primarySpelling: string; sourceKey: string }>>
  if (explicitClaims) {
    const normalized = normalizeClaims(rawClaims)
    issues.push(...normalized.issues)
    claims = normalized.claims
  } else {
    claims = stored.filter(entry => entry.keyValid).map(entry => ({ primarySpelling: entry.key, sourceKey: entry.key }))
  }
  const conflicted = new Set<string>()
  const conflict = (primarySpelling: string, index: number | null, message: string): void => {
    conflicted.add(primarySpelling)
    issues.push(isolatedEntry('claim', primarySpelling, index, 'legacy-conflict', message, null))
  }
  if (explicitClaims) {
    for (let index = 0; index < claims.length; index += 1) {
      const claim = claims[index]!
      if (claim.sourceKey !== claim.primarySpelling && byKey.has(claim.primarySpelling)) {
        conflict(claim.primarySpelling, index, `the original spelling ${JSON.stringify(claim.primarySpelling)} already holds remote grants; the canonical record ${JSON.stringify(claim.sourceKey)} must not be merged into it`)
      }
    }
  }
  const accounted = new Set<string>()
  for (const claim of claims) {
    if (byKey.has(claim.primarySpelling)) accounted.add(claim.primarySpelling)
    if (byKey.has(claim.sourceKey)) accounted.add(claim.sourceKey)
  }
  for (const entry of stored) {
    if (!entry.keyValid || accounted.has(entry.key)) continue
    issues.push(isolatedEntry('workspace', entry.key, null, 'unclaimed-legacy-key', `the stored remote key ${JSON.stringify(entry.key)} is not claimed by any workspace mapping`, rawJsonOf(entry.value)))
  }
  const workspaces: LegacyRemoteWorkspace[] = []
  const seenTargets = new Set<string>()
  for (const claim of claims) {
    if (conflicted.has(claim.primarySpelling) || seenTargets.has(claim.primarySpelling)) continue
    seenTargets.add(claim.primarySpelling)
    let sourceKeys: string[]
    if (claim.sourceKey === claim.primarySpelling) {
      sourceKeys = byKey.has(claim.sourceKey) ? [claim.sourceKey] : []
    } else if (byKey.has(claim.sourceKey)) {
      sourceKeys = [claim.sourceKey]
    } else {
      sourceKeys = []
    }
    const grants = sourceKeys.flatMap(key => byKey.get(key)?.grants ?? [])
    if (grants.length === 0) continue
    workspaces.push({
      primarySpelling: claim.primarySpelling,
      sourceKeys,
      grants: toLegacyRemoteGrants(grants),
    })
  }
  workspaces.sort((left, right) => compareText(left.primarySpelling, right.primarySpelling))
  const partial: LegacyRemoteRegistry = { platform: input.platform, workspaces, storedKeys }
  const sortedIssues = isolateSorted(issues)
  if (sortedIssues.length > 0) {
    const codes = [...new Set(sortedIssues.map(issue => issue.code))].sort(compareText)
    const code: LegacyDenialCode = codes.includes('legacy-conflict') ? 'legacy-conflict' : 'invalid-legacy-record'
    return {
      ok: false,
      sourceDigest: read.digest,
      error: {
        code,
        message: `the legacy remote registry is not losslessly importable: ${sortedIssues.length} isolated entr${sortedIssues.length === 1 ? 'y' : 'ies'} (${codes.join(', ')})`,
        sourceDigest: read.digest,
      },
      isolated: sortedIssues,
      partial,
    }
  }
  return { ok: true, value: partial, sourceDigest: read.digest }
}

/* -------------------------------------------------------------------------- */
/* Remote target encoding and source digest                                   */
/* -------------------------------------------------------------------------- */

/**
 * Encode one legacy verified target as the canonical JSON string stored in a
 * migrated remote-grant row. The encoding is versioned and strict on decode so
 * a rollback export can restore the original `{kind, value}` pair without
 * guessing.
 *
 * @param target - the verified target to encode.
 * @returns canonical JSON containing `v`, `kind` and `value`.
 */
export function encodeLegacyRemoteTarget(target: LegacyVerifiedTarget): string {
  return canonicalJson({ v: 1, kind: target.kind, value: target.value })
}

/**
 * Decode a canonical remote-target encoding produced by
 * {@link encodeLegacyRemoteTarget}.
 *
 * @param encoded - the stored target string.
 * @returns the verified target, or null when the string is not a valid v1 encoding.
 */
export function decodeLegacyRemoteTarget(encoded: string): LegacyVerifiedTarget | null {
  if (typeof encoded !== 'string' || encoded === '') return null
  const parsed = parseStrictJson(encoded)
  if (!parsed.ok || !isJsonObject(parsed.value)) return null
  const keys = Object.keys(parsed.value)
  if (keys.length !== 3 || !keys.includes('v') || !keys.includes('kind') || !keys.includes('value')) return null
  const version = ownValue(parsed.value, 'v')
  const kind = ownValue(parsed.value, 'kind')
  const value = ownValue(parsed.value, 'value')
  if (!version.present || version.value !== 1) return null
  if (!kind.present || (kind.value !== 'object' && kind.value !== 'path')) return null
  if (!value.present || typeof value.value !== 'string' || value.value === '' || !isLosslessText(value.value) || value.value.length > 512) return null
  return { kind: kind.value, value: value.value }
}

/**
 * Compute the source digest recorded for a migration operation from the raw
 * byte digests of the legacy documents the operation consumes.
 *
 * With only the local document the source digest is its raw-byte SHA-256;
 * when the remote document is included the digest binds both raw-byte digests
 * in canonical JSON, so a changed remote document conflicts with the same
 * operation as surely as a changed local one.
 *
 * @param parts - raw-byte digests of the legacy documents.
 * @returns the source digest to store in the migration record.
 */
export function legacySourceDigest(parts: Readonly<{ local: Hash; remote?: Hash | null }>): Hash {
  if (parts.remote === undefined || parts.remote === null) return parts.local
  return sha256Hex(canonicalJson({ v: 1, local: parts.local, remote: parts.remote }))
}
