/**
 * Strict wire codec for mrw-authority/2.
 *
 * A frame is a 4-byte big-endian length (payload + 32-byte MAC), an 8-byte
 * big-endian directional sequence number, the UTF-8 JSON payload and the
 * 32-byte HMAC. Sequence numbers belong to the frame header, not to the JSON
 * body, so a receiver checks length and sequence before parsing or dispatching.
 *
 * JSON is strict: valid UTF-8, no duplicate object keys, canonical integers
 * only (no fractions, exponents or negative zero), lossless strings and no
 * unknown fields on any frame. Request and reply bodies stay opaque to the
 * transport but obey the same JSON rules.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  isLosslessText,
  isSha256Hex,
  parseCanonicalU64,
  type Hash,
  type Id,
  type Profile,
  type StoreId,
  type U64,
} from '@dsh-plugin-multi-root-workspace/domain'
import type { Reply, Request } from '@dsh-plugin-multi-root-workspace/application/ports'

/** Authority wire protocol version implemented by this adapter. */
export const IPC_PROTOCOL = 2
/** Schema generation carried in every handshake frame. */
export const IPC_SCHEMA = 1
/** Bytes of the 4-byte length and 8-byte sequence frame header. */
export const FRAME_HEADER_BYTES = 12
/** Bytes of the directional frame MAC. */
export const FRAME_MAC_BYTES = 32
/** Default bound for the frame length field (payload plus MAC). */
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024
/** Default bound for pending requests on one channel. */
export const DEFAULT_MAX_PENDING = 32
/** Default bound for simultaneously connected peers on one listener. */
export const DEFAULT_MAX_PEERS = 32
/** Bound for pending request payload bytes on one channel. */
export const MAX_IN_FLIGHT_BYTES = 1024 * 1024
/** Local bound for completing a handshake before the peer is dropped. */
export const HANDSHAKE_TIMEOUT_MS = 5000
/** Upper bound on remembered request identifiers per channel. */
export const MAX_TRACKED_REQUEST_IDS = 262_144
/** Longest accepted identifier string on the wire. */
export const MAX_ID_LENGTH = 1024
/** Longest accepted operation name string on the wire. */
export const MAX_KIND_LENGTH = 128
/** Longest accepted rejection message on the wire. */
export const MAX_MESSAGE_LENGTH = 4096
/** Maximum JSON nesting depth accepted from the wire. */
const MAX_JSON_DEPTH = 64

/** Endpoint role label for MAC domain separation. */
export type Direction = 'client' | 'server'

/** Structured wire or protocol failure with a denial code. */
export class ProtocolError extends Error {
  readonly code: string

  /**
   * @param code denial code reported to the caller
   * @param message bounded diagnostic text
   */
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* -------------------------------------------------------------------------- */
/* Strict canonical JSON                                                      */
/* -------------------------------------------------------------------------- */

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10
  return -1
}

class StrictJsonParser {
  private index = 0

  constructor(private readonly text: string) {}

  parse(): unknown {
    this.skipWhitespace()
    if (this.index >= this.text.length) this.fail('empty JSON document')
    const value = this.value(0)
    this.skipWhitespace()
    if (this.index !== this.text.length) this.fail('trailing data after JSON value')
    return value
  }

  private fail(message: string): never {
    throw new ProtocolError('invalid-json', message + ' at offset ' + String(this.index))
  }

  private skipWhitespace(): void {
    for (;;) {
      const code = this.text.charCodeAt(this.index)
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) this.index += 1
      else return
    }
  }

  private peek(): string | undefined {
    return this.text[this.index]
  }

  private expect(character: string): void {
    if (this.text[this.index] !== character) this.fail('expected "' + character + '"')
    this.index += 1
  }

  private value(depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) this.fail('JSON nesting exceeds the depth limit')
    const character = this.peek()
    if (character === undefined) this.fail('unexpected end of JSON')
    if (character === '{') return this.object(depth)
    if (character === '[') return this.array(depth)
    if (character === '"') return this.string()
    if (character === 't') return this.literal('true', true)
    if (character === 'f') return this.literal('false', false)
    if (character === 'n') return this.literal('null', null)
    if (character === '-' || (character >= '0' && character <= '9')) return this.number()
    this.fail('unexpected token')
  }

  private literal(word: string, value: unknown): unknown {
    if (this.text.slice(this.index, this.index + word.length) !== word) this.fail('invalid literal')
    this.index += word.length
    return value
  }

  private object(depth: number): Record<string, unknown> {
    this.expect('{')
    const result: Record<string, unknown> = {}
    const seen = new Set<string>()
    this.skipWhitespace()
    if (this.peek() === '}') {
      this.index += 1
      return result
    }
    for (;;) {
      this.skipWhitespace()
      if (this.peek() !== '"') this.fail('object key must be a string')
      const key = this.string()
      if (seen.has(key)) this.fail('duplicate object key "' + key + '"')
      seen.add(key)
      this.skipWhitespace()
      this.expect(':')
      this.skipWhitespace()
      const member = this.value(depth + 1)
      Object.defineProperty(result, key, { value: member, enumerable: true, writable: true, configurable: true })
      this.skipWhitespace()
      const next = this.peek()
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

  private array(depth: number): unknown[] {
    this.expect('[')
    const result: unknown[] = []
    this.skipWhitespace()
    if (this.peek() === ']') {
      this.index += 1
      return result
    }
    for (;;) {
      this.skipWhitespace()
      result.push(this.value(depth + 1))
      this.skipWhitespace()
      const next = this.peek()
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

  private string(): string {
    this.expect('"')
    const parts: string[] = []
    let start = this.index
    for (;;) {
      if (this.index >= this.text.length) this.fail('unterminated string')
      const code = this.text.charCodeAt(this.index)
      if (code === 0x22) {
        parts.push(this.text.slice(start, this.index))
        this.index += 1
        break
      }
      if (code === 0x5c) {
        parts.push(this.text.slice(start, this.index))
        this.index += 1
        parts.push(this.escape())
        start = this.index
        continue
      }
      if (code < 0x20) this.fail('unescaped control character in string')
      this.index += 1
    }
    const value = parts.join('')
    if (!isLosslessText(value)) this.fail('string contains an unpaired surrogate')
    return value
  }

  private escape(): string {
    const escaped = this.peek()
    if (escaped === undefined) this.fail('unterminated escape')
    this.index += 1
    if (escaped === '"') return '"'
    if (escaped === '\\') return '\\'
    if (escaped === '/') return '/'
    if (escaped === 'b') return '\b'
    if (escaped === 'f') return '\f'
    if (escaped === 'n') return '\n'
    if (escaped === 'r') return '\r'
    if (escaped === 't') return '\t'
    if (escaped !== 'u') this.fail('invalid escape sequence')
    return this.unicodeEscape()
  }

  private hex4(): number {
    if (this.index + 4 > this.text.length) this.fail('truncated unicode escape')
    let value = 0
    for (let offset = 0; offset < 4; offset += 1) {
      const digit = hexValue(this.text.charCodeAt(this.index + offset))
      if (digit < 0) this.fail('invalid unicode escape')
      value = value * 16 + digit
    }
    this.index += 4
    return value
  }

  private unicodeEscape(): string {
    const high = this.hex4()
    if (high >= 0xdc00 && high <= 0xdfff) this.fail('unpaired low surrogate escape')
    if (high < 0xd800 || high > 0xdbff) return String.fromCharCode(high)
    if (this.text[this.index] !== '\\' || this.text[this.index + 1] !== 'u') this.fail('high surrogate escape without low surrogate')
    this.index += 2
    const low = this.hex4()
    if (low < 0xdc00 || low > 0xdfff) this.fail('invalid low surrogate escape')
    return String.fromCodePoint(0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00))
  }

  private number(): number {
    const start = this.index
    let negative = false
    if (this.peek() === '-') {
      negative = true
      this.index += 1
    }
    const first = this.peek()
    if (first === undefined) this.fail('truncated number')
    if (first === '0') {
      this.index += 1
      const after = this.peek()
      if (after !== undefined && after >= '0' && after <= '9') this.fail('leading zero in number')
    } else if (first >= '1' && first <= '9') {
      this.index += 1
      for (;;) {
        const next = this.peek()
        if (next !== undefined && next >= '0' && next <= '9') this.index += 1
        else break
      }
    } else {
      this.fail('invalid number')
    }
    const after = this.peek()
    if (after === '.' || after === 'e' || after === 'E') this.fail('non-canonical integer (fraction or exponent)')
    const token = this.text.slice(start, this.index)
    if (negative && token === '-0') this.fail('non-canonical negative zero')
    const parsed = Number(token)
    if (!Number.isSafeInteger(parsed)) this.fail('integer outside the safe JSON range')
    return parsed
  }
}

/**
 * Parses one strict JSON document.
 *
 * @param text UTF-16 document text
 * @returns the parsed JSON value
 */
export function parseStrictJson(text: string): unknown {
  if (text.charCodeAt(0) === 0xfeff) throw new ProtocolError('invalid-json', 'a byte-order mark is not canonical JSON')
  return new StrictJsonParser(text).parse()
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * Decodes and parses one UTF-8 JSON payload.
 *
 * @param payload raw frame payload bytes
 * @returns the parsed JSON value
 */
export function decodeStrictJson(payload: Uint8Array): unknown {
  let text: string
  try {
    text = utf8Decoder.decode(payload)
  } catch {
    throw new ProtocolError('invalid-utf8', 'frame payload is not valid UTF-8')
  }
  if (text.length === 0) throw new ProtocolError('invalid-json', 'frame payload is empty')
  return parseStrictJson(text)
}

function escapeString(value: string): string {
  if (!isLosslessText(value)) throw new ProtocolError('invalid-json', 'string contains an unpaired surrogate')
  let result = '"'
  let start = 0
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    let replacement: string | undefined
    if (code === 0x22) replacement = '\\"'
    else if (code === 0x5c) replacement = '\\\\'
    else if (code === 0x08) replacement = '\\b'
    else if (code === 0x0c) replacement = '\\f'
    else if (code === 0x0a) replacement = '\\n'
    else if (code === 0x0d) replacement = '\\r'
    else if (code === 0x09) replacement = '\\t'
    else if (code < 0x20) replacement = '\\u' + code.toString(16).padStart(4, '0')
    if (replacement === undefined) continue
    result += value.slice(start, index) + replacement
    start = index + 1
  }
  return result + value.slice(start) + '"'
}

function canonicalNumber(value: number): string {
  if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
    throw new ProtocolError('invalid-json', 'only canonical safe integers are JSON-serializable')
  }
  return String(value)
}

function canonicalValue(value: unknown, depth: number): string {
  if (depth > MAX_JSON_DEPTH) throw new ProtocolError('invalid-json', 'value nesting exceeds the depth limit')
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') return escapeString(value)
  if (typeof value === 'number') return canonicalNumber(value)
  if (Array.isArray(value)) {
    const items: string[] = []
    for (let index = 0; index < value.length; index += 1) items.push(canonicalValue(value[index], depth + 1))
    return '[' + items.join(',') + ']'
  }
  if (typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new ProtocolError('invalid-json', 'only plain objects are JSON-serializable')
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    const members: string[] = []
    for (const key of keys) {
      const member = record[key]
      if (member === undefined) throw new ProtocolError('invalid-json', 'object member "' + key + '" is undefined')
      members.push(escapeString(key) + ':' + canonicalValue(member, depth + 1))
    }
    return '{' + members.join(',') + '}'
  }
  throw new ProtocolError('invalid-json', 'value of type ' + typeof value + ' is not JSON')
}

/**
 * Serializes a value as canonical compact JSON with sorted object keys.
 *
 * @param value JSON-compatible value
 * @returns canonical UTF-8 JSON text
 */
export function canonicalJson(value: unknown): string {
  return canonicalValue(value, 0)
}

/* -------------------------------------------------------------------------- */
/* Frame encoding and reading                                                 */
/* -------------------------------------------------------------------------- */

const CLIENT_TO_SERVER = Buffer.from('client->server', 'utf8')
const SERVER_TO_CLIENT = Buffer.from('server->client', 'utf8')

/**
 * Returns the UTF-8 MAC domain label of one direction.
 *
 * @param direction frame direction
 * @returns the label bytes
 */
export function directionLabel(direction: Direction): Buffer {
  return direction === 'client' ? CLIENT_TO_SERVER : SERVER_TO_CLIENT
}

function sequenceBytes(seq: bigint): Buffer {
  if (seq < 1n || seq > 0xffffffffffffffffn) throw new ProtocolError('invalid-frame', 'frame sequence is outside the u64 range')
  const bytes = Buffer.allocUnsafe(8)
  bytes.writeBigUInt64BE(seq)
  return bytes
}

function frameMac(direction: Direction, key: Buffer, seq: bigint, payload: Buffer): Buffer {
  return createHmac('sha256', key).update(directionLabel(direction)).update(sequenceBytes(seq)).update(payload).digest()
}

/**
 * Encodes one authenticated frame.
 *
 * @param direction frame direction
 * @param key term or directional session key
 * @param seq frame sequence number, starting at 1
 * @param payload UTF-8 JSON payload
 * @returns the complete wire frame
 */
export function encodeFrame(direction: Direction, key: Buffer, seq: bigint, payload: Buffer): Buffer {
  const length = payload.length + FRAME_MAC_BYTES
  if (length > 0xffffffff) throw new ProtocolError('frame-too-large', 'frame length exceeds the 32-bit header')
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES)
  header.writeUInt32BE(length, 0)
  header.writeBigUInt64BE(seq, 4)
  const mac = frameMac(direction, key, seq, payload)
  return Buffer.concat([header, payload, mac])
}

/**
 * Verifies a frame MAC in constant time.
 *
 * @param direction frame direction
 * @param key term or directional session key
 * @param seq frame sequence number taken from the header
 * @param payload raw payload bytes
 * @param mac received 32-byte MAC
 * @returns true when the MAC matches
 */
export function verifyFrameMac(direction: Direction, key: Buffer, seq: bigint, payload: Buffer, mac: Buffer): boolean {
  if (mac.length !== FRAME_MAC_BYTES) return false
  const expected = frameMac(direction, key, seq, payload)
  return timingSafeEqual(expected, mac)
}

/** One frame decoded from the wire, before key or sequence validation. */
export type DecodedFrame = {
  readonly seq: bigint
  readonly payload: Buffer
  readonly mac: Buffer
}

/**
 * Incremental frame reader that enforces the configured frame bound before
 * allocating payload buffers.
 */
export class FrameReader {
  private readonly parts: Buffer[] = []
  private headOffset = 0
  private bufferedBytes = 0
  private readonly maxFrameBytes: number

  /** @param maxFrameBytes maximum accepted value of the frame length field */
  constructor(maxFrameBytes: number) {
    this.maxFrameBytes = maxFrameBytes
  }

  /** Bytes currently buffered but not yet returned as complete frames. */
  get buffered(): number {
    return this.bufferedBytes
  }

  private peekBytes(count: number): Buffer {
    if (count <= this.bufferedBytes) {
      const first = this.parts[0]
      if (first !== undefined && first.length - this.headOffset >= count) {
        return first.subarray(this.headOffset, this.headOffset + count)
      }
    }
    const output = Buffer.allocUnsafe(count)
    let written = 0
    let partIndex = 0
    let offset = this.headOffset
    while (written < count) {
      const part = this.parts[partIndex]
      if (part === undefined) throw new ProtocolError('invalid-frame', 'frame buffer underrun')
      const available = part.length - offset
      const take = Math.min(available, count - written)
      part.copy(output, written, offset, offset + take)
      written += take
      partIndex += 1
      offset = 0
    }
    return output
  }

  private advance(count: number): void {
    this.headOffset += count
    this.bufferedBytes -= count
    while (this.parts.length > 0) {
      const first = this.parts[0]
      if (first === undefined) break
      if (this.headOffset >= first.length) {
        this.parts.shift()
        this.headOffset -= first.length
      } else {
        break
      }
    }
  }

  private readBytes(count: number): Buffer {
    const output = this.peekBytes(count)
    this.advance(count)
    return output
  }

  /**
   * Appends received bytes and returns every complete frame now available.
   *
   * @param chunk socket chunk
   * @returns complete frames in wire order
   */
  push(chunk: Buffer): DecodedFrame[] {
    if (chunk.length > 0) {
      this.parts.push(chunk)
      this.bufferedBytes += chunk.length
    }
    const frames: DecodedFrame[] = []
    for (;;) {
      if (this.bufferedBytes < FRAME_HEADER_BYTES) return frames
      const header = this.peekBytes(FRAME_HEADER_BYTES)
      const length = header.readUInt32BE(0)
      if (length < FRAME_MAC_BYTES) {
        throw new ProtocolError('invalid-frame', 'frame length is smaller than the directional MAC')
      }
      if (length > this.maxFrameBytes) {
        throw new ProtocolError('frame-too-large', 'frame length ' + String(length) + ' exceeds the ' + String(this.maxFrameBytes) + '-byte limit')
      }
      const total = FRAME_HEADER_BYTES + length
      if (this.bufferedBytes < total) return frames
      const frame = this.readBytes(total)
      const seq = frame.readBigUInt64BE(4)
      const payloadStart = FRAME_HEADER_BYTES
      const macStart = payloadStart + (length - FRAME_MAC_BYTES)
      frames.push({
        seq,
        payload: frame.subarray(payloadStart, macStart),
        mac: frame.subarray(macStart),
      })
    }
  }

  /** True when no partial frame remains buffered. */
  isClean(): boolean {
    return this.bufferedBytes === 0
  }
}

/* -------------------------------------------------------------------------- */
/* Field validators and typed wire frames                                     */
/* -------------------------------------------------------------------------- */

function expectExactKeys(record: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new ProtocolError('invalid-frame', what + ' has unknown field "' + key + '"')
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new ProtocolError('invalid-frame', what + ' is missing field "' + key + '"')
    }
  }
}

function expectString(value: unknown, what: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || !isLosslessText(value)) {
    throw new ProtocolError('invalid-frame', what + ' must be a non-empty lossless string of at most ' + String(maxLength) + ' characters')
  }
  return value
}

function expectHashString(value: unknown, what: string): Hash {
  if (typeof value !== 'string' || !isSha256Hex(value)) {
    throw new ProtocolError('invalid-frame', what + ' must be 64 lowercase hexadecimal digits')
  }
  return value as Hash
}

function expectU64String(value: unknown, what: string): U64 {
  if (typeof value !== 'string') throw new ProtocolError('invalid-frame', what + ' must be a canonical u64 string')
  const parsed = parseCanonicalU64(value)
  if (!parsed.ok) throw new ProtocolError('invalid-frame', what + ' must be a canonical u64 string')
  return parsed.value
}

function expectNonce(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new ProtocolError('invalid-frame', what + ' must be 32 random bytes in lowercase hexadecimal')
  }
  return value
}

function expectProtocol(value: unknown): typeof IPC_PROTOCOL {
  if (value !== IPC_PROTOCOL) throw new ProtocolError('peer-rejected', 'unsupported mrw-authority protocol; only version 2 is accepted')
  return IPC_PROTOCOL
}

function expectSchema(value: unknown): typeof IPC_SCHEMA {
  if (value !== IPC_SCHEMA) throw new ProtocolError('invalid-frame', 'unsupported mrw-authority schema')
  return IPC_SCHEMA
}

function expectNullableHash(value: unknown, what: string): Hash | null {
  return value === null ? null : expectHashString(value, what)
}

function expectNullableU64(value: unknown, what: string): U64 | null {
  return value === null ? null : expectU64String(value, what)
}

function expectIdentity(record: Record<string, unknown>, what: string): WireIdentity {
  return {
    hostRun: expectString(record['hostRun'], what + '.hostRun', MAX_ID_LENGTH),
    processInstance: expectHashString(record['processInstance'], what + '.processInstance'),
    artifact: expectNullableHash(record['artifact'], what + '.artifact'),
    activation: expectNullableU64(record['activation'], what + '.activation'),
    install: expectNullableHash(record['install'], what + '.install'),
  }
}

/** Identity fields both handshake halves carry for the transcript. */
export type WireIdentity = {
  readonly hostRun: string
  readonly processInstance: string
  readonly artifact: string | null
  readonly activation: string | null
  readonly install: string | null
}

/** Profile fields on the wire; the branded profile is rebuilt after validation. */
export type WireProfile = {
  readonly id: string
  readonly store: string
  readonly bindingEpoch: U64
  readonly anchor: string
  readonly run: string
}

/** Server hello frame. */
export type HelloFrame = WireIdentity & {
  readonly kind: 'hello'
  readonly protocol: typeof IPC_PROTOCOL
  readonly schema: typeof IPC_SCHEMA
  readonly store: string
  readonly gen: U64
  readonly nonce: string
}

/** Client attach frame carrying its profile, health and transcript proof. */
export type AttachFrame = WireIdentity & {
  readonly kind: 'attach'
  readonly protocol: typeof IPC_PROTOCOL
  readonly schema: typeof IPC_SCHEMA
  readonly store: string
  readonly gen: U64
  readonly nonce: string
  readonly profile: WireProfile
  readonly health: string
  readonly proof: string
}

/** Server acceptance frame with the server transcript proof. */
export type AcceptFrame = { readonly kind: 'accept'; readonly proof: string }

/** Server rejection frame with a denial code and bounded message. */
export type RejectFrame = { readonly kind: 'reject'; readonly code: string; readonly message: string }

const HELLO_KEYS = ['kind', 'protocol', 'schema', 'store', 'gen', 'nonce', 'hostRun', 'processInstance', 'artifact', 'activation', 'install'] as const
const ATTACH_KEYS = ['kind', 'protocol', 'schema', 'store', 'gen', 'nonce', 'profile', 'health', 'proof', 'hostRun', 'processInstance', 'artifact', 'activation', 'install'] as const
const ACCEPT_KEYS = ['kind', 'proof'] as const
const REJECT_KEYS = ['kind', 'code', 'message'] as const
const PROFILE_KEYS = ['id', 'store', 'bindingEpoch', 'anchor', 'run'] as const
const REQUEST_KEYS = ['request', 'kind', 'body'] as const
const REPLY_KEYS = ['request', 'body'] as const

/**
 * Validates a frame value as a server hello.
 *
 * @param value parsed JSON value
 * @returns the typed hello frame
 */
export function parseHelloFrame(value: unknown): HelloFrame {
  if (!isRecord(value)) throw new ProtocolError('invalid-frame', 'hello frame must be an object')
  expectExactKeys(value, HELLO_KEYS, 'hello frame')
  if (value['kind'] !== 'hello') throw new ProtocolError('invalid-frame', 'expected a hello frame')
  return {
    kind: 'hello',
    protocol: expectProtocol(value['protocol']),
    schema: expectSchema(value['schema']),
    store: expectString(value['store'], 'hello.store', MAX_ID_LENGTH),
    gen: expectU64String(value['gen'], 'hello.gen'),
    nonce: expectNonce(value['nonce'], 'hello.nonce'),
    ...expectIdentity(value, 'hello'),
  }
}

/**
 * Validates a frame value as a client attach.
 *
 * @param value parsed JSON value
 * @returns the typed attach frame
 */
export function parseAttachFrame(value: unknown): AttachFrame {
  if (!isRecord(value)) throw new ProtocolError('invalid-frame', 'attach frame must be an object')
  expectExactKeys(value, ATTACH_KEYS, 'attach frame')
  if (value['kind'] !== 'attach') throw new ProtocolError('invalid-frame', 'expected an attach frame')
  const profileValue = value['profile']
  if (!isRecord(profileValue)) throw new ProtocolError('invalid-frame', 'attach.profile must be an object')
  expectExactKeys(profileValue, PROFILE_KEYS, 'attach.profile')
  const profile: WireProfile = {
    id: expectString(profileValue['id'], 'profile.id', MAX_ID_LENGTH),
    store: expectString(profileValue['store'], 'profile.store', MAX_ID_LENGTH),
    bindingEpoch: expectU64String(profileValue['bindingEpoch'], 'profile.bindingEpoch'),
    anchor: expectHashString(profileValue['anchor'], 'profile.anchor'),
    run: expectString(profileValue['run'], 'profile.run', MAX_ID_LENGTH),
  }
  return {
    kind: 'attach',
    protocol: expectProtocol(value['protocol']),
    schema: expectSchema(value['schema']),
    store: expectString(value['store'], 'attach.store', MAX_ID_LENGTH),
    gen: expectU64String(value['gen'], 'attach.gen'),
    nonce: expectNonce(value['nonce'], 'attach.nonce'),
    profile,
    health: expectHashString(value['health'], 'attach.health'),
    proof: expectNonce(value['proof'], 'attach.proof'),
    ...expectIdentity(value, 'attach'),
  }
}

/**
 * Validates a frame value as a server accept.
 *
 * @param value parsed JSON value
 * @returns the typed accept frame
 */
export function parseAcceptFrame(value: unknown): AcceptFrame {
  if (!isRecord(value)) throw new ProtocolError('invalid-frame', 'accept frame must be an object')
  expectExactKeys(value, ACCEPT_KEYS, 'accept frame')
  if (value['kind'] !== 'accept') throw new ProtocolError('invalid-frame', 'expected an accept frame')
  return { kind: 'accept', proof: expectNonce(value['proof'], 'accept.proof') }
}

/**
 * Validates a frame value as a server rejection.
 *
 * @param value parsed JSON value
 * @returns the typed reject frame
 */
export function parseRejectFrame(value: unknown): RejectFrame {
  if (!isRecord(value)) throw new ProtocolError('invalid-frame', 'reject frame must be an object')
  expectExactKeys(value, REJECT_KEYS, 'reject frame')
  if (value['kind'] !== 'reject') throw new ProtocolError('invalid-frame', 'expected a reject frame')
  const code = expectString(value['code'], 'reject.code', 128)
  if (!/^[a-z][a-z0-9-]*$/u.test(code)) throw new ProtocolError('invalid-frame', 'reject.code is not a canonical denial code')
  const message = value['message']
  if (typeof message !== 'string' || message.length > MAX_MESSAGE_LENGTH || !isLosslessText(message)) {
    throw new ProtocolError('invalid-frame', 'reject.message must be a bounded lossless string')
  }
  return { kind: 'reject', code, message }
}

/**
 * Validates an incoming client request frame.
 *
 * @param value parsed JSON value
 * @returns the request in port form
 */
export function parseRequestFrame(value: unknown): Request {
  if (!isRecord(value)) throw new ProtocolError('invalid-frame', 'request frame must be an object')
  expectExactKeys(value, REQUEST_KEYS, 'request frame')
  const id = expectString(value['request'], 'request.request', MAX_ID_LENGTH)
  const kind = expectString(value['kind'], 'request.kind', MAX_KIND_LENGTH)
  return { id: id as Id, kind, body: value['body'] }
}

/**
 * Validates an incoming server reply frame.
 *
 * @param value parsed JSON value
 * @returns the reply in port form
 */
export function parseReplyFrame(value: unknown): Reply {
  if (!isRecord(value)) throw new ProtocolError('invalid-frame', 'reply frame must be an object')
  expectExactKeys(value, REPLY_KEYS, 'reply frame')
  return { request: expectString(value['request'], 'reply.request', MAX_ID_LENGTH) as Id, body: value['body'] }
}

/**
 * Validates one outgoing request message before framing.
 *
 * @param msg request message supplied by the caller
 * @returns a plain wire object
 */
export function outgoingRequestFrame(msg: Request): { readonly request: string; readonly kind: string; readonly body: unknown } {
  const id = typeof msg.id === 'string' ? msg.id : ''
  if (id.length === 0 || id.length > MAX_ID_LENGTH || !isLosslessText(id)) {
    throw new ProtocolError('invalid-request', 'request id must be a non-empty lossless string of at most ' + String(MAX_ID_LENGTH) + ' characters')
  }
  const kind = typeof msg.kind === 'string' ? msg.kind : ''
  if (kind.length === 0 || kind.length > MAX_KIND_LENGTH || !isLosslessText(kind)) {
    throw new ProtocolError('invalid-request', 'request kind must be a non-empty lossless string of at most ' + String(MAX_KIND_LENGTH) + ' characters')
  }
  return { request: id, kind, body: msg.body }
}

/**
 * Validates one outgoing reply message before framing.
 *
 * @param reply reply message supplied by a server handler
 * @returns a plain wire object
 */
export function outgoingReplyFrame(reply: Reply): { readonly request: string; readonly body: unknown } {
  const request = typeof reply.request === 'string' ? reply.request : ''
  if (request.length === 0 || request.length > MAX_ID_LENGTH || !isLosslessText(request)) {
    throw new ProtocolError('invalid-reply', 'reply request id must be a non-empty lossless string')
  }
  return { request, body: reply.body }
}

/**
 * Converts a validated wire profile into the domain profile.
 *
 * @param wire validated wire profile
 * @returns the branded domain profile
 */
export function profileFromWire(wire: WireProfile): Profile {
  return {
    id: wire.id as Id,
    store: wire.store as StoreId,
    bindingEpoch: wire.bindingEpoch,
    anchor: wire.anchor as Hash,
    run: wire.run as Id,
  }
}

/**
 * Validates a domain profile and converts it to its wire form.
 *
 * @param profile domain profile
 * @returns the validated wire profile
 */
export function profileToWire(profile: Profile): WireProfile {
  return {
    id: expectString(profile.id, 'profile.id', MAX_ID_LENGTH),
    store: expectString(profile.store, 'profile.store', MAX_ID_LENGTH),
    bindingEpoch: expectU64String(profile.bindingEpoch, 'profile.bindingEpoch'),
    anchor: expectHashString(profile.anchor, 'profile.anchor'),
    run: expectString(profile.run, 'profile.run', MAX_ID_LENGTH),
  }
}

/**
 * Validates a health digest argument.
 *
 * @param health claimed host health digest
 * @returns the branded hash
 */
export function expectHealthHash(health: unknown): Hash {
  if (typeof health !== 'string' || !isSha256Hex(health)) {
    throw new ProtocolError('invalid-request', 'health must be 64 lowercase hexadecimal digits')
  }
  return health as Hash
}
