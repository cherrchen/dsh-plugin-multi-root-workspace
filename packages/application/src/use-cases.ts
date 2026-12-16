/**
 * Root-management use cases, configuration constraints, plan construction and
 * plan-bound confirmation primitives.
 *
 * Everything here is pure or port-mediated: the module never touches a
 * filesystem, database, clock, process or UI. Domain decisions (geometry,
 * grant decoding, access transitions, limits) are imported from the shared
 * domain package and never re-derived.
 */

import {
  isAbsolutePath,
  isLosslessText,
  isSha256Hex,
  parseCanonicalU64,
  validateRootLimit,
  workspaceKeyEquals,
  type Hash as DomainHash,
  type Id as DomainId,
  type StoreId as DomainStoreId,
  type U64 as DomainU64,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  AuthorityFacade,
  Budget,
  Change,
  Origin,
  EditReferencePort,
  Hash,
  HostContext,
  Id,
  Key,
  Opaque,
  OriginRef,
  PhysicalAnchor,
  Plan,
  Profile,
  Receipt,
  Result,
  RootEdit,
  Stamp,
  StoreId,
  Task,
  U64,
  View,
} from './ports.ts'
import { fail, ok } from './ports.ts'

export const DEFAULT_MAX_ADDITIONAL_ROOTS = 16
export const MAX_ADDITIONAL_ROOTS = 64
export const MAX_ALIAS_LENGTH = 120
export const MAX_ALIAS_ID_LENGTH = 48

type DshHomeConfig =
  | { kind: 'absent' }
  | { kind: 'configured'; path: string }
  | { kind: 'invalid' }

export type RootRegistryConfig = {
  maxAdditionalRoots: number
  backgroundRecovery: boolean
  dshHome: DshHomeConfig
  toolAccess: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid: boolean
  errors: readonly string[]
}

type RootRegistryConfigInput = {
  maxAdditionalRoots?: unknown
  backgroundRecovery?: unknown
  dshHome?: unknown
  toolAccess?: unknown
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}
const ALIAS_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

const CHANGE_KINDS: readonly Change['kind'][] = [
  'add',
  'remove',
  'revoke',
  'access',
  'alias',
  'alias-id',
  'skills',
  'order',
  'rebind',
  'fork',
  'migrate',
  'restore',
  'remote-bind',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && isLosslessText(value)
}

function isOperationKind(value: unknown): value is Change['kind'] {
  return typeof value === 'string' && (CHANGE_KINDS as readonly string[]).includes(value)
}

function isCompatibleAbsolutePath(value: string): boolean {
  if (value.includes('\0')) return false
  if (/^[A-Za-z]:[\\/]/u.test(value)) return isAbsolutePath(value, 'win32')
  if (value.startsWith('/')) return isAbsolutePath(value, 'darwin')
  return false
}

/** Parse and validate the configured per-workspace additional-root limit. */
export function parseRootLimit(value: unknown): Result<number> {
  if (value === undefined) return ok(DEFAULT_MAX_ADDITIONAL_ROOTS)
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_ADDITIONAL_ROOTS) {
    return fail('config-invalid', `maxAdditionalRoots must be an integer between 1 and ${MAX_ADDITIONAL_ROOTS}`)
  }
  return ok(value)
}

/** Parse the per-tool write cap map; malformed configuration fails closed. */
export function parseToolAccess(value: unknown): {
  caps: Readonly<Record<string, 'read-only'>>
  invalid: boolean
  cappedTools: readonly string[]
} {
  if (value === undefined) return { caps: {}, invalid: false, cappedTools: [] }
  if (!isRecord(value)) return { caps: {}, invalid: true, cappedTools: [] }
  const prototype = Object.getPrototypeOf(value) as unknown
  if (prototype !== Object.prototype && prototype !== null) {
    return { caps: {}, invalid: true, cappedTools: [] }
  }
  const entries = Object.entries(value)
  if (entries.some(([, entry]) => entry !== 'read-only')) {
    return { caps: {}, invalid: true, cappedTools: [] }
  }
  const cappedTools = entries.map(([tool]) => tool).sort()
  const caps = Object.fromEntries(cappedTools.map(tool => [tool, 'read-only' as const])) as Record<string, 'read-only'>
  return { caps, invalid: false, cappedTools }
}

/** Parse the configured DSH home path; a present-but-invalid value is never ignored. */
export function parseDshHome(value: unknown): DshHomeConfig {
  if (value === undefined) return { kind: 'absent' }
  if (typeof value !== 'string' || value.trim() === '' || !isCompatibleAbsolutePath(value)) {
    return { kind: 'invalid' }
  }
  return { kind: 'configured', path: value }
}

/** Background recovery is disabled only by the literal boolean `false`. */
export function parseBackgroundRecovery(value: unknown): boolean {
  return value !== false
}

/** Parse the complete root-registry configuration row. */
export function parseRootRegistryConfig(input: RootRegistryConfigInput): Result<RootRegistryConfig> {
  const limit = parseRootLimit(input.maxAdditionalRoots)
  if (!limit.ok) return limit
  const toolAccess = parseToolAccess(input.toolAccess)
  const dshHome = parseDshHome(input.dshHome)
  const errors: string[] = []
  if (toolAccess.invalid) {
    errors.push('toolAccess must be a plain object mapping tool names to "read-only"')
  }
  if (dshHome.kind === 'invalid') {
    errors.push('dshHome must be a non-empty absolute path')
  }
  return ok({
    maxAdditionalRoots: limit.value,
    backgroundRecovery: parseBackgroundRecovery(input.backgroundRecovery),
    dshHome,
    toolAccess: toolAccess.caps,
    toolAccessInvalid: toolAccess.invalid,
    errors,
  })
}

/** Validate and normalize an optional display alias (`''`/whitespace clears it). */
export function normalizeRootAlias(alias: unknown): Result<string | undefined> {
  if (alias === undefined) return ok(undefined)
  if (typeof alias !== 'string') return fail('invalid-alias', 'an alias must be a string')
  const trimmed = alias.trim()
  if (trimmed === '') return ok(undefined)
  if (hasControlCharacter(trimmed)) {
    return fail('invalid-alias', 'an alias must not contain control characters')
  }
  if (trimmed.length > MAX_ALIAS_LENGTH) {
    return fail('invalid-alias', `an alias must be at most ${MAX_ALIAS_LENGTH} characters`)
  }
  return ok(trimmed)
}

/** Validate a unique kebab-case root alias id. */
export function validateRootAliasId(aliasId: unknown, taken: readonly string[] = []): Result<string> {
  if (typeof aliasId !== 'string' || aliasId.length === 0 || aliasId.length > MAX_ALIAS_ID_LENGTH
    || !ALIAS_ID_PATTERN.test(aliasId)) {
    return fail('invalid-alias-id', 'aliasId must be unique kebab-case, between 1 and 48 characters')
  }
  if (taken.includes(aliasId)) {
    return fail('invalid-alias-id', `aliasId "${aliasId}" is already in use`)
  }
  return ok(aliasId)
}

/** Validate the per-root Skills boolean. */
export function validateRootSkillsEnabled(value: unknown): Result<boolean> {
  if (typeof value !== 'boolean') return fail('invalid-ref', 'skillsEnabled must be a boolean')
  return ok(value)
}

/** Validate one stored access value. */
export function validateAccessValue(value: unknown): Result<Access> {
  if (value === 'inherit' || value === 'read-only' || value === 'read-write') return ok(value)
  return fail('invalid-access', 'access must be inherit, read-only, or read-write')
}

/** Resolve the protected DSH-home boundary from configuration. */
export function protectedBoundaryOf(config: RootRegistryConfig): Result<string | null> {
  switch (config.dshHome.kind) {
    case 'configured':
      return ok(config.dshHome.path)
    case 'absent':
      return ok(null)
    case 'invalid':
      return fail('protected-boundary-unknown',
        'the protected DSH home boundary cannot be proven from configuration',
        { contract: 'TGT-ROOT-REGISTRY' })
  }
}

/** Validate a new/revived registration against the configured record limit. */
export function validateRootLimitForAdd(input: { count: number; limit: number; revive: boolean }): Result<true> {
  const result = validateRootLimit(input)
  if (!result.ok) return fail(result.error.code, result.error.message)
  return ok(true)
}

export type RootCommand =
  | { kind: 'add'; candidate: Opaque; access: Access }
  | { kind: 'remove'; member: Id }
  | { kind: 'revoke'; member: Id }
  | { kind: 'access'; member: Id; access: Access }
  | { kind: 'edit'; edit: RootEdit }
  | { kind: 'restore'; selection: Opaque }

export type RootQuery = { kind: 'list' } | { kind: 'receipt'; request: Id }

export function addRootCommand(candidate: Opaque, access: Access): RootCommand {
  return { kind: 'add', candidate, access }
}

export function removeRootCommand(member: Id): RootCommand {
  return { kind: 'remove', member }
}

export function revokeRootCommand(member: Id): RootCommand {
  return { kind: 'revoke', member }
}

export function setRootAccessCommand(member: Id, access: Access): RootCommand {
  return { kind: 'access', member, access }
}

export function setRootAliasCommand(member: Id, alias: string): RootCommand {
  return { kind: 'edit', edit: { kind: 'alias', member, alias } }
}

export function setRootAliasIdCommand(member: Id, aliasId: string): RootCommand {
  return { kind: 'edit', edit: { kind: 'alias-id', member, aliasId } }
}

export function setRootSkillsCommand(member: Id, skillsEnabled: boolean): RootCommand {
  return { kind: 'edit', edit: { kind: 'skills', member, skillsEnabled } }
}

export function reorderRootCommand(member: Id, before: Id | null): RootCommand {
  return { kind: 'edit', edit: { kind: 'order', member, before } }
}

export function restoreRootsCommand(selection: Opaque): RootCommand {
  return { kind: 'restore', selection }
}

function validateMember(value: unknown): Result<Id> {
  if (!isNonEmptyText(value)) return fail('invalid-ref', 'a root member id must be a non-empty string')
  return ok(value as Id)
}

function validateOpaque(value: unknown, label: string): Result<Opaque> {
  if (!isNonEmptyText(value)) return fail('invalid-ref', `${label} must be a non-empty local reference`)
  return ok(value as Opaque)
}

/**
 * Validate and normalize one local root edit payload. A cleared alias is
 * represented as `''`; the alias id is checked for shape and uniqueness.
 */
export function validateRootEdit(
  edit: RootEdit,
  options: { takenAliasIds?: readonly string[] } = {},
): Result<RootEdit> {
  const raw: unknown = edit
  if (!isRecord(raw)) return fail('invalid-ref', 'a root edit must be an object')
  const member = validateMember(raw.member)
  if (!member.ok) return member
  switch (raw.kind) {
    case 'alias': {
      const alias = normalizeRootAlias(raw.alias)
      if (!alias.ok) return alias
      return ok({ kind: 'alias', member: member.value, alias: alias.value ?? '' })
    }
    case 'alias-id': {
      const aliasId = validateRootAliasId(raw.aliasId, options.takenAliasIds ?? [])
      if (!aliasId.ok) return aliasId
      return ok({ kind: 'alias-id', member: member.value, aliasId: aliasId.value })
    }
    case 'skills': {
      const skills = validateRootSkillsEnabled(raw.skillsEnabled)
      if (!skills.ok) return skills
      return ok({ kind: 'skills', member: member.value, skillsEnabled: skills.value })
    }
    case 'order': {
      if (raw.before === null) return ok({ kind: 'order', member: member.value, before: null })
      const before = validateMember(raw.before)
      if (!before.ok) return fail('invalid-ref', 'the order reference must be a root id or null')
      if (before.value === member.value) {
        return fail('invalid-ref', 'a root cannot be ordered before itself')
      }
      return ok({ kind: 'order', member: member.value, before: before.value })
    }
    default:
      return fail('invalid-ref', 'unknown root edit kind')
  }
}

/** Validate and normalize one root-management command. */
export function validateRootCommand(
  command: RootCommand,
  options: { takenAliasIds?: readonly string[] } = {},
): Result<RootCommand> {
  const raw: unknown = command
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    return fail('invalid-ref', 'a root command must be an object with a known kind')
  }
  switch (raw.kind) {
    case 'add': {
      const candidate = validateOpaque(raw.candidate, 'the add candidate')
      if (!candidate.ok) return candidate
      const access = validateAccessValue(raw.access)
      if (!access.ok) return access
      return ok({ kind: 'add', candidate: candidate.value, access: access.value })
    }
    case 'remove': {
      const member = validateMember(raw.member)
      if (!member.ok) return member
      return ok({ kind: 'remove', member: member.value })
    }
    case 'revoke': {
      const member = validateMember(raw.member)
      if (!member.ok) return member
      return ok({ kind: 'revoke', member: member.value })
    }
    case 'access': {
      const member = validateMember(raw.member)
      if (!member.ok) return member
      const access = validateAccessValue(raw.access)
      if (!access.ok) return access
      return ok({ kind: 'access', member: member.value, access: access.value })
    }
    case 'edit': {
      const edit = validateRootEdit(raw.edit as RootEdit, options)
      if (!edit.ok) return edit
      return ok({ kind: 'edit', edit: edit.value })
    }
    case 'restore': {
      const selection = validateOpaque(raw.selection, 'the restore selection')
      if (!selection.ok) return selection
      return ok({ kind: 'restore', selection: selection.value })
    }
    default:
      return fail('invalid-ref', 'unknown root command kind')
  }
}

/** Translate a validated application command into the frozen authority change union. */
export function commandToChange(
  command: RootCommand,
  origin: OriginRef,
  references?: EditReferencePort,
): Result<Change> {
  const validated = validateRootCommand(command)
  if (!validated.ok) return validated
  const value = validated.value
  switch (value.kind) {
    case 'add':
      return ok({ kind: 'add', candidate: value.candidate, access: value.access, origin })
    case 'remove':
      return ok({ kind: 'remove', member: value.member, origin })
    case 'revoke':
      return ok({ kind: 'revoke', member: value.member, origin })
    case 'access':
      return ok({ kind: 'access', member: value.member, access: value.access, origin })
    case 'edit': {
      if (references === undefined) {
        return fail('capability-invalid', 'a root edit requires an edit reference port')
      }
      const reference = references.bindEdit(value.edit)
      return ok({ kind: value.edit.kind, edit: reference, origin })
    }
    case 'restore':
      return ok({ kind: 'restore', selection: value.selection })
  }
}

/* -------------------------------------------------------------------------- */
/* Canonical JSON, SHA-256 and plan construction                              */
/* -------------------------------------------------------------------------- */

function serializeCanonical(value: unknown, ancestors: Set<object>): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value) as string
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) throw new Error('canonicalJson: non-finite numbers are not representable')
      return JSON.stringify(value) as string
    case 'bigint':
      throw new Error('canonicalJson: bigint is not representable')
    case 'undefined':
      throw new Error('canonicalJson: undefined is not representable')
    case 'function':
      throw new Error('canonicalJson: functions are not representable')
    case 'symbol':
      throw new Error('canonicalJson: symbols are not representable')
    case 'object':
      break
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new Error('canonicalJson: cyclic values are not representable')
    ancestors.add(value)
    try {
      const elements: string[] = []
      for (const element of value) elements.push(serializeCanonical(element, ancestors))
      return `[${elements.join(',')}]`
    } finally {
      ancestors.delete(value)
    }
  }
  const object = value as Record<string, unknown>
  if (ancestors.has(object)) throw new Error('canonicalJson: cyclic values are not representable')
  ancestors.add(object)
  try {
    const keys = Object.keys(object).sort()
    const fields: string[] = []
    for (const key of keys) {
      const entry = object[key]
      if (entry === undefined) continue
      fields.push(`${JSON.stringify(key)}:${serializeCanonical(entry, ancestors)}`)
    }
    return `{${fields.join(',')}}`
  } finally {
    ancestors.delete(object)
  }
}

/** Deterministic JSON: sorted object keys, preserved array order, no whitespace. */
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new Set<object>())
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const

function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    let codePoint: number
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
        index += 1
      } else {
        codePoint = 0xfffd
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      codePoint = 0xfffd
    } else {
      codePoint = code
    }
    if (codePoint < 0x80) {
      bytes.push(codePoint)
    } else if (codePoint < 0x800) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f))
    } else if (codePoint < 0x10000) {
      bytes.push(0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3f), 0x80 | (codePoint & 0x3f))
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      )
    }
  }
  return Uint8Array.from(bytes)
}

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

function sha256Bytes(bytes: Uint8Array): string {
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const bitLength = bytes.length * 8
  const high = Math.floor(bitLength / 0x100000000)
  const low = bitLength >>> 0
  const offset = paddedLength - 8
  padded[offset] = (high >>> 24) & 0xff
  padded[offset + 1] = (high >>> 16) & 0xff
  padded[offset + 2] = (high >>> 8) & 0xff
  padded[offset + 3] = high & 0xff
  padded[offset + 4] = (low >>> 24) & 0xff
  padded[offset + 5] = (low >>> 16) & 0xff
  padded[offset + 6] = (low >>> 8) & 0xff
  padded[offset + 7] = low & 0xff

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const words = new Uint32Array(64)
  for (let block = 0; block < paddedLength; block += 64) {
    for (let index = 0; index < 16; index += 1) {
      const position = block + index * 4
      words[index] = (
        (padded[position]! << 24)
        | (padded[position + 1]! << 16)
        | (padded[position + 2]! << 8)
        | padded[position + 3]!
      ) >>> 0
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = words[index - 15]!
      const w2 = words[index - 2]!
      const s0 = rotateRight(w15, 7) ^ rotateRight(w15, 18) ^ (w15 >>> 3)
      const s1 = rotateRight(w2, 17) ^ rotateRight(w2, 19) ^ (w2 >>> 10)
      words[index] = (words[index - 16]! + s0 + words[index - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[index]! + words[index]!) >>> 0
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => (word >>> 0).toString(16).padStart(8, '0'))
    .join('')
}

/** Pure synchronous SHA-256 over UTF-8 text, lowercase hex. */
export function sha256Hex(text: string): Hash {
  return sha256Bytes(utf8Bytes(text)) as Hash
}

/**
 * Digest of the identity-bearing fields of a recorded physical anchor.
 *
 * The frozen `PhysicalIdentity.compare(fd, recorded: Hash)` port receives this
 * digest: it binds the platform, canonical path and volume/object/reuse
 * evidence while leaving the full proof-method-aware comparison to the
 * additive `compareAnchor(fd, PhysicalAnchor)` extension.
 * @param anchor - recorded physical anchor.
 * @returns lowercase SHA-256 digest.
 */
export function physicalAnchorDigest(anchor: PhysicalAnchor): Hash {
  return sha256Hex(canonicalJson([
    anchor.platform,
    anchor.canonical,
    anchor.volume,
    anchor.object,
    anchor.reuse,
  ]))
}

export type CanonicalPlanPayload = {
  domain: 'multi-root-workspace.plan.v1'
  planId: Id
  operation: Change['kind']
  target: Opaque
  profile: Profile
  actor: Id
  origin: OriginRef
  key: Key
  beforeAccess: Access | null
  afterAccess: Access | null
  anchor: Hash | null
  version: Stamp
  selectionBoundary: Hash | null
  consequences: readonly string[]
  summary: readonly string[]
}

export type PlanDraftInput = {
  planId: Id
  operation: Change['kind']
  target: Opaque
  profile: Profile
  actor: Id
  origin: OriginRef
  key: Key
  beforeAccess?: Access | null
  afterAccess?: Access | null
  anchor?: Hash | null
  version: Stamp
  selectionBoundary?: Hash | null
  consequences?: readonly string[]
  summary: readonly string[]
}

function cloneStamp(stamp: Stamp): Stamp {
  return {
    hostRun: stamp.hostRun,
    composition: stamp.composition,
    compositionEpoch: stamp.compositionEpoch,
    capabilityEpoch: stamp.capabilityEpoch,
    registration: stamp.registration,
    gen: stamp.gen,
    rev: stamp.rev,
    incarnations: [...stamp.incarnations],
  }
}

function cloneOrigin(origin: OriginRef): OriginRef {
  return { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun }
}

function cloneKey(key: Key): Key {
  return { store: key.store, primarySpelling: key.primarySpelling }
}

function cloneProfile(profile: Profile): Profile {
  return {
    id: profile.id,
    store: profile.store,
    bindingEpoch: profile.bindingEpoch,
    anchor: profile.anchor,
    run: profile.run,
  }
}

/** Normalize a plan draft into the exact canonical payload that is digested. */
export function canonicalPlanPayload(
  input: PlanDraftInput,
): CanonicalPlanPayload {
  return {
    domain: 'multi-root-workspace.plan.v1',
    planId: input.planId,
    operation: input.operation,
    target: input.target,
    profile: cloneProfile(input.profile),
    summary: [...input.summary],
    actor: input.actor,
    origin: cloneOrigin(input.origin),
    key: cloneKey(input.key),
    beforeAccess: input.beforeAccess ?? null,
    afterAccess: input.afterAccess ?? null,
    anchor: input.anchor ?? null,
    version: cloneStamp(input.version),
    selectionBoundary: input.selectionBoundary ?? null,
    consequences: input.consequences === undefined ? [] : [...input.consequences],
  }
}

/** Digest one canonical plan payload. */
export function computePlanDigest(input: PlanDraftInput): Hash {
  return sha256Hex(canonicalJson(canonicalPlanPayload(input)))
}

export type PlanDraft = {
  plan: Plan
  canonical: CanonicalPlanPayload
}

function textField(value: unknown, field: string): Result<string> {
  if (!isNonEmptyText(value)) return fail('capability-invalid', `${field} must be a non-empty string`)
  return ok(value)
}

function u64Field(value: unknown, field: string): Result<U64> {
  if (typeof value !== 'string') {
    return fail('capability-invalid', `${field} must be a canonical unsigned 64-bit integer`)
  }
  const parsed = parseCanonicalU64(value)
  if (!parsed.ok) {
    return fail('capability-invalid', `${field} must be a canonical unsigned 64-bit integer`)
  }
  return ok(parsed.value as DomainU64 as U64)
}

function hashField(value: unknown, field: string): Result<Hash> {
  if (typeof value !== 'string' || !isSha256Hex(value)) {
    return fail('capability-invalid', `${field} must be a lowercase SHA-256 hash`)
  }
  return ok(value as DomainHash as Hash)
}

function isHashString(value: unknown): value is Hash {
  return typeof value === 'string' && isSha256Hex(value)
}

function isCanonicalU64(value: unknown): value is U64 {
  return typeof value === 'string' && parseCanonicalU64(value).ok
}

function isNonEmptyLossless(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && isLosslessText(value)
}

function isAccessValue(value: unknown): value is Access {
  return value === 'inherit' || value === 'read-only' || value === 'read-write'
}

function isStampShape(value: unknown): value is Stamp {
  return isRecord(value)
    && isNonEmptyLossless(value.hostRun)
    && isHashString(value.composition)
    && isCanonicalU64(value.compositionEpoch)
    && isCanonicalU64(value.capabilityEpoch)
    && isCanonicalU64(value.registration)
    && isCanonicalU64(value.gen)
    && isCanonicalU64(value.rev)
    && Array.isArray(value.incarnations)
    && value.incarnations.every(isNonEmptyLossless)
}

function isProfileShape(value: unknown): value is Profile {
  return isRecord(value)
    && isNonEmptyLossless(value.id)
    && isNonEmptyLossless(value.store)
    && isCanonicalU64(value.bindingEpoch)
    && isHashString(value.anchor)
    && isNonEmptyLossless(value.run)
}

function isOriginRefShape(value: unknown): value is OriginRef {
  return isRecord(value)
    && isNonEmptyLossless(value.session)
    && isNonEmptyLossless(value.epoch)
    && isNonEmptyLossless(value.hostRun)
}

function isKeyShape(value: unknown): value is Key {
  return isRecord(value)
    && isNonEmptyLossless(value.store)
    && isNonEmptyLossless(value.primarySpelling)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  if (!isRecord(value)) return false
  const actual = Object.keys(value)
  if (actual.length !== keys.length) return false
  return keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function isCanonicalPlanPayloadShape(value: unknown): value is CanonicalPlanPayload {
  if (!isRecord(value)) return false
  if (!hasExactKeys(value, [
    'domain', 'planId', 'operation', 'target', 'profile', 'actor', 'origin', 'key',
    'beforeAccess', 'afterAccess', 'anchor', 'version', 'selectionBoundary', 'consequences', 'summary',
  ])) {
    return false
  }
  if (value.domain !== 'multi-root-workspace.plan.v1') return false
  if (!isNonEmptyLossless(value.planId) || !isOperationKind(value.operation) || !isNonEmptyLossless(value.target)) {
    return false
  }
  if (!isProfileShape(value.profile) || !isNonEmptyLossless(value.actor)
    || !isOriginRefShape(value.origin) || !isKeyShape(value.key)) {
    return false
  }
  if (!hasExactKeys(value.profile as unknown as Record<string, unknown>, ['id', 'store', 'bindingEpoch', 'anchor', 'run'])
    || !hasExactKeys(value.origin as unknown as Record<string, unknown>, ['session', 'epoch', 'hostRun'])
    || !hasExactKeys(value.key as unknown as Record<string, unknown>, ['store', 'primarySpelling'])
    || !hasExactKeys(value.version as unknown as Record<string, unknown>, [
      'hostRun', 'composition', 'compositionEpoch', 'capabilityEpoch', 'registration', 'gen', 'rev', 'incarnations',
    ])) {
    return false
  }
  if (!(value.beforeAccess === null || isAccessValue(value.beforeAccess))) return false
  if (!(value.afterAccess === null || isAccessValue(value.afterAccess))) return false
  if (!(value.anchor === null || isHashString(value.anchor))) return false
  if (!isStampShape(value.version)) return false
  if (!(value.selectionBoundary === null || isHashString(value.selectionBoundary))) return false
  if (!Array.isArray(value.consequences)
    || !value.consequences.every(item => typeof item === 'string' && isLosslessText(item))) {
    return false
  }
  if (!Array.isArray(value.summary) || value.summary.length === 0
    || !value.summary.every(isNonEmptyLossless)) {
    return false
  }
  return true
}

function validateProfile(value: unknown): Result<Profile> {
  if (!isRecord(value)) return fail('capability-invalid', 'profile must be an object')
  const id = textField(value.id, 'profile.id')
  if (!id.ok) return id
  const store = textField(value.store, 'profile.store')
  if (!store.ok) return store
  const bindingEpoch = u64Field(value.bindingEpoch, 'profile.bindingEpoch')
  if (!bindingEpoch.ok) return bindingEpoch
  const anchor = hashField(value.anchor, 'profile.anchor')
  if (!anchor.ok) return anchor
  const run = textField(value.run, 'profile.run')
  if (!run.ok) return run
  return ok({
    id: id.value as DomainId as Id,
    store: store.value as DomainStoreId,
    bindingEpoch: bindingEpoch.value,
    anchor: anchor.value,
    run: run.value as DomainId as Id,
  })
}

function validateStamp(value: unknown): Result<Stamp> {
  if (!isRecord(value)) return fail('capability-invalid', 'version must be an object')
  const hostRun = textField(value.hostRun, 'version.hostRun')
  if (!hostRun.ok) return hostRun
  const composition = hashField(value.composition, 'version.composition')
  if (!composition.ok) return composition
  const compositionEpoch = u64Field(value.compositionEpoch, 'version.compositionEpoch')
  if (!compositionEpoch.ok) return compositionEpoch
  const capabilityEpoch = u64Field(value.capabilityEpoch, 'version.capabilityEpoch')
  if (!capabilityEpoch.ok) return capabilityEpoch
  const registration = u64Field(value.registration, 'version.registration')
  if (!registration.ok) return registration
  const gen = u64Field(value.gen, 'version.gen')
  if (!gen.ok) return gen
  const rev = u64Field(value.rev, 'version.rev')
  if (!rev.ok) return rev
  if (!Array.isArray(value.incarnations)) {
    return fail('capability-invalid', 'version.incarnations must be an array')
  }
  const incarnations: Id[] = []
  for (const item of value.incarnations) {
    const entry = textField(item, 'version.incarnations[]')
    if (!entry.ok) return entry
    incarnations.push(entry.value as DomainId as Id)
  }
  return ok({
    hostRun: hostRun.value as DomainId as Id,
    composition: composition.value,
    compositionEpoch: compositionEpoch.value,
    capabilityEpoch: capabilityEpoch.value,
    registration: registration.value,
    gen: gen.value,
    rev: rev.value,
    incarnations,
  })
}

/** Validate a plan draft, compute its digest and build the frozen plan value. */
export function buildPlanDraft(input: PlanDraftInput): Result<PlanDraft> {
  if (!isRecord(input)) return fail('capability-invalid', 'plan draft input must be an object')
  const planId = textField(input.planId, 'planId')
  if (!planId.ok) return planId
  const actor = textField(input.actor, 'actor')
  if (!actor.ok) return actor
  if (!isOperationKind(input.operation)) {
    return fail('capability-invalid', 'operation must be a known change kind')
  }
  if (!isRecord(input.origin)) return fail('capability-invalid', 'origin must be an object')
  const session = textField(input.origin.session, 'origin.session')
  if (!session.ok) return session
  const epoch = textField(input.origin.epoch, 'origin.epoch')
  if (!epoch.ok) return epoch
  const originHostRun = textField(input.origin.hostRun, 'origin.hostRun')
  if (!originHostRun.ok) return originHostRun
  if (!isRecord(input.key)) return fail('capability-invalid', 'key must be an object')
  const keyStore = textField(input.key.store, 'key.store')
  if (!keyStore.ok) return keyStore
  const primarySpelling = textField(input.key.primarySpelling, 'key.primarySpelling')
  if (!primarySpelling.ok) return primarySpelling
  const version = validateStamp(input.version)
  if (!version.ok) return version
  const target = textField(input.target, 'target')
  if (!target.ok) return target
  const profile = validateProfile(input.profile)
  if (!profile.ok) return profile
  if (profile.value.store !== keyStore.value || profile.value.run !== originHostRun.value
    || version.value.hostRun !== originHostRun.value) {
    return fail('capability-invalid', 'the plan requires a target and matching Host and workspace identities')
  }

  let beforeAccess: Access | null = null
  if (input.beforeAccess !== undefined && input.beforeAccess !== null) {
    const access = validateAccessValue(input.beforeAccess)
    if (!access.ok) return fail('capability-invalid', 'beforeAccess must be inherit, read-only, or read-write')
    beforeAccess = access.value
  }
  let afterAccess: Access | null = null
  if (input.afterAccess !== undefined && input.afterAccess !== null) {
    const access = validateAccessValue(input.afterAccess)
    if (!access.ok) return fail('capability-invalid', 'afterAccess must be inherit, read-only, or read-write')
    afterAccess = access.value
  }
  let anchor: Hash | null = null
  if (input.anchor !== undefined && input.anchor !== null) {
    const value = hashField(input.anchor, 'anchor')
    if (!value.ok) return value
    anchor = value.value
  }
  let selectionBoundary: Hash | null = null
  if (input.selectionBoundary !== undefined && input.selectionBoundary !== null) {
    const value = hashField(input.selectionBoundary, 'selectionBoundary')
    if (!value.ok) return value
    selectionBoundary = value.value
  }
  const consequences: string[] = []
  if (input.consequences !== undefined) {
    if (!Array.isArray(input.consequences)) {
      return fail('capability-invalid', 'consequences must be an array of strings')
    }
    for (const item of input.consequences) {
      if (typeof item !== 'string' || !isLosslessText(item)) {
        return fail('capability-invalid', 'consequences must be lossless strings')
      }
      consequences.push(item)
    }
  }
  if (!Array.isArray(input.summary) || input.summary.length === 0) {
    return fail('capability-invalid', 'summary must be a non-empty array of strings')
  }
  const summary: string[] = []
  for (const item of input.summary) {
    const entry = textField(item, 'summary[]')
    if (!entry.ok) return entry
    summary.push(entry.value)
  }

  const normalized: PlanDraftInput = {
    planId: planId.value as DomainId as Id,
    operation: input.operation,
    target: target.value as Opaque,
    profile: profile.value,
    actor: actor.value as DomainId as Id,
    origin: {
      session: session.value as DomainId as Id,
      epoch: epoch.value as DomainId as Id,
      hostRun: originHostRun.value as DomainId as Id,
    },
    key: {
      store: keyStore.value as DomainStoreId,
      primarySpelling: primarySpelling.value,
    },
    beforeAccess,
    afterAccess,
    anchor,
    version: version.value,
    selectionBoundary,
    consequences,
    summary,
  }
  const canonical = canonicalPlanPayload(normalized)
  const digest = sha256Hex(canonicalJson(canonical))
  const plan: Plan = {
    id: normalized.planId,
    digest,
    version: cloneStamp(version.value),
    summary: [...summary],
  }
  return ok({ plan, canonical })
}

/** Verify that a plan carries the digest and identity of a canonical payload. */
export function verifyPlanDigest(plan: Plan, canonical: CanonicalPlanPayload): boolean {
  if (!isRecord(plan) || !isRecord(canonical)) return false
  if (!isCanonicalPlanPayloadShape(canonical)) return false
  if (!isNonEmptyLossless(plan.id) || !isHashString(plan.digest)) return false
  if (!isStampShape(plan.version)) return false
  if (!Array.isArray(plan.summary) || !plan.summary.every(isNonEmptyLossless)) return false
  if (plan.id !== canonical.planId) return false
  if (!sameStamp(plan.version, canonical.version)) return false
  if (plan.summary.length !== canonical.summary.length) return false
  if (!plan.summary.every((line, index) => line === canonical.summary[index])) return false
  let digest: string
  try {
    digest = sha256Hex(canonicalJson(canonical))
  } catch {
    return false
  }
  return plan.digest === digest
}

/** Exact equality of two run stamps, including incarnation order. */
export function sameStamp(a: Stamp, b: Stamp): boolean {
  if (!isRecord(a) || !isRecord(b)) return false
  if (!Array.isArray(a.incarnations) || !Array.isArray(b.incarnations)) return false
  return a.hostRun === b.hostRun
    && a.composition === b.composition
    && a.compositionEpoch === b.compositionEpoch
    && a.capabilityEpoch === b.capabilityEpoch
    && a.registration === b.registration
    && a.gen === b.gen
    && a.rev === b.rev
    && a.incarnations.length === b.incarnations.length
    && a.incarnations.every((incarnation, index) => incarnation === b.incarnations[index])
}

export type ConfirmationBinding = {
  planId: Id
  planDigest: Hash
  profile: Id
  store: StoreId
  generation: U64
  operation: Change['kind']
  target: Opaque
  expiresAt: string
  nonce: Id
}

function validDateMillis(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function matchesPlanScope(input: {
  canonical: CanonicalPlanPayload
  profile: Profile
  generation: U64
  operation: Change['kind']
  target: Opaque
}): boolean {
  if (!isRecord(input)) return false
  const { canonical, profile } = input
  if (!isRecord(canonical) || !isRecord(profile) || !isProfileShape(profile)) return false
  if (!isStampShape(canonical.version) || !isProfileShape(canonical.profile)
    || !isOriginRefShape(canonical.origin) || !isKeyShape(canonical.key)) {
    return false
  }
  if (!isCanonicalU64(input.generation) || !isOperationKind(input.operation)
    || !isNonEmptyLossless(input.target)) {
    return false
  }
  return canonical.operation === input.operation && canonical.target === input.target
    && canonical.version.gen === input.generation && canonical.key.store === profile.store
    && canonical.profile.id === profile.id && canonical.profile.store === profile.store
    && canonical.profile.run === profile.run
    && canonical.profile.bindingEpoch === profile.bindingEpoch && canonical.profile.anchor === profile.anchor
    && canonical.origin.hostRun === profile.run && canonical.version.hostRun === profile.run
}

/** Bind an approved plan to its profile, store, generation, operation and target. */
export function createConfirmationBinding(input: {
  plan: Plan
  canonical: CanonicalPlanPayload
  profile: Profile
  generation: U64
  operation: Change['kind']
  target: Opaque
  expiresAt: string
  nonce: Id
}): Result<ConfirmationBinding> {
  if (!isRecord(input)) return fail('capability-invalid', 'confirmation binding input must be an object')
  if (validDateMillis(input.expiresAt) === undefined) {
    return fail('capability-invalid', 'expiresAt must be a valid timestamp')
  }
  if (!isNonEmptyText(input.nonce)) {
    return fail('capability-invalid', 'nonce must be a non-empty identifier')
  }
  if (!isRecord(input.plan) || !isNonEmptyLossless(input.plan.id) || !isHashString(input.plan.digest)
    || !isStampShape(input.plan.version) || !Array.isArray(input.plan.summary)
    || !input.plan.summary.every(isNonEmptyLossless)) {
    return fail('capability-invalid', 'plan identity and digest are required')
  }
  if (!isProfileShape(input.profile)) {
    return fail('capability-invalid', 'profile identity and store are required')
  }
  if (!isCanonicalU64(input.generation)) {
    return fail('capability-invalid', 'generation must be a canonical unsigned 64-bit integer')
  }
  if (!isOperationKind(input.operation)) {
    return fail('capability-invalid', 'operation must be a known change kind')
  }
  if (!isNonEmptyText(input.target)) {
    return fail('capability-invalid', 'target must be a non-empty local reference')
  }
  if (!isRecord(input.canonical) || !verifyPlanDigest(input.plan, input.canonical)) {
    return fail('plan-mismatch', 'the presented plan differs from the canonical plan')
  }
  if (!matchesPlanScope(input)) return fail('capability-scope-mismatch', 'the plan scope has changed')
  return ok({
    planId: input.plan.id,
    planDigest: input.plan.digest,
    profile: input.profile.id,
    store: input.profile.store,
    generation: input.generation,
    operation: input.operation,
    target: input.target,
    expiresAt: input.expiresAt,
    nonce: input.nonce,
  })
}

export type ConfirmationSubmissionInput = {
  binding: ConfirmationBinding
  plan: Plan
  canonical: CanonicalPlanPayload
  profile: Profile
  store: StoreId
  generation: U64
  operation: Change['kind']
  target: Opaque
  now: string
  consumed: boolean
}

/** Validate a confirmation token submission in its strict refusal order. */
export function validateConfirmationSubmission(input: ConfirmationSubmissionInput): Result<'ready'> {
  if (!isRecord(input)) return fail('capability-invalid', 'confirmation submission must be an object')
  const nowMs = validDateMillis(input.now)
  if (nowMs === undefined) return fail('capability-invalid', 'now must be a valid timestamp')
  const rawBinding: unknown = input.binding
  if (!isRecord(rawBinding)) return fail('capability-invalid', 'confirmation binding must be an object')
  const expiresMs = validDateMillis(rawBinding.expiresAt)
  if (expiresMs === undefined) return fail('capability-invalid', 'binding expiresAt must be a valid timestamp')
  if (!isNonEmptyLossless(rawBinding.planId) || !isHashString(rawBinding.planDigest)
    || !isNonEmptyLossless(rawBinding.profile) || !isNonEmptyLossless(rawBinding.store)
    || !isCanonicalU64(rawBinding.generation) || !isOperationKind(rawBinding.operation)
    || !isNonEmptyLossless(rawBinding.nonce)
    || !isNonEmptyLossless(rawBinding.target)) {
    return fail('capability-invalid', 'confirmation binding is malformed')
  }
  if (!isRecord(input.plan) || !isNonEmptyLossless(input.plan.id) || !isHashString(input.plan.digest)
    || !isStampShape(input.plan.version) || !Array.isArray(input.plan.summary)
    || !input.plan.summary.every(isNonEmptyLossless)) {
    return fail('capability-invalid', 'plan identity and digest are malformed')
  }
  if (!isProfileShape(input.profile)) {
    return fail('capability-invalid', 'profile identity and store are malformed')
  }
  if (!isNonEmptyLossless(input.store) || !isCanonicalU64(input.generation)
    || !isOperationKind(input.operation)) {
    return fail('capability-invalid', 'confirmation scope is malformed')
  }
  if (!isNonEmptyLossless(input.target)) {
    return fail('capability-invalid', 'target must be a non-empty local reference')
  }
  if (typeof input.consumed !== 'boolean') {
    return fail('capability-invalid', 'consumed must be a boolean')
  }
  if (!isCanonicalPlanPayloadShape(input.canonical)) {
    return fail('capability-invalid', 'canonical plan is malformed')
  }
  const binding = rawBinding as unknown as ConfirmationBinding
  if (input.consumed) {
    return fail('capability-used',
      `confirmation for plan ${binding.planId} has already been consumed (digest ${binding.planDigest})`)
  }
  if (binding.planId !== input.plan.id) {
    return fail('capability-mismatch', 'confirmation does not match the submitted plan')
  }
  if (binding.planDigest !== input.plan.digest || !isRecord(input.canonical)
    || !verifyPlanDigest(input.plan, input.canonical)) {
    return fail('plan-mismatch', 'confirmation was issued for a different plan digest')
  }
  if (binding.profile !== input.profile.id
    || binding.store !== input.store
    || binding.store !== input.profile.store
    || binding.generation !== input.generation
    || binding.operation !== input.operation
    || binding.target !== input.target || !matchesPlanScope(input)) {
    return fail('capability-scope-mismatch', 'confirmation scope does not match the current request')
  }
  if (nowMs >= expiresMs) {
    return fail('plan-expired', 'the confirmed plan has expired')
  }
  return ok('ready')
}

/* -------------------------------------------------------------------------- */
/* Use cases                                                                  */
/* -------------------------------------------------------------------------- */

export type RootManagementDependencies = {
  host: HostContext
  authority: AuthorityFacade
  nowMonoMs(): number
  references?: EditReferencePort
}

export type RootManagementSession = {
  run: Opaque
  live: Opaque
  sessionId: Id
  budget: Budget
}

/** Check before starting each step. A known commit always wins over late cancellation. */
export function checkBudget(budget: Budget, nowMonoMs: () => number): Result<true> {
  if (budget.signal.aborted) return fail('cancelled', 'the operation was cancelled')
  if (!(nowMonoMs() < budget.deadlineMonoMs)) return fail('timeout', 'the operation deadline has elapsed')
  return ok(true)
}

type ResolvedOrigin = Readonly<{ origin: Origin; profile: Profile }>

function sameProfileIdentity(left: Profile, right: Profile): boolean {
  return left.id === right.id
    && left.store === right.store
    && left.bindingEpoch === right.bindingEpoch
    && left.anchor === right.anchor
    && left.run === right.run
}

function resolveOrigin(deps: RootManagementDependencies, input: RootManagementSession): Result<ResolvedOrigin> {
  const start = checkBudget(input.budget, deps.nowMonoMs)
  if (!start.ok) return start
  const profile = deps.host.profile(input.run)
  if (!profile.ok) return profile
  const live = checkBudget(input.budget, deps.nowMonoMs)
  if (!live.ok) return live
  const origin = deps.host.origin(input.live, input.sessionId)
  if (!origin.ok) return origin
  if (origin.value.session !== input.sessionId || origin.value.hostRun !== profile.value.run
    || origin.value.key.store !== profile.value.store) {
    return fail('session-stale', 'the live session does not belong to the current Host and Store')
  }
  const ready = checkBudget(input.budget, deps.nowMonoMs)
  return ready.ok ? ok({ origin: origin.value, profile: profile.value }) : ready
}

/** Queries are delivered only while the original live Session still resolves. */
async function query<T>(
  deps: RootManagementDependencies,
  input: RootManagementSession,
  read: (origin: Origin) => Task<T>,
): Task<T> {
  const resolved = resolveOrigin(deps, input)
  if (!resolved.ok) return resolved
  const result = await read(resolved.value.origin)
  if (!result.ok) return result
  const current = resolveOrigin(deps, input)
  if (!current.ok) return current
  if (!sameProfileIdentity(current.value.profile, resolved.value.profile)
    || current.value.origin.epoch !== resolved.value.origin.epoch
    || current.value.origin.hostRun !== resolved.value.origin.hostRun
    || current.value.origin.agent !== resolved.value.origin.agent
    || current.value.origin.key.store !== resolved.value.origin.key.store
    || current.value.origin.key.primarySpelling !== resolved.value.origin.key.primarySpelling
    || current.value.origin.policy !== resolved.value.origin.policy) {
    return fail('session-stale', 'the session changed while the request was pending')
  }
  return result
}

export function listRoots(deps: RootManagementDependencies, input: RootManagementSession): Task<View> {
  return query(deps, input, async origin => {
    const view = await deps.authority.list(origin, input.budget)
    if (view.ok && (!workspaceKeyEquals(view.value.key, origin.key) || view.value.version.hostRun !== origin.hostRun)) {
      return fail('session-stale', 'the Authority returned a different workspace or Host')
    }
    return view
  })
}

export function getRootReceipt(
  deps: RootManagementDependencies,
  input: RootManagementSession & { request: Id },
): Task<Receipt | null> {
  return query(deps, input, async origin => {
    const receipt = await deps.authority.receipt(origin, input.request, input.budget)
    if (receipt.ok && receipt.value && receipt.value.request !== input.request) {
      return fail('request-conflict', 'the receipt belongs to another request')
    }
    return receipt
  })
}

export async function proposeRootCommand(
  deps: RootManagementDependencies,
  input: RootManagementSession & { command: RootCommand },
): Task<Plan> {
  return query(deps, input, async origin => {
    const command = validateRootCommand(input.command)
    if (!command.ok) return command
    const change = commandToChange(command.value, cloneOrigin(origin), deps.references)
    if (!change.ok) return change
    const ready = checkBudget(input.budget, deps.nowMonoMs)
    if (!ready.ok) return ready
    return deps.authority.propose(change.value, input.budget)
  })
}

export async function approveRootPlan(
  deps: RootManagementDependencies,
  input: { planId: Id; interaction: Opaque; budget: Budget },
): Task<Opaque> {
  const ready = checkBudget(input.budget, deps.nowMonoMs)
  if (!ready.ok) return ready
  const token = await deps.authority.approve(input.planId, input.interaction, input.budget)
  if (!token.ok) return token
  const delivery = checkBudget(input.budget, deps.nowMonoMs)
  return delivery.ok ? token : delivery
}

export async function submitRootPlan(
  deps: RootManagementDependencies,
  input: { planId: Id; token: Opaque; request: Id; budget: Budget },
): Task<Receipt> {
  const ready = checkBudget(input.budget, deps.nowMonoMs)
  if (!ready.ok) return ready
  return deps.authority.submit(input.planId, input.token, input.request, input.budget)
}

export async function confirmAndSubmitRootPlan(
  deps: RootManagementDependencies,
  input: { plan: Plan; interaction: Opaque; request: Id; budget: Budget },
): Task<Receipt> {
  const ready = checkBudget(input.budget, deps.nowMonoMs)
  if (!ready.ok) return ready
  if (!isRecord(input.plan) || !isNonEmptyText(input.plan.id)) {
    return fail('capability-invalid', 'the plan must carry a non-empty plan id')
  }
  const match = deps.authority.matchesPlan(input.plan)
  if (!match.ok) return match
  const { id: planId } = input.plan
  const token = await approveRootPlan(deps, { planId, interaction: input.interaction, budget: input.budget })
  if (!token.ok) return token
  return submitRootPlan(deps, { planId, token: token.value, request: input.request, budget: input.budget })
}
