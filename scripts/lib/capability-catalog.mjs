/**
 * Frozen capability registry/catalog library (S6-6E).
 *
 * Implements the exact Catalog schema from
 * docs/target/architecture/capabilities-v1.md plus the execution/integration
 * capability expansion from operation-capabilities-v1.md. Pure functions only:
 * contexts, report digests and SUPPORTED verdicts are never invented.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { managedCapabilities, pairedCapabilityChecks } from './managed-capability-proof.mjs'
import { readSupportVersions } from './acceptance-matrix.mjs'

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const CATALOG_FILE = '.engineering/certification/capability-registry.json'
export const SCHEMA_VERSION = 1

export const ACTIVE_CAPABILITIES = Object.freeze([
  'identity.origin', 'composition.guard', 'authority.live', 'store.private',
  'admission.ordered', 'dispatch.bound', 'identity.root', 'grant.scoped',
  'grant.fixed', 'grant.deny', 'grant.cap', 'home.protect', 'approval.once',
  'files.local', 'context.instructions', 'skills.route', 'lsp.route',
  'host.confirm', 'host.restart', 'host.cleanup', 'fs.path', 'fs.bound',
  'fs.staging', 'fs.exclusive', 'fs.residue', 'fs.overwrite', 'fs.delete',
  'fs.move.paths', 'ptc.snapshot', 'ptc.admit', 'fs.managed.delta',
  'process.confine', 'process.admit', 'pty.snapshot', 'pty.owner',
  'session.full.veto', 'worktree.proof', 'review.snapshot', 'ops.guard',
  'ssh.control', 'ssh.exec', 'ssh.copy', 'ssh.windows', 'ssh.wsl',
  'remote.list', 'remote.search', 'remote.preview', 'remote.download',
  'grant.fixed.readonly', 'grant.deny.full', 'grant.cap.unbound',
  'home.protect.full', 'admission.ordered.native', 'grant.native.call',
  'process.confine.extra',
])

export const RETIRED_CAPABILITIES = Object.freeze([
  'admission.handoff', 'admission.reservation', 'grant.revocable', 'fs.pinned',
  'process.launch', 'ptc.submit', 'pty.submit', 'admission.current',
  'fs.publish', 'fs.move', 'process.start', 'pty.input', 'fs.object',
  'fs.create', 'fs.stage', 'fs.replace', 'fs.replace.entry', 'fs.unlink',
  'fs.rename', 'fs.cleanup', 'fs.managed',
])

export const FACTS = Object.freeze([
  'session.workspaceWrite', 'targets.pinned', 'dispatch.known', 'run.covered',
  'peer.current', 'dialect.subtracts', 'backend.proved', 'composition.intact',
  'binding.current', 'target.unrestricted',
])

export const MODES = Object.freeze(['native', 'enhanced'])
export const HOSTS = Object.freeze(['web', 'desktop', 'tui', 'cli'])
export const PLATFORMS = Object.freeze(['darwin', 'linux', 'win32'])
export const KINDS = Object.freeze(['mandatory', 'optional', 'operation'])
export const DENIAL_SCOPES = Object.freeze(['operation', 'root', 'tool', 'session', 'host'])
export const EVIDENCE_SCOPES = Object.freeze(['portable', 'native'])
export const EVIDENCE_RESULTS = Object.freeze(['pass', 'partial', 'fail', 'not-run'])
export const CERTIFICATION_SOURCES = Object.freeze(['verified', 'SOURCE_MAPPING_UNVERIFIED'])

export const MANDATORY_CAPABILITIES = Object.freeze([
  'identity.origin', 'composition.guard', 'authority.live', 'store.private',
  'admission.ordered', 'dispatch.bound',
])

export const OPTIONAL_CAPABILITIES = Object.freeze([
  'worktree.proof', 'review.snapshot', 'ops.guard', 'ssh.control', 'ssh.exec',
  'ssh.copy', 'ssh.windows', 'ssh.wsl', 'remote.list', 'remote.search',
  'remote.preview', 'remote.download',
])

const OPTIONAL_SET = new Set(OPTIONAL_CAPABILITIES)
const MANDATORY_SET = new Set(MANDATORY_CAPABILITIES)
const RETIRED_SET = new Set(RETIRED_CAPABILITIES)

export const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9]*([.][a-z][a-z0-9]*)+$/u
export const HASH_PATTERN = /^[0-9a-f]{64}$/u
export const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const VERSION_PATTERN = /^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/u
const MAX_CONDITION_DEPTH = 8
const MAX_CONDITION_NODES = 64
const MAX_REPORT_BYTES = 8 * 1024 * 1024

export const CERTIFICATION_FIELDS = Object.freeze([
  'id', 'mode', 'host', 'dsh', 'hostVersion', 'os', 'osBuild', 'arch', 'node',
  'abi', 'packageName', 'version', 'tarball', 'core', 'adapter', 'provider',
  'runtime', 'source',
])
const DEFINITION_FIELDS = Object.freeze(['id', 'guarantee', 'owner', 'kind', 'platforms', 'nativeProof'])
const RULE_FIELDS = Object.freeze(['id', 'contexts', 'cap', 'verdict', 'replaces'])
const NEED_FIELDS = Object.freeze(['operation', 'contract', 'all', 'extra', 'denialScope'])
const EVIDENCE_FIELDS = Object.freeze([
  'id', 'report', 'revision', 'contexts', 'caps', 'scope', 'cases', 'negative', 'result',
])
const TOP_FIELDS = Object.freeze(['schema', 'contexts', 'definitions', 'rules', 'requirements', 'evidence'])

const GUARANTEES = Object.freeze({
  'identity.origin': 'trusted Session origin and identity',
  'composition.guard': 'complete composition with a live deny entry',
  'authority.live': 'live Authority term and strict peer verification',
  'store.private': 'private store medium and ownership',
  'admission.ordered': 'serialized per-call admission and ordered change delivery',
  'dispatch.bound': 'real tool and nested dispatch binding',
  'identity.root': 'volume and authorized root revalidation',
  'grant.scoped': 'scoped Native incremental grant with invalidation and retirement',
  'grant.fixed': 'fixed writable grant independent of session mode',
  'grant.deny': 'negative grant and read-only boundary',
  'grant.cap': 'per-tool effective capability cap',
  'home.protect': 'protected home retains precedence',
  'approval.once': 'single exact approval for one call',
  'files.local': 'local file tree, read, and search routing',
  'context.instructions': 'additional-root instructions routed as user context',
  'skills.route': 'Skills discovery and name resolution per live member',
  'lsp.route': 'LSP server selection per live repository',
  'host.confirm': 'trusted user confirmation path',
  'host.restart': 'controlled host restart',
  'host.cleanup': 'contribution retirement and cleanup',
  'fs.path': 'actual path and native intent verification',
  'fs.bound': 'bound-object identity verification',
  'fs.staging': 'trusted parent creation and staging origin',
  'fs.exclusive': 'exclusive create publication',
  'fs.residue': 'cleanup ownership and residue removal',
  'fs.overwrite': 'named overwrite and edit effects',
  'fs.delete': 'delete effect verification',
  'fs.move.paths': 'two-endpoint move and partial result verification',
  'ptc.snapshot': 'persistent program environment startup snapshot coverage',
  'ptc.admit': 'per-call new program admission without reassignment',
  'fs.managed.delta': 'managed collaboration cannot borrow plugin handoff authority',
  'process.confine': 'equivalent kernel dialect confinement',
  'process.admit': 'process start admission',
  'pty.snapshot': 'immutable PTY snapshot',
  'pty.owner': 'existing terminal ownership',
  'session.full.veto': 'pre-change session veto when protection blocks Full',
  'worktree.proof': 'Git worktree ownership proof',
  'review.snapshot': 'Auto Review snapshot verification',
  'ops.guard': 'OPS body refusal before execution',
  'ssh.control': 'independent SSH connection and authorization',
  'ssh.exec': 'final remote command verification',
  'ssh.copy': 'non-overwriting remote copy',
  'ssh.windows': 'Windows SSH backend and B/C separation',
  'ssh.wsl': 'WSL bridge separation',
  'remote.list': 'remote listing endpoint assertion',
  'remote.search': 'remote search endpoint assertion',
  'remote.preview': 'remote preview authorization and opaque resource',
  'remote.download': 'remote download endpoint assertion',
  'grant.fixed.readonly': 'Native read-only session fixed-write variant',
  'grant.deny.full': 'Native Full-mode deny subtraction variant',
  'grant.cap.unbound': 'unverifiable tool/target capability variant',
  'home.protect.full': 'Native Full-mode protected home variant',
  'admission.ordered.native': 'Native ordered admission variant',
  'grant.native.call': 'single-call Native grant binding variant',
  'process.confine.extra': 'Windows native extended-root process variant',
})

function ownerOf(cap) {
  const prefix = cap.split('.')[0]
  const owners = {
    identity: 'identity', composition: 'host', authority: 'authority',
    store: 'storage', admission: 'authority', dispatch: 'host', grant: 'authorization',
    home: 'authorization', approval: 'host', files: 'files', context: 'agent-context',
    skills: 'agent-context', lsp: 'agent-context', host: 'host', fs: 'execution',
    ptc: 'execution', process: 'execution', pty: 'execution', session: 'activation',
    worktree: 'worktree', review: 'auto-review', ops: 'ops', ssh: 'remote',
    remote: 'remote',
  }
  return owners[prefix] ?? 'capability-catalog'
}

export function capabilityKind(cap) {
  if (MANDATORY_SET.has(cap)) return 'mandatory'
  if (OPTIONAL_SET.has(cap)) return 'optional'
  return 'operation'
}

/** Deterministic default definitions for the frozen capability vocabulary. */
export function defaultDefinitions() {
  return ACTIVE_CAPABILITIES.map(id => ({
    id,
    guarantee: GUARANTEES[id] ?? id,
    owner: ownerOf(id),
    kind: capabilityKind(id),
    platforms: [...PLATFORMS],
    nativeProof: !OPTIONAL_SET.has(id),
  }))
}

export function isKnownActiveCapability(value) {
  return typeof value === 'string' && ACTIVE_CAPABILITIES.includes(value)
}

export function isRetiredCapability(value) {
  return typeof value === 'string' && RETIRED_SET.has(value)
}

export function isCapabilityId(value) {
  return typeof value === 'string' && CAPABILITY_ID_PATTERN.test(value)
}

export function isHash(value) {
  return typeof value === 'string' && HASH_PATTERN.test(value)
}

export function isId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function escapePointer(value) {
  return String(value).replace(/~/gu, '~0').replace(/\//gu, '~1')
}

function pointerOf(base, key) {
  return `${base}/${escapePointer(key)}`
}

function makeIssue(pointer, reason) {
  return { pointer, reason }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Canonical sorted-key JSON used for deterministic output and report digests. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
}

export function sortKeysDeep(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key])
  return out
}

/** Canonical JSON string with stable key order and trailing newline. */
export function stableJson(value) {
  return JSON.stringify(sortKeysDeep(value), null, 2) + '\n'
}

/** SHA-256 of a report object's canonical JSON, or raw text/file bytes. */
export function digestReport(report) {
  if (typeof report === 'string') return sha256(report)
  if (Buffer.isBuffer(report)) return sha256(report)
  return sha256(canonicalJson(report))
}

/** Deterministic RFC 4122 v4-shaped UUID derived from a seed (never random). */
export function stableId(seed) {
  const hex = sha256(String(seed)).slice(0, 32).split('')
  hex[12] = '4'
  hex[16] = '8'
  const text = hex.join('')
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20, 32)}`
}

// ---------------------------------------------------------------------------
// Strict JSON parser with duplicate-key detection and JSON pointers.
// ---------------------------------------------------------------------------

export function parseStrictJson(text) {
  const issues = []
  if (typeof text !== 'string') {
    return { ok: false, value: undefined, issues: [makeIssue('/', 'catalog input must be a UTF-8 JSON string')] }
  }
  let index = 0
  const length = text.length

  const skipWs = () => {
    while (index < length && (text[index] === ' ' || text[index] === '\t' || text[index] === '\n' || text[index] === '\r')) index += 1
  }
  const fail = (pointer, reason) => {
    throw Object.assign(new Error(reason), { pointer, reason })
  }
  const parseString = () => {
    if (text[index] !== '"') fail('/', 'expected string')
    index += 1
    let out = ''
    while (index < length) {
      const char = text[index]
      if (char === '"') { index += 1; return out }
      if (char === '\\') {
        index += 1
        if (index >= length) fail('/', 'unterminated string escape')
        const esc = text[index]
        if (esc === '"' || esc === '\\' || esc === '/') out += esc
        else if (esc === 'b') out += '\b'
        else if (esc === 'f') out += '\f'
        else if (esc === 'n') out += '\n'
        else if (esc === 'r') out += '\r'
        else if (esc === 't') out += '\t'
        else if (esc === 'u') {
          const hex = text.slice(index + 1, index + 5)
          if (!/^[0-9a-fA-F]{4}$/u.test(hex)) fail('/', 'invalid unicode escape')
          out += String.fromCharCode(Number.parseInt(hex, 16))
          index += 4
        } else fail('/', 'invalid string escape')
        index += 1
        continue
      }
      if (char.charCodeAt(0) < 0x20) fail('/', 'unescaped control character in string')
      out += char
      index += 1
    }
    fail('/', 'unterminated string')
  }
  const parseNumber = () => {
    const start = index
    if (text[index] === '-') index += 1
    if (text[index] === '0') index += 1
    else if (text[index] >= '1' && text[index] <= '9') {
      while (index < length && text[index] >= '0' && text[index] <= '9') index += 1
    } else fail('/', 'invalid number')
    if (text[index] === '.') {
      index += 1
      if (!(text[index] >= '0' && text[index] <= '9')) fail('/', 'invalid number fraction')
      while (index < length && text[index] >= '0' && text[index] <= '9') index += 1
    }
    if (text[index] === 'e' || text[index] === 'E') {
      index += 1
      if (text[index] === '+' || text[index] === '-') index += 1
      if (!(text[index] >= '0' && text[index] <= '9')) fail('/', 'invalid number exponent')
      while (index < length && text[index] >= '0' && text[index] <= '9') index += 1
    }
    return Number(text.slice(start, index))
  }
  const parseValue = (pointer, depth) => {
    if (depth > 128) fail(pointer, 'JSON nesting exceeds maximum depth')
    skipWs()
    if (index >= length) fail(pointer, 'unexpected end of JSON')
    const char = text[index]
    if (char === '{') {
      index += 1
      skipWs()
      const object = {}
      const seen = new Set()
      if (text[index] === '}') { index += 1; return object }
      while (true) {
        skipWs()
        if (text[index] !== '"') fail(pointer, 'object key must be a string')
        const key = parseString()
        const childPointer = pointerOf(pointer, key)
        skipWs()
        if (text[index] !== ':') fail(childPointer, 'expected colon after object key')
        index += 1
        if (seen.has(key)) issues.push(makeIssue(childPointer, `duplicate key "${key}"`))
        seen.add(key)
        object[key] = parseValue(childPointer, depth + 1)
        skipWs()
        if (text[index] === ',') { index += 1; continue }
        if (text[index] === '}') { index += 1; break }
        fail(pointer, 'expected comma or closing brace')
      }
      return object
    }
    if (char === '[') {
      index += 1
      skipWs()
      const array = []
      if (text[index] === ']') { index += 1; return array }
      let item = 0
      while (true) {
        array.push(parseValue(`${pointer}/${item}`, depth + 1))
        item += 1
        skipWs()
        if (text[index] === ',') { index += 1; continue }
        if (text[index] === ']') { index += 1; break }
        fail(pointer, 'expected comma or closing bracket')
      }
      return array
    }
    if (char === '"') return parseString()
    if (char === '-' || (char >= '0' && char <= '9')) return parseNumber()
    if (text.startsWith('true', index)) { index += 4; return true }
    if (text.startsWith('false', index)) { index += 5; return false }
    if (text.startsWith('null', index)) { index += 4; return null }
    fail(pointer, `unexpected character ${JSON.stringify(char)}`)
  }

  try {
    const value = parseValue('', 0)
    skipWs()
    if (index !== length) fail('/', 'trailing data after JSON value')
    return { ok: issues.length === 0, value, issues }
  } catch (error) {
    return {
      ok: false,
      value: undefined,
      issues: [...issues, makeIssue(error.pointer ?? '/', error.reason ?? error.message)],
    }
  }
}

function detectObjectCycles(root) {
  const issues = []
  const active = new WeakSet()
  const visited = new WeakSet()
  const walk = (value, pointer) => {
    if (value === null || typeof value !== 'object') return
    if (active.has(value)) {
      issues.push(makeIssue(pointer, 'circular reference'))
      return
    }
    if (visited.has(value)) return
    active.add(value)
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${pointer}/${index}`))
    } else {
      for (const key of Object.keys(value)) walk(value[key], pointerOf(pointer, key))
    }
    active.delete(value)
    visited.add(value)
  }
  walk(root, '')
  return issues
}

// ---------------------------------------------------------------------------
// JSON schema validation.
// ---------------------------------------------------------------------------

function checkObjectShape(value, pointer, allowed, required, issues) {
  if (!isPlainObject(value)) {
    issues.push(makeIssue(pointer || '/', 'expected object'))
    return false
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.push(makeIssue(pointerOf(pointer, key), `unknown field "${key}"`))
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      issues.push(makeIssue(pointerOf(pointer, key), `missing required field "${key}"`))
    }
  }
  return true
}

function checkEnum(value, values, pointer, issues) {
  if (!values.includes(value)) {
    issues.push(makeIssue(pointer, `must be one of ${values.join(', ')}`))
    return false
  }
  return true
}

function checkUniqueArray(value, pointer, label, issues, { nonEmpty = false } = {}) {
  if (!Array.isArray(value)) {
    issues.push(makeIssue(pointer, `${label} must be an array`))
    return false
  }
  if (nonEmpty && value.length === 0) {
    issues.push(makeIssue(pointer, `${label} must not be empty`))
  }
  const seen = new Set()
  for (let item = 0; item < value.length; item += 1) {
    const entry = value[item]
    if (typeof entry !== 'string' || entry === '') {
      issues.push(makeIssue(`${pointer}/${item}`, `${label} entries must be non-empty strings`))
      continue
    }
    if (seen.has(entry)) issues.push(makeIssue(`${pointer}/${item}`, `duplicate ${label} entry "${entry}"`))
    seen.add(entry)
  }
  return true
}

export function validateConditionShape(condition, pointer, issues, { depth = 0, state = { nodes: 0, active: new WeakSet() } } = {}) {
  if (depth > MAX_CONDITION_DEPTH) {
    issues.push(makeIssue(pointer, `condition exceeds maximum depth of ${MAX_CONDITION_DEPTH}`))
    return false
  }
  state.nodes += 1
  if (state.nodes > MAX_CONDITION_NODES) {
    issues.push(makeIssue(pointer, `condition exceeds maximum node count of ${MAX_CONDITION_NODES}`))
    return false
  }
  if (!isPlainObject(condition)) {
    issues.push(makeIssue(pointer, 'condition must be an object'))
    return false
  }
  if (state.active.has(condition)) {
    issues.push(makeIssue(pointer, 'circular condition reference'))
    return false
  }
  state.active.add(condition)
  const keys = Object.keys(condition)
  const has = key => Object.prototype.hasOwnProperty.call(condition, key)
  const okLeaf = has('fact') || has('equals')
  const okAll = has('all')
  const okAny = has('any')
  let ok = true
  if (okLeaf) {
    if (keys.length !== 2 || !has('fact') || !has('equals')) {
      issues.push(makeIssue(pointer, 'fact condition must contain exactly fact and equals'))
      ok = false
    }
    if (!FACTS.includes(condition.fact)) issues.push(makeIssue(pointerOf(pointer, 'fact'), 'unknown capability fact'))
    if (typeof condition.equals !== 'boolean') issues.push(makeIssue(pointerOf(pointer, 'equals'), 'equals must be a boolean'))
  } else if (okAll || okAny) {
    if (keys.length !== 1) {
      issues.push(makeIssue(pointer, 'all/any condition must contain exactly one field'))
      ok = false
    }
    const listKey = okAll ? 'all' : 'any'
    const children = condition[listKey]
    if (!Array.isArray(children)) {
      issues.push(makeIssue(pointerOf(pointer, listKey), `${listKey} must be an array`))
      ok = false
    } else {
      if (children.length === 0) {
        issues.push(makeIssue(pointerOf(pointer, listKey), `${listKey} must not be empty`))
        ok = false
      }
      for (let i = 0; i < children.length; i += 1) {
        if (!validateConditionShape(children[i], `${pointerOf(pointer, listKey)}/${i}`, issues, { depth: depth + 1, state })) ok = false
      }
    }
  } else {
    issues.push(makeIssue(pointer, 'condition must be fact, all, or any'))
    ok = false
  }
  state.active.delete(condition)
  return ok
}

function validateVerdictShape(verdict, pointer, issues) {
  if (!isPlainObject(verdict)) {
    issues.push(makeIssue(pointer, 'verdict must be an object'))
    return
  }
  const status = verdict.status
  if (!['SUPPORTED', 'CONDITIONAL', 'UNSUPPORTED', 'UNVERIFIED'].includes(status)) {
    issues.push(makeIssue(pointerOf(pointer, 'status'), 'verdict status must be SUPPORTED, CONDITIONAL, UNSUPPORTED, or UNVERIFIED'))
    return
  }
  const expected = status === 'SUPPORTED'
    ? ['status', 'evidence']
    : status === 'CONDITIONAL'
      ? ['status', 'evidence', 'when', 'otherwise']
      : status === 'UNSUPPORTED'
        ? ['status', 'basis']
        : ['status', 'gap']
  checkObjectShape(verdict, pointer, expected, expected, issues)
  if (status === 'SUPPORTED' || status === 'CONDITIONAL') {
    if (Array.isArray(verdict.evidence)) checkUniqueArray(verdict.evidence, pointerOf(pointer, 'evidence'), 'evidence', issues, { nonEmpty: true })
    else issues.push(makeIssue(pointerOf(pointer, 'evidence'), 'evidence must be an array'))
    if (status === 'CONDITIONAL') {
      validateConditionShape(verdict.when, pointerOf(pointer, 'when'), issues)
      if (!isText(verdict.otherwise)) issues.push(makeIssue(pointerOf(pointer, 'otherwise'), 'otherwise must be a non-empty denial explanation'))
    }
  } else if (status === 'UNSUPPORTED') {
    if (!isText(verdict.basis)) issues.push(makeIssue(pointerOf(pointer, 'basis'), 'basis must be a non-empty string'))
  } else if (!isText(verdict.gap)) {
    issues.push(makeIssue(pointerOf(pointer, 'gap'), 'gap must be a non-empty string'))
  }
}

function validateExactVersion(value, pointer, issues) {
  if (typeof value !== 'string' || value === '') {
    issues.push(makeIssue(pointer, 'version must be an exact non-empty string'))
    return
  }
  if (!VERSION_PATTERN.test(value)) issues.push(makeIssue(pointer, 'version must be an exact pin without ranges'))
}

function validateCapabilityValue(value, pointer, issues, label = 'capability') {
  if (typeof value !== 'string' || !CAPABILITY_ID_PATTERN.test(value)) {
    issues.push(makeIssue(pointer, `${label} id must match ${CAPABILITY_ID_PATTERN}`))
    return false
  }
  if (RETIRED_SET.has(value)) {
    issues.push(makeIssue(pointer, `retired capability "${value}" is forbidden`))
    return false
  }
  return true
}

export function validateCatalogSchema(input) {
  const issues = []
  let catalog = input
  if (typeof input === 'string') {
    const parsed = parseStrictJson(input)
    if (!parsed.ok) return { ok: false, issues: parsed.issues, catalog: parsed.value }
    catalog = parsed.value
  }
  if (!isPlainObject(catalog)) {
    return { ok: false, issues: [makeIssue('/', 'catalog must be a JSON object')], catalog }
  }
  issues.push(...detectObjectCycles(catalog))
  let positive = 0
  if (!checkObjectShape(catalog, '', TOP_FIELDS, TOP_FIELDS, issues)) return { ok: false, issues, catalog }
  if (catalog.schema !== SCHEMA_VERSION || !Number.isInteger(catalog.schema)) {
    issues.push(makeIssue('/schema', 'schema must be integer 1'))
  } else positive += 1

  const contextIds = new Set()
  const definitionIds = new Set()
  const evidenceIds = new Set()
  const ruleIds = new Set()

  if (Array.isArray(catalog.contexts)) {
    catalog.contexts.forEach((context, index) => {
      const pointer = `/contexts/${index}`
      if (!checkObjectShape(context, pointer, CERTIFICATION_FIELDS, CERTIFICATION_FIELDS, issues)) return
      let ok = true
      if (!isId(context.id)) { issues.push(makeIssue(`${pointer}/id`, 'context id must be a UUID v4 Id')); ok = false }
      else if (contextIds.has(context.id)) { issues.push(makeIssue(`${pointer}/id`, `duplicate context id "${context.id}"`)); ok = false }
      else contextIds.add(context.id)
      if (!checkEnum(context.mode, MODES, `${pointer}/mode`, issues)) ok = false
      if (!checkEnum(context.host, HOSTS, `${pointer}/host`, issues)) ok = false
      validateExactVersion(context.dsh, `${pointer}/dsh`, issues)
      validateExactVersion(context.hostVersion, `${pointer}/hostVersion`, issues)
      if (!checkEnum(context.os, PLATFORMS, `${pointer}/os`, issues)) ok = false
      validateExactVersion(context.node, pointer + '/node', issues)
      for (const field of ['osBuild', 'arch', 'abi', 'packageName']) {
        if (!isText(context[field])) { issues.push(makeIssue(`${pointer}/${field}`, `${field} must be a non-empty string`)); ok = false }
      }
      validateExactVersion(context.version, `${pointer}/version`, issues)
      for (const field of ['tarball', 'core', 'adapter', 'provider', 'runtime']) {
        if (!isHash(context[field])) { issues.push(makeIssue(`${pointer}/${field}`, `${field} must be lowercase 64-hex SHA-256`)); ok = false }
      }
      if (!checkEnum(context.source, CERTIFICATION_SOURCES, `${pointer}/source`, issues)) ok = false
      if (ok && issues.length === 0) positive += 1
    })
  } else issues.push(makeIssue('/contexts', 'contexts must be an array'))

  if (Array.isArray(catalog.definitions)) {
    catalog.definitions.forEach((definition, index) => {
      const pointer = `/definitions/${index}`
      if (!checkObjectShape(definition, pointer, DEFINITION_FIELDS, DEFINITION_FIELDS, issues)) return
      let ok = true
      if (!validateCapabilityValue(definition.id, `${pointer}/id`, issues, 'definition')) ok = false
      else if (!ACTIVE_CAPABILITIES.includes(definition.id)) {
        issues.push(makeIssue(`${pointer}/id`, `definition "${definition.id}" is outside the frozen active capability vocabulary`))
        ok = false
      } else if (definitionIds.has(definition.id)) { issues.push(makeIssue(`${pointer}/id`, `duplicate definition "${definition.id}"`)); ok = false }
      else definitionIds.add(definition.id)
      if (!isText(definition.guarantee)) { issues.push(makeIssue(`${pointer}/guarantee`, 'guarantee must be a non-empty string')); ok = false }
      if (!isText(definition.owner)) { issues.push(makeIssue(`${pointer}/owner`, 'owner must be a non-empty string')); ok = false }
      if (!checkEnum(definition.kind, KINDS, `${pointer}/kind`, issues)) ok = false
      if (checkUniqueArray(definition.platforms, `${pointer}/platforms`, 'platform', issues, { nonEmpty: true })) {
        definition.platforms.forEach((platform, platformIndex) => {
          if (!PLATFORMS.includes(platform)) {
            issues.push(makeIssue(`${pointer}/platforms/${platformIndex}`, `unknown platform "${platform}"`))
            ok = false
          }
        })
      } else ok = false
      if (typeof definition.nativeProof !== 'boolean') { issues.push(makeIssue(`${pointer}/nativeProof`, 'nativeProof must be a boolean')); ok = false }
      if (ok) positive += 1
    })
  } else issues.push(makeIssue('/definitions', 'definitions must be an array'))

  if (Array.isArray(catalog.evidence)) {
    catalog.evidence.forEach((evidence, index) => {
      const pointer = `/evidence/${index}`
      if (!checkObjectShape(evidence, pointer, EVIDENCE_FIELDS, EVIDENCE_FIELDS, issues)) return
      let ok = true
      if (!isId(evidence.id)) { issues.push(makeIssue(`${pointer}/id`, 'evidence id must be a UUID v4 Id')); ok = false }
      else if (evidenceIds.has(evidence.id)) { issues.push(makeIssue(`${pointer}/id`, `duplicate evidence id "${evidence.id}"`)); ok = false }
      else evidenceIds.add(evidence.id)
      if (!isHash(evidence.report)) { issues.push(makeIssue(`${pointer}/report`, 'report must be lowercase 64-hex SHA-256')); ok = false }
      if (!isText(evidence.revision)) { issues.push(makeIssue(`${pointer}/revision`, 'revision must be a non-empty string')); ok = false }
      if (checkUniqueArray(evidence.contexts, `${pointer}/contexts`, 'context', issues, { nonEmpty: true })) {
        evidence.contexts.forEach((id, contextIndex) => {
          if (!isId(id)) { issues.push(makeIssue(`${pointer}/contexts/${contextIndex}`, 'context reference must be a UUID v4 Id')); ok = false }
        })
      } else ok = false
      if (checkUniqueArray(evidence.caps, `${pointer}/caps`, 'capability', issues, { nonEmpty: true })) {
        evidence.caps.forEach((cap, capIndex) => {
          if (!validateCapabilityValue(cap, `${pointer}/caps/${capIndex}`, issues)) ok = false
        })
      } else ok = false
      if (!checkEnum(evidence.scope, EVIDENCE_SCOPES, `${pointer}/scope`, issues)) ok = false
      for (const field of ['cases', 'negative']) {
        if (checkUniqueArray(evidence[field], `${pointer}/${field}`, field, issues, { nonEmpty: true })) {
          evidence[field].forEach((id, itemIndex) => {
            if (!isId(id)) { issues.push(makeIssue(`${pointer}/${field}/${itemIndex}`, `${field} entries must be UUID v4 Ids`)); ok = false }
          })
        } else ok = false
      }
      if (!checkEnum(evidence.result, EVIDENCE_RESULTS, `${pointer}/result`, issues)) ok = false
      if (ok) positive += 1
    })
  } else issues.push(makeIssue('/evidence', 'evidence must be an array'))

  if (Array.isArray(catalog.rules)) {
    catalog.rules.forEach((rule, index) => {
      const pointer = `/rules/${index}`
      if (!checkObjectShape(rule, pointer, RULE_FIELDS, ['id', 'contexts', 'cap', 'verdict'], issues)) return
      let ok = true
      if (!isId(rule.id)) { issues.push(makeIssue(`${pointer}/id`, 'rule id must be a UUID v4 Id')); ok = false }
      else if (ruleIds.has(rule.id)) { issues.push(makeIssue(`${pointer}/id`, `duplicate rule id "${rule.id}"`)); ok = false }
      else ruleIds.add(rule.id)
      if (checkUniqueArray(rule.contexts, `${pointer}/contexts`, 'context', issues, { nonEmpty: true })) {
        rule.contexts.forEach((id, contextIndex) => {
          if (!isId(id)) { issues.push(makeIssue(`${pointer}/contexts/${contextIndex}`, 'rule context must be a UUID v4 Id')); ok = false }
        })
      } else ok = false
      if (!validateCapabilityValue(rule.cap, `${pointer}/cap`, issues, 'rule capability')) ok = false
      if (Object.prototype.hasOwnProperty.call(rule, 'replaces')) {
        if (!isId(rule.replaces)) { issues.push(makeIssue(`${pointer}/replaces`, 'replaces must be a UUID v4 Id')); ok = false }
      }
      const before = issues.length
      validateVerdictShape(rule.verdict, `${pointer}/verdict`, issues)
      if (issues.length !== before) ok = false
      if (ok) positive += 1
    })
  } else issues.push(makeIssue('/rules', 'rules must be an array'))

  if (Array.isArray(catalog.requirements)) {
    catalog.requirements.forEach((need, index) => {
      const pointer = `/requirements/${index}`
      if (!checkObjectShape(need, pointer, NEED_FIELDS, NEED_FIELDS, issues)) return
      let ok = true
      if (!isText(need.operation)) { issues.push(makeIssue(`${pointer}/operation`, 'operation must be a non-empty string')); ok = false }
      if (!isText(need.contract)) { issues.push(makeIssue(`${pointer}/contract`, 'contract must be a non-empty string')); ok = false }
      if (checkUniqueArray(need.all, `${pointer}/all`, 'capability', issues)) {
        need.all.forEach((cap, capIndex) => {
          if (!validateCapabilityValue(cap, `${pointer}/all/${capIndex}`, issues)) ok = false
        })
      } else ok = false
      if (!Array.isArray(need.extra)) {
        issues.push(makeIssue(`${pointer}/extra`, 'extra must be an array'))
        ok = false
      } else {
        need.extra.forEach((entry, extraIndex) => {
          const entryPointer = `${pointer}/extra/${extraIndex}`
          if (!checkObjectShape(entry, entryPointer, ['when', 'require'], ['when', 'require'], issues)) { ok = false; return }
          const before = issues.length
          validateConditionShape(entry.when, `${entryPointer}/when`, issues)
          if (checkUniqueArray(entry.require, `${entryPointer}/require`, 'capability', issues, { nonEmpty: true })) {
            entry.require.forEach((cap, capIndex) => {
              if (!validateCapabilityValue(cap, `${entryPointer}/require/${capIndex}`, issues)) ok = false
            })
          } else ok = false
          if (issues.length !== before) ok = false
        })
      }
      if (!checkEnum(need.denialScope, DENIAL_SCOPES, `${pointer}/denialScope`, issues)) ok = false
      if (ok) positive += 1
    })
  } else issues.push(makeIssue('/requirements', 'requirements must be an array'))

  // Referential integrity checks (only when arrays exist).
  const checkCapRef = (cap, pointer) => {
    if (typeof cap === 'string' && CAPABILITY_ID_PATTERN.test(cap) && !RETIRED_SET.has(cap) && !definitionIds.has(cap)) {
      issues.push(makeIssue(pointer, `referenced capability "${cap}" has no definition`))
    }
  }
  if (Array.isArray(catalog.rules)) {
    catalog.rules.forEach((rule, index) => {
      if (!isPlainObject(rule)) return
      if (Array.isArray(rule.contexts)) {
        rule.contexts.forEach((id, i) => {
          if (isId(id) && !contextIds.has(id)) issues.push(makeIssue(`/rules/${index}/contexts/${i}`, `referenced context "${id}" does not exist`))
        })
      }
      checkCapRef(rule.cap, `/rules/${index}/cap`)
      if (rule.replaces !== undefined && isId(rule.replaces) && !ruleIds.has(rule.replaces)) {
        issues.push(makeIssue(`/rules/${index}/replaces`, `referenced rule "${rule.replaces}" does not exist`))
      }
      const verdict = rule.verdict
      if (isPlainObject(verdict) && Array.isArray(verdict.evidence)) {
        verdict.evidence.forEach((id, i) => {
          if (isId(id) && !evidenceIds.has(id)) issues.push(makeIssue(`/rules/${index}/verdict/evidence/${i}`, `referenced evidence "${id}" does not exist`))
        })
      }
    })
  }
  if (Array.isArray(catalog.requirements)) {
    catalog.requirements.forEach((need, index) => {
      if (!isPlainObject(need)) return
      if (Array.isArray(need.all)) need.all.forEach((cap, i) => checkCapRef(cap, `/requirements/${index}/all/${i}`))
      if (Array.isArray(need.extra)) {
        need.extra.forEach((entry, e) => {
          if (isPlainObject(entry) && Array.isArray(entry.require)) entry.require.forEach((cap, i) => checkCapRef(cap, `/requirements/${index}/extra/${e}/require/${i}`))
        })
      }
    })
  }
  if (Array.isArray(catalog.evidence)) {
    catalog.evidence.forEach((evidence, index) => {
      if (!isPlainObject(evidence)) return
      if (Array.isArray(evidence.contexts)) evidence.contexts.forEach((id, i) => {
        if (isId(id) && !contextIds.has(id)) issues.push(makeIssue(`/evidence/${index}/contexts/${i}`, `referenced context "${id}" does not exist`))
      })
      if (Array.isArray(evidence.caps)) evidence.caps.forEach((cap, i) => checkCapRef(cap, `/evidence/${index}/caps/${i}`))
    })
  }

  return { ok: issues.length === 0, issues, catalog, positive }
}

// ---------------------------------------------------------------------------
// Frozen operation requirements (shared + operation-capabilities expansions).
// ---------------------------------------------------------------------------

const WRITE_SHARED_EXTRAS = [
  { when: { fact: 'session.workspaceWrite', equals: true }, require: ['grant.scoped', 'admission.ordered.native', 'grant.native.call'] },
  { when: { fact: 'session.workspaceWrite', equals: false }, require: ['grant.fixed', 'grant.fixed.readonly'] },
  { when: { fact: 'dispatch.known', equals: false }, require: ['grant.cap', 'grant.cap.unbound'] },
  { when: { fact: 'target.unrestricted', equals: true }, require: ['grant.deny', 'grant.deny.full', 'home.protect', 'home.protect.full', 'approval.once'] },
]

const PROCESS_SHARED_EXTRAS = [
  { when: { fact: 'session.workspaceWrite', equals: true }, require: ['grant.scoped', 'admission.ordered.native', 'grant.native.call'] },
  { when: { fact: 'dispatch.known', equals: false }, require: ['grant.cap', 'grant.cap.unbound'] },
  { when: { fact: 'target.unrestricted', equals: true }, require: ['grant.fixed', 'grant.deny', 'grant.deny.full', 'home.protect', 'home.protect.full', 'approval.once'] },
  { when: { fact: 'run.covered', equals: true }, require: ['fs.managed.delta', 'pty.snapshot', 'ptc.snapshot', 'ptc.admit'] },
]

function need(operation, all, extra, denialScope = 'operation', contract = 'TGT-CAPABILITY') {
  return { operation, contract, all: [...all], extra: extra.map(entry => ({ when: structuredClone(entry.when), require: [...entry.require] })), denialScope }
}

/** Build the full frozen operation requirement table (fresh objects). */
export function defaultRequirements() {
  const write = (op, extra = []) => need(op, ['identity.root', 'fs.path', 'fs.managed.delta'], extra, 'root')
  const process = (op, extra = []) => need(op, ['process.confine', 'process.admit'], extra, 'tool')
  return [
    // Shared management rows.
    need('add', ['host.confirm'], [{ when: { fact: 'targets.pinned', equals: true }, require: ['identity.root'] }], 'root'),
    need('access', ['host.confirm'], [{ when: { fact: 'targets.pinned', equals: true }, require: ['identity.root'] }], 'root'),
    need('restore', ['host.confirm', 'identity.root'], [], 'root'),
    need('refresh', [], [{ when: { fact: 'targets.pinned', equals: true }, require: ['identity.root'] }], 'root'),
    need('remove', [], [], 'root'),
    need('revoke', [], [], 'root'),
    need('alias', [], [{ when: { fact: 'targets.pinned', equals: true }, require: ['host.confirm'] }], 'root'),
    need('order', [], [{ when: { fact: 'targets.pinned', equals: true }, require: ['identity.root'] }], 'root'),
    // Shared read/context routing rows.
    need('files', ['files.local'], [], 'operation'),
    need('tree', ['files.local'], [], 'operation'),
    need('search', ['files.local'], [], 'operation'),
    need('instructions', ['context.instructions'], [], 'operation'),
    need('skills', ['skills.route'], [], 'operation'),
    need('lsp', ['lsp.route'], [], 'operation'),
    // Operation-capabilities rows.
    need('fork', ['host.confirm', 'identity.root'], [], 'root'),
    need('migrate', ['host.confirm', 'identity.root'], [], 'root'),
    write('write', [...WRITE_SHARED_EXTRAS, { when: { fact: 'target.unrestricted', equals: false }, require: ['fs.overwrite'] }]),
    write('edit', [...WRITE_SHARED_EXTRAS, { when: { fact: 'target.unrestricted', equals: false }, require: ['fs.overwrite'] }]),
    write('apply_patch', [...WRITE_SHARED_EXTRAS, { when: { fact: 'target.unrestricted', equals: false }, require: ['fs.overwrite'] }]),
    need('write.exclusive', ['identity.root', 'fs.path', 'fs.managed.delta', 'fs.exclusive'], [], 'root'),
    need('write.overwrite', ['identity.root', 'fs.path', 'fs.managed.delta', 'fs.overwrite'], [], 'root'),
    need('write.staging', ['identity.root', 'fs.path', 'fs.managed.delta', 'fs.staging', 'fs.overwrite'], [], 'root'),
    need('write.residue', ['identity.root', 'fs.path', 'fs.managed.delta', 'fs.residue'], [], 'root'),
    need('write.bound', ['identity.root', 'fs.path', 'fs.managed.delta', 'fs.bound'], [], 'root'),
    need('delete', ['identity.root', 'fs.path', 'fs.managed.delta', 'fs.delete'], [
      ...WRITE_SHARED_EXTRAS,
      { when: { fact: 'targets.pinned', equals: true }, require: ['fs.residue'] },
    ], 'root'),
    need('move', ['identity.root', 'fs.path', 'fs.managed.delta', 'fs.move.paths'], [
      ...WRITE_SHARED_EXTRAS,
      { when: { fact: 'targets.pinned', equals: true }, require: ['fs.delete', 'fs.overwrite', 'fs.staging', 'fs.residue'] },
    ], 'root'),
    process('bash', PROCESS_SHARED_EXTRAS),
    process('pwsh', PROCESS_SHARED_EXTRAS),
    process('run_code', PROCESS_SHARED_EXTRAS),
    need('run_code.windows', ['process.confine', 'process.admit', 'process.confine.extra'], [], 'tool'),
    need('terminal_open', ['process.confine', 'process.admit', 'pty.snapshot'], [
      { when: { fact: 'run.covered', equals: true }, require: ['pty.snapshot'] },
      { when: { fact: 'session.workspaceWrite', equals: true }, require: ['grant.scoped'] },
      { when: { fact: 'dispatch.known', equals: false }, require: ['grant.cap', 'grant.cap.unbound'] },
    ], 'tool'),
    need('terminal_send', ['pty.snapshot', 'pty.owner'], [
      { when: { fact: 'dispatch.known', equals: false }, require: ['grant.cap', 'grant.cap.unbound'] },
    ], 'tool'),
    need('ptc.resubmit', ['ptc.snapshot', 'ptc.admit'], [
      { when: { fact: 'session.workspaceWrite', equals: true }, require: ['grant.scoped'] },
      { when: { fact: 'dispatch.known', equals: false }, require: ['grant.cap', 'grant.cap.unbound'] },
      // Require a current probe. A false probe separately denies reuse in requireCapabilities.
      { when: { fact: 'run.covered', equals: true }, require: ['ptc.snapshot'] },
    ], 'tool'),
    need('remote_bash', ['ssh.control', 'ssh.exec'], [], 'host', 'TGT-REMOTE'),
    need('remote_bash.windows', ['ssh.control', 'ssh.exec', 'ssh.windows'], [], 'host', 'TGT-REMOTE'),
    need('remote_bash.wsl', ['ssh.control', 'ssh.exec', 'ssh.wsl'], [], 'host', 'TGT-REMOTE'),
    need('remote_copy', ['ssh.control', 'ssh.copy'], [], 'host', 'TGT-REMOTE'),
    need('remote_copy.windows', ['ssh.control', 'ssh.copy', 'ssh.windows'], [], 'host', 'TGT-REMOTE'),
    need('remote_list', ['ssh.control', 'remote.list'], [], 'operation', 'TGT-REMOTE'),
    need('remote_search', ['ssh.control', 'remote.search'], [], 'operation', 'TGT-REMOTE'),
    need('remote_preview', ['ssh.control', 'remote.preview'], [], 'operation', 'TGT-REMOTE'),
    need('remote_download', ['ssh.control', 'remote.download'], [], 'operation', 'TGT-REMOTE'),
    need('worktree', ['worktree.proof'], [], 'operation', 'TGT-WORKTREE'),
    need('review', ['review.snapshot'], [], 'operation', 'TGT-REVIEW'),
    need('ops', ['ops.guard'], [], 'operation', 'TGT-OPS'),
    need('protect.transition', ['session.full.veto'], [
      { when: { fact: 'targets.pinned', equals: true }, require: ['grant.deny', 'home.protect'] },
    ], 'session', 'TGT-LIFECYCLE'),
    need('mode', ['host.restart'], [
      { when: { fact: 'targets.pinned', equals: true }, require: ['host.confirm'] },
    ], 'host', 'TGT-HOST'),
    need('disable', ['host.cleanup'], [
      { when: { fact: 'targets.pinned', equals: true }, require: ['host.confirm'] },
    ], 'host', 'TGT-DISTRIBUTION'),
    need('uninstall', ['host.cleanup'], [
      { when: { fact: 'targets.pinned', equals: true }, require: ['host.confirm'] },
    ], 'host', 'TGT-DISTRIBUTION'),
  ]
}

export const FROZEN_REQUIREMENTS = Object.freeze(defaultRequirements())

// ---------------------------------------------------------------------------
// Condition evaluation and finite enumeration.
// ---------------------------------------------------------------------------

export function usedFacts(condition, out = new Set()) {
  if (!isPlainObject(condition)) return out
  if (typeof condition.fact === 'string') out.add(condition.fact)
  if (Array.isArray(condition.all)) for (const child of condition.all) usedFacts(child, out)
  if (Array.isArray(condition.any)) for (const child of condition.any) usedFacts(child, out)
  return out
}

/** Tri-state evaluation. Missing, unknown, or expired facts make the expression unavailable. */
export function evaluateCondition(condition, facts = {}, { expiredFacts = [] } = {}) {
  const expired = new Set(expiredFacts)
  const evaluate = node => {
    if (!isPlainObject(node)) return undefined
    if (typeof node.fact === 'string') {
      if (!FACTS.includes(node.fact) || expired.has(node.fact)) return undefined
      const value = isPlainObject(facts) ? facts[node.fact] : undefined
      if (typeof value !== 'boolean') return undefined
      return value === node.equals
    }
    const children = Array.isArray(node.all) ? node.all : Array.isArray(node.any) ? node.any : undefined
    if (children === undefined || children.length === 0) return undefined
    const conjunction = Array.isArray(node.all)
    let value = conjunction
    for (const child of children) {
      const result = evaluate(child)
      if (result === undefined) return undefined
      if (result !== conjunction) value = result
    }
    return value
  }
  return evaluate(condition)
}

export function enumerateCondition(condition) {
  let trueCount = 0
  let falseCount = 0
  const facts = {}
  for (let mask = 0; mask < (1 << FACTS.length); mask += 1) {
    for (let bit = 0; bit < FACTS.length; bit += 1) facts[FACTS[bit]] = (mask & (1 << bit)) !== 0
    const value = evaluateCondition(condition, facts)
    if (value === true) trueCount += 1
    else if (value === false) falseCount += 1
  }
  return { total: 1 << FACTS.length, trueCount, falseCount }
}

// ---------------------------------------------------------------------------
// Target/context mapping, catalog building, and deterministic generation.
// ---------------------------------------------------------------------------

export function normalizeTargetVersion(value) {
  return String(value ?? '').replace(/^(?:dsh-electron-|dsh-|tui-|tui:)/u, '')
}

let cachedSupportVersions
function defaultSupportVersions() {
  if (cachedSupportVersions === undefined) {
    try {
      cachedSupportVersions = readSupportVersions(REPO_ROOT).local
    } catch {
      cachedSupportVersions = []
    }
  }
  return cachedSupportVersions
}

/** Accept an explicit support list, a support matrix object, or the repo matrix. */
export function resolveSupportVersions(input) {
  if (Array.isArray(input)) return input.filter(value => typeof value === 'string')
  if (isPlainObject(input)) {
    if (Array.isArray(input.local)) return input.local.filter(value => typeof value === 'string')
    if (Array.isArray(input.supportVersions)) return input.supportVersions.filter(value => typeof value === 'string')
    if (isPlainObject(input.supportMatrix)) return resolveSupportVersions(input.supportMatrix)
  }
  return defaultSupportVersions()
}

export function sealedHostVersions(record) {
  const env = record.environment
  if (!isText(env?.dshVersion)) return undefined
  if (env.host !== 'tui') {
    if (env.tui !== undefined || !/^\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?$/u.test(env.dshVersion)) return undefined
    return { dsh: env.dshVersion, hostVersion: env.dshVersion }
  }
  const rows = Array.isArray(record.checks) ? record.checks.filter(row => row?.id === 'tui-dsh-backend') : []
  const backend = rows[0]
  if (rows.length !== 1 || backend.kind !== 'artifact' || backend.result !== 'pass' ||
    !isText(backend.actual) || !/^0\.2\.\d+(?:-[a-z]+\.\d+)?$/u.test(backend.actual) ||
    env.hostArtifact !== 'tui-npm' || env.tui?.name !== '@deepseek-harness-tui/dsh-tui' ||
    env.tui.version !== '0.20.2' || env.tui.version !== env.dshVersion) return undefined
  return { dsh: backend.actual, hostVersion: env.tui.version }
}

export function matchesTuiBackend(record, supportVersions, baseline) {
  const versions = sealedHostVersions(record)
  return record.environment?.host === 'tui' && versions !== undefined &&
    resolveSupportVersions(supportVersions).includes(versions.dsh) &&
    (baseline === undefined || baseline === versions.dsh)
}

export function matchesSealedVersions(context, record) {
  const versions = sealedHostVersions(record)
  return versions !== undefined && context.dsh === versions.dsh && context.hostVersion === versions.hostVersion
}

export function targetMatchesContext(target, context, supportVersions) {
  if (!isPlainObject(target) || !isPlainObject(context)) return false
  if (context.host !== target.host || context.os !== target.platform ||
    !Array.isArray(target.modes) || !target.modes.includes(context.mode)) return false
  if (context.host === 'tui') {
    return target.artifact === 'tui-npm' && target.dshVersion === 'tui-0.20.2' && context.hostVersion === '0.20.2' &&
      resolveSupportVersions(supportVersions).includes(context.dsh)
  }
  if (!isText(context.dsh) || context.dsh !== context.hostVersion ||
    context.dsh !== normalizeTargetVersion(context.dsh) || !isText(target.dshVersion) ||
    target.dshVersion.startsWith('tui')) return false
  if (target.dshVersion === 'support-matrix') {
    return resolveSupportVersions(supportVersions).map(normalizeTargetVersion).includes(context.dsh)
  }
  return normalizeTargetVersion(target.dshVersion) === context.dsh
}

export function mapTargetsToContexts(targets = [], contexts = [], supportVersions) {
  const byTarget = {}
  const byContext = {}
  for (const target of targets) byTarget[target.id] = []
  for (const context of contexts) byContext[context.id] = []
  for (const target of targets) {
    for (const context of contexts) {
      if (!targetMatchesContext(target, context, supportVersions)) continue
      byTarget[target.id].push(context.id)
      byContext[context.id].push(target.id)
    }
  }
  const missingTargets = targets.filter(target => (byTarget[target.id] ?? []).length === 0)
  const unmappedContexts = contexts.filter(context => (byContext[context.id] ?? []).length === 0)
  return { byTarget, byContext, missingTargets, unmappedContexts }
}

export function loadReleaseTargets(root = REPO_ROOT) {
  const file = join(root, 'scripts/acceptance/certification.json')
  if (!existsSync(file)) return []
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  return Array.isArray(parsed.targets) ? parsed.targets : []
}

function normalizeEvidenceRecord(record) {
  if (!isPlainObject(record)) return record
  if (isPlainObject(record.evidence)) return record.evidence
  const fields = EVIDENCE_FIELDS
  if (fields.every(field => Object.prototype.hasOwnProperty.call(record, field))) {
    const out = {}
    for (const field of fields) out[field] = record[field]
    return out
  }
  return record
}

function requiresNativeProof(definition) {
  return definition?.nativeProof === true || !OPTIONAL_SET.has(definition?.id)
}

function supportableEvidence(record, context, definition) {
  const cap = definition.id
  return isPlainObject(record)
    && record.result === 'pass'
    && context.source === 'verified'
    && (!requiresNativeProof(definition) || record.scope === 'native')
    && Array.isArray(record.contexts) && record.contexts.includes(context.id)
    && Array.isArray(record.caps) && record.caps.includes(cap)
    && Array.isArray(record.cases) && record.cases.length > 0
    && Array.isArray(record.negative) && record.negative.length > 0
}

function deriveRulesFromEvidence(contexts, definitions, evidence, certifiedEvidenceIds) {
  const rules = []
  const sortedContexts = [...contexts].sort((a, b) => String(a.id).localeCompare(String(b.id)))
  const sortedDefinitions = [...definitions].sort((a, b) => String(a.id).localeCompare(String(b.id)))
  for (const context of sortedContexts) {
    for (const definition of sortedDefinitions) {
      const related = evidence.filter(record => isPlainObject(record) && Array.isArray(record.caps) && record.caps.includes(definition.id)
        && Array.isArray(record.contexts) && record.contexts.includes(context.id))
      const qualifying = related.filter(record => supportableEvidence(record, context, definition))
      const backing = qualifying.filter(record => certifiedEvidenceIds === undefined || certifiedEvidenceIds.has(record.id))
        .map(record => record.id).sort()
      const id = stableId(`rule|${context.id}|${definition.id}`)
      if (backing.length > 0) {
        rules.push({ id, contexts: [context.id], cap: definition.id, verdict: { status: 'SUPPORTED', evidence: backing } })
      } else {
        let gap = `no verified evidence for ${definition.id} in context ${context.id}`
        if (context.source !== 'verified') gap = `context source ${context.source} cannot certify ${definition.id}`
        else if (requiresNativeProof(definition) && !related.some(record => record.scope === 'native')) {
          gap = 'missing independently verified native observations for ' + definition.id
        } else if (qualifying.length > 0) gap = `target certification incomplete for ${definition.id} in context ${context.id}`
        else if (related.length > 0) gap = `evidence result "${related[0].result}" cannot certify ${definition.id} in context ${context.id}`
        rules.push({ id, contexts: [context.id], cap: definition.id, verdict: { status: 'UNVERIFIED', gap } })
      }
    }
  }
  return rules
}

/**
 * Build one catalog from explicit inputs only. No context identity or report
 * digest is fabricated: absent contexts yield zero rules, and absent passing
 * evidence yields UNVERIFIED rules for supplied contexts.
 */
export function buildCatalog({
  certifiedEvidenceIds,
  definitions,
  evidence,
  contexts = [],
  rules,
  requirements,
  evidenceRuns,
} = {}) {
  const chosenDefinitions = definitions ?? defaultDefinitions()
  const chosenRequirements = requirements ?? defaultRequirements()
  const chosenContexts = Array.isArray(contexts) ? contexts : []
  const sourceEvidence = evidence ?? (Array.isArray(evidenceRuns) ? evidenceRuns.map(normalizeEvidenceRecord) : [])
  const chosenEvidence = Array.isArray(sourceEvidence) ? sourceEvidence : []
  const chosenRules = rules ?? deriveRulesFromEvidence(chosenContexts, chosenDefinitions, chosenEvidence, certifiedEvidenceIds)
  return {
    schema: SCHEMA_VERSION,
    contexts: chosenContexts,
    definitions: chosenDefinitions,
    rules: chosenRules,
    requirements: chosenRequirements,
    evidence: chosenEvidence,
  }
}

/** Deterministic catalog generator. Targets never fabricate environments or hashes. */
export function generateCatalog({
  root = REPO_ROOT,
  contexts = [],
  definitions,
  requirements,
  evidence,
  rules,
  evidenceRuns,
} = {}) {
  return buildCatalog({
    targets: loadReleaseTargets(root),
    definitions,
    requirements,
    contexts,
    evidence,
    rules,
    evidenceRuns,
  })
}

// ---------------------------------------------------------------------------
// Context compilation and gates 1-3 (Schema, Completeness, Evidence).
// ---------------------------------------------------------------------------

/** Compile effective rules for one context. Duplicate bases/replaces invalidate the context. */
export function compileContext(catalog, contextId) {
  const issues = []
  const rules = Array.isArray(catalog?.rules) ? catalog.rules : []
  const baseById = new Map()
  const baseByCap = new Map()
  const replacementsByCap = new Map()
  rules.forEach((rule, index) => {
    if (!isPlainObject(rule) || !Array.isArray(rule.contexts) || !rule.contexts.includes(contextId)) return
    if (rule.replaces === undefined) {
      if (baseByCap.has(rule.cap)) {
        issues.push(makeIssue(`/rules/${index}`, `duplicate base rule for capability "${rule.cap}" in context ${contextId}`))
        return
      }
      baseById.set(rule.id, { rule, index })
      baseByCap.set(rule.cap, { rule, index })
      return
    }
    const list = replacementsByCap.get(rule.cap) ?? []
    list.push({ rule, index })
    replacementsByCap.set(rule.cap, list)
  })
  for (const [cap, list] of replacementsByCap) {
    if (list.length > 1) {
      issues.push(makeIssue(`/rules/${list[1].index}`, `capability "${cap}" has more than one replacement rule in context ${contextId}`))
    }
  }
  const ruleById = new Map()
  rules.forEach((rule, index) => {
    if (!isPlainObject(rule) || !Array.isArray(rule.contexts) || !rule.contexts.includes(contextId)) return
    if (isText(rule.id) && !ruleById.has(rule.id)) ruleById.set(rule.id, { rule, index })
  })
  rules.forEach((rule, index) => {
    if (!isPlainObject(rule) || !Array.isArray(rule.contexts) || !rule.contexts.includes(contextId)) return
    if (rule.replaces === undefined) return
    const targetAny = ruleById.get(rule.replaces)
    if (targetAny === undefined) {
      issues.push(makeIssue(`/rules/${index}/replaces`, `rule "${rule.id}" replaces a missing base rule "${rule.replaces}" in context ${contextId}`))
      return
    }
    if (targetAny.rule.replaces !== undefined) {
      issues.push(makeIssue(`/rules/${index}/replaces`, `rule "${rule.id}" chains a replacement over "${rule.replaces}"`))
      return
    }
    const target = baseById.get(rule.replaces)
    if (target === undefined) {
      issues.push(makeIssue(`/rules/${index}/replaces`, `rule "${rule.id}" replaces a missing base rule "${rule.replaces}" in context ${contextId}`))
      return
    }
    if (target.rule.cap !== rule.cap) {
      issues.push(makeIssue(`/rules/${index}/replaces`, `rule "${rule.id}" replaces a rule for capability "${target.rule.cap}" across capabilities`))
      return
    }
  })
  const verdicts = new Map()
  for (const [cap, base] of baseByCap) {
    const replacement = (replacementsByCap.get(cap) ?? []).find(entry => {
      const target = baseById.get(entry.rule.replaces)
      return target !== undefined && target.rule.id === base.rule.id && target.rule.replaces === undefined && target.rule.cap === entry.rule.cap
    })
    const rule = replacement?.rule ?? base.rule
    verdicts.set(cap, { verdict: rule.verdict, rule, baseRule: base.rule })
  }
  return { ok: issues.length === 0, verdicts, issues }
}

/** Compile every declared context for distribution and consistency checks. */
export function compileCatalog(catalog) {
  const issues = []
  const byContext = {}
  const contexts = Array.isArray(catalog?.contexts) ? catalog.contexts : []
  for (const context of contexts) {
    if (!isPlainObject(context) || !isId(context.id)) continue
    const compiled = compileContext(catalog, context.id)
    byContext[context.id] = compiled.verdicts
    for (const issue of compiled.issues) issues.push(makeIssue(issue.pointer, `${context.id}: ${issue.reason}`))
  }
  return { ok: issues.length === 0, byContext, issues }
}

function gateResult(gate, issues, positive, codeFail) {
  return {
    gate,
    ok: issues.length === 0,
    code: issues.length === 0 ? 'ok' : codeFail,
    issues,
    positive,
    negative: issues.length,
  }
}

export function gateSchema(catalogInput) {
  const result = validateCatalogSchema(catalogInput)
  return {
    ...gateResult('schema', result.issues, result.positive ?? 0, 'invalid-capability-registry'),
    catalog: result.catalog,
  }
}

function checkEntryList({ entries, callGraph, requirementsByOperation, definitionsById, issues }) {
  const checkOp = (operation, pointer, label) => {
    if (!isText(operation)) {
      issues.push(makeIssue(pointer, `${label} operation must be a non-empty string`))
      return undefined
    }
    const need = requirementsByOperation.get(operation)
    if (need === undefined) issues.push(makeIssue(pointer, `${label} references missing operation requirement "${operation}"`))
    return need
  }
  const checkCap = (cap, pointer, need, label) => {
    if (!isCapabilityId(cap)) {
      issues.push(makeIssue(pointer, `${label} has invalid capability id "${String(cap)}"`))
      return
    }
    if (RETIRED_SET.has(cap)) {
      issues.push(makeIssue(pointer, `${label} references retired capability "${cap}"`))
      return
    }
    if (!definitionsById.has(cap)) issues.push(makeIssue(pointer, `${label} capability "${cap}" has no definition`))
    if (need !== undefined) {
      const required = new Set([...(need.all ?? [])])
      for (const entry of need.extra ?? []) for (const extraCap of entry.require ?? []) required.add(extraCap)
      if (!required.has(cap)) issues.push(makeIssue(pointer, `${label} operation "${need.operation}" is missing required variant capability "${cap}"`))
    }
  }
  if (entries !== undefined) {
    if (!Array.isArray(entries)) issues.push(makeIssue('/entries', 'entries must be an array'))
    else entries.forEach((entry, index) => {
      const pointer = `/entries/${index}`
      if (typeof entry === 'string') {
        if (entry.includes(':')) {
          const [operation, cap] = entry.split(':')
          const need = checkOp(operation, pointer, 'entry')
          checkCap(cap, pointer, need, 'entry variant')
        } else if (requirementsByOperation.has(entry)) {
          checkOp(entry, pointer, 'entry')
        } else if (isCapabilityId(entry)) {
          if (!definitionsById.has(entry)) issues.push(makeIssue(pointer, `entry capability "${entry}" has no definition`))
        } else checkOp(entry, pointer, 'entry')
        return
      }
      if (!isPlainObject(entry)) {
        issues.push(makeIssue(pointer, 'entry must be a string or object'))
        return
      }
      const need = checkOp(entry.operation, `${pointer}/operation`, 'entry')
      const caps = [...(Array.isArray(entry.all) ? entry.all : []), ...(Array.isArray(entry.requires) ? entry.requires : [])]
      if (entry.variant !== undefined) caps.push(entry.variant)
      caps.forEach((cap, capIndex) => checkCap(cap, `${pointer}/caps/${capIndex}`, need, 'entry'))
      if (entry.platform !== undefined && !PLATFORMS.includes(entry.platform)) issues.push(makeIssue(`${pointer}/platform`, `unknown platform "${entry.platform}"`))
      if (entry.context !== undefined && !isId(entry.context)) issues.push(makeIssue(`${pointer}/context`, 'entry context must be a UUID v4 Id'))
    })
  }
  if (callGraph !== undefined) {
    const visitGraph = (value, pointer) => {
      if (typeof value === 'string') {
        if (requirementsByOperation.has(value)) {
          checkOp(value, pointer, 'call graph')
        } else if (isCapabilityId(value)) {
          if (!definitionsById.has(value)) issues.push(makeIssue(pointer, `call graph references missing operation requirement "${value}" (or undefined capability)`))
        } else checkOp(value, pointer, 'call graph')
        return
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => visitGraph(item, `${pointer}/${index}`))
        return
      }
      if (!isPlainObject(value)) {
        issues.push(makeIssue(pointer, 'call graph entry must be a string, array, or object'))
        return
      }
      if (value.operation !== undefined || value.to !== undefined) {
        const op = value.operation ?? value.to
        const need = checkOp(op, pointer, 'call graph')
        const caps = [...(Array.isArray(value.caps) ? value.caps : []), ...(Array.isArray(value.requires) ? value.requires : [])]
        if (value.cap !== undefined) caps.push(value.cap)
        caps.forEach((cap, index) => checkCap(cap, `${pointer}/caps/${index}`, need, 'call graph'))
        if (Array.isArray(value.children)) value.children.forEach((child, index) => visitGraph(child, `${pointer}/children/${index}`))
        return
      }
      for (const [operation, children] of Object.entries(value)) {
        const need = checkOp(operation, pointerOf(pointer, operation), 'call graph')
        if (Array.isArray(children)) {
          for (let index = 0; index < children.length; index += 1) {
            const child = children[index]
            if (typeof child === 'string') {
              if (requirementsByOperation.has(child)) checkOp(child, `${pointerOf(pointer, operation)}/${index}`, 'call graph')
              else if (isCapabilityId(child)) {
                if (definitionsById.has(child)) checkCap(child, `${pointerOf(pointer, operation)}/${index}`, need, 'call graph')
                else issues.push(makeIssue(`${pointerOf(pointer, operation)}/${index}`, `call graph references missing operation requirement "${child}" (or undefined capability)`))
              } else checkOp(child, `${pointerOf(pointer, operation)}/${index}`, 'call graph')
            } else visitGraph(child, `${pointerOf(pointer, operation)}/${index}`)
          }
        } else if (isPlainObject(children)) visitGraph(children, pointerOf(pointer, operation))
      }
    }
    visitGraph(callGraph, '/callGraph')
  }
}

// A direct resolver call must preserve the same minimum as the static gate.
// A caller may add requirements, never remove an all/extra dependency.
function missingNeedCapabilities(expected, need, report) {
  const missing = []
  for (const cap of expected.all) {
    if (!Array.isArray(need.all) || !need.all.includes(cap)) {
      missing.push(cap)
      report?.('all', `missing required capability "${cap}" for operation "${expected.operation}"`)
    }
  }
  for (const expectedExtra of expected.extra) {
    const wantedCondition = canonicalJson(expectedExtra.when)
    const matching = (Array.isArray(need.extra) ? need.extra : []).filter(entry => canonicalJson(entry?.when) === wantedCondition)
    if (matching.length === 0) {
      missing.push(...expectedExtra.require)
      report?.('extra', `missing required extra variant for operation "${expected.operation}" (${wantedCondition})`)
      continue
    }
    for (const cap of expectedExtra.require) {
      if (!matching.some(entry => Array.isArray(entry.require) && entry.require.includes(cap))) {
        missing.push(cap)
        report?.('extra', `extra variant for operation "${expected.operation}" is missing capability "${cap}"`)
      }
    }
  }
  return missing
}

export function gateCompleteness(catalog, options = {}) {
  const issues = []
  const root = options.root ?? REPO_ROOT
  const targets = options.targets ?? loadReleaseTargets(root)
  const expectedDefinitions = options.expectedDefinitions ?? ACTIVE_CAPABILITIES
  // Explicit checks can impose additional requirements, never replace the frozen minimum.
  const expectedRequirements = [...FROZEN_REQUIREMENTS]
  if (options.expectedRequirements !== undefined) {
    const extra = options.expectedRequirements
    if (Array.isArray(extra) && extra.every(row => isPlainObject(row) && isText(row.operation) &&
      Array.isArray(row.all) && Array.isArray(row.extra) && row.extra.every(entry =>
        isPlainObject(entry) && isPlainObject(entry.when) && Array.isArray(entry.require)))) {
      for (const row of extra) expectedRequirements.push(row)
    } else issues.push(makeIssue('/expectedRequirements', 'expected requirements must be operation needs'))
  }
  const contexts = Array.isArray(catalog?.contexts) ? catalog.contexts : []
  const definitions = Array.isArray(catalog?.definitions) ? catalog.definitions : []
  const rules = Array.isArray(catalog?.rules) ? catalog.rules : []
  const requirements = Array.isArray(catalog?.requirements) ? catalog.requirements : []
  const definitionsById = new Map()
  definitions.forEach((definition, index) => {
    if (!isPlainObject(definition)) return
    if (definitionsById.has(definition.id)) issues.push(makeIssue(`/definitions/${index}/id`, `duplicate definition "${definition.id}"`))
    else definitionsById.set(definition.id, { definition, index })
  })

  // Missing/extra active capability definitions.
  for (const cap of expectedDefinitions) {
    if (!definitionsById.has(cap)) issues.push(makeIssue('/definitions', `missing definition for capability "${cap}"`))
  }
  if (options.rejectUnknownDefinitions === true) {
    const expectedSet = new Set(expectedDefinitions)
    definitions.forEach((definition, index) => {
      if (isPlainObject(definition) && isCapabilityId(definition.id) && !expectedSet.has(definition.id)) {
        issues.push(makeIssue(`/definitions/${index}/id`, `definition "${definition.id}" is outside the frozen active vocabulary`))
      }
    })
  }

  // Release target -> context coverage and platform coverage.
  const mapping = mapTargetsToContexts(targets, contexts, options.supportVersions ?? options.supportMatrix)
  for (const target of mapping.missingTargets) {
    issues.push(makeIssue('/contexts', `missing certification context for target ${target.id} (${target.host}/${target.platform}/${target.dshVersion})`))
  }
  if (targets.length > 0) {
    for (const context of mapping.unmappedContexts) {
      const index = contexts.indexOf(context)
      issues.push(makeIssue(`/contexts/${index}`, `context "${context.id}" does not map to any release target`))
    }
  }
  const targetPlatforms = [...new Set(targets.map(target => target.platform).filter(platform => PLATFORMS.includes(platform)))]
  definitions.forEach((definition, index) => {
    if (!isPlainObject(definition) || !Array.isArray(definition.platforms)) return
    for (const platform of targetPlatforms) {
      if (!definition.platforms.includes(platform)) {
        issues.push(makeIssue(`/definitions/${index}/platforms`, `missing platform coverage for "${definition.id}" on ${platform}`))
      }
    }
  })

  // Every applicable capability needs an explicit rule per context (UNVERIFIED is explicit).
  for (const context of contexts) {
    if (!isPlainObject(context) || !isId(context.id)) continue
    const compiled = compileContext(catalog, context.id)
    for (const issue of compiled.issues) issues.push(makeIssue(issue.pointer, issue.reason))
    for (const definition of definitions) {
      if (!isPlainObject(definition) || !Array.isArray(definition.platforms)) continue
      if (!definition.platforms.includes(context.os)) continue
      if (!compiled.verdicts.has(definition.id)) {
        issues.push(makeIssue('/rules', `missing capability rule for "${definition.id}" in context "${context.id}"`))
      }
    }
  }

  // Operation requirement completeness against the frozen table.
  const requirementsByOperation = new Map()
  requirements.forEach((need, index) => {
    if (!isPlainObject(need) || !isText(need.operation)) return
    if (requirementsByOperation.has(need.operation)) {
      issues.push(makeIssue(`/requirements/${index}/operation`, `duplicate requirement operation "${need.operation}"`))
    } else requirementsByOperation.set(need.operation, { need, index })
  })
  for (const expected of expectedRequirements) {
    const actual = requirementsByOperation.get(expected.operation)
    if (actual === undefined) {
      issues.push(makeIssue('/requirements', `missing operation requirement "${expected.operation}"`))
      continue
    }
    const { need, index } = actual
    missingNeedCapabilities(expected, need, (field, reason) => {
      issues.push(makeIssue('/requirements/' + index + '/' + field, reason))
    })
    for (let extraIndex = 0; extraIndex < (need.extra ?? []).length; extraIndex += 1) {
      const entry = need.extra[extraIndex]
      if (!isPlainObject(entry) || !Array.isArray(entry.require) || entry.require.length === 0) {
        issues.push(makeIssue(`/requirements/${index}/extra/${extraIndex}`, `extra variant for operation "${expected.operation}" has no required capability or deny path`))
      }
    }
  }
  checkEntryList({
    entries: options.entries,
    callGraph: options.callGraph,
    requirementsByOperation: new Map([...requirementsByOperation].map(([operation, value]) => [operation, value.need])),
    definitionsById,
    issues,
  })

  // Unused definitions (mandatory capabilities are implicitly required by every need).
  const used = new Set(MANDATORY_CAPABILITIES)
  for (const rule of rules) if (isPlainObject(rule) && typeof rule.cap === 'string') used.add(rule.cap)
  for (const need of requirements) {
    if (!isPlainObject(need)) continue
    for (const cap of need.all ?? []) used.add(cap)
    for (const entry of need.extra ?? []) for (const cap of entry.require ?? []) used.add(cap)
  }
  definitions.forEach((definition, index) => {
    if (isPlainObject(definition) && isText(definition.id) && !used.has(definition.id)) {
      issues.push(makeIssue(`/definitions/${index}/id`, `unused definition "${definition.id}"`))
    }
  })

  const positive = definitions.length + contexts.length + requirements.length + targets.length
  return gateResult('completeness', issues, positive, 'capability-incomplete')
}

function readBoundedText(file, maxBytes = MAX_REPORT_BYTES) {
  const text = readFileSync(file, 'utf8')
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('evidence report exceeds bounded read limit')
  return text
}

function assertionEntries(list, label, pointer, issues) {
  if (!Array.isArray(list) || list.length === 0) {
    issues.push(makeIssue(pointer, `${label} must be a non-empty array`))
    return new Map()
  }
  const ids = new Map()
  list.forEach((entry, index) => {
    const itemPointer = `${pointer}/${index}`
    // Catalog references are IDs. A report must contain the observations,
    // including an explicit result for each referenced assertion.
    if (!isPlainObject(entry)) {
      issues.push(makeIssue(itemPointer, label + ' entry must be an assertion object'))
      return
    }
    const id = entry.id ?? entry.caseId ?? entry.case
    if (!isId(id)) issues.push(makeIssue(itemPointer, `${label} entry must carry a UUID v4 Id`))
    for (const field of ['id', 'caseId', 'case']) {
      if (Object.hasOwn(entry, field) && entry[field] !== id) {
        issues.push(makeIssue(`${itemPointer}/${field}`, `${label} assertion identifiers disagree`))
      }
    }
    const results = ['result', 'status'].filter(field => Object.hasOwn(entry, field))
    if (results.length === 0) issues.push(makeIssue(`${itemPointer}/result`, `${label} assertion result is missing`))
    for (const field of results) {
      const result = entry[field]
      if (result !== 'pass' && result !== 'passed') {
        issues.push(makeIssue(`${itemPointer}/${field}`, `${label} assertion result is "${String(result)}", not pass`))
      }
    }
    if (label === 'negative') {
      if (!isText(entry.code)) issues.push(makeIssue(`${itemPointer}/code`, 'negative assertion code must be non-empty'))
      if (entry.observedAbsent !== true) {
        issues.push(makeIssue(`${itemPointer}/observedAbsent`, 'negative assertion must observe the absence'))
      }
    }
    if (isId(id)) {
      if (ids.has(id)) issues.push(makeIssue(itemPointer, `duplicate ${label} assertion "${id}"`))
      ids.set(id, entry)
    }
  })
  return ids
}

// Both legacy names can be supplied, but every observation has to agree.
// Compare names with multiplicity after validating each individual result.
function checkMarkers(report, pointer, issues) {
  const fields = ['markers', 'markerChecks'].filter(field => Object.hasOwn(report, field))
  if (fields.length === 0) issues.push(makeIssue(pointer, 'report is missing marker checks'))
  let previous
  for (const field of fields) {
    const markers = report[field]
    const path = `${pointer}/${field}`
    if (!Array.isArray(markers) || markers.length === 0) {
      issues.push(makeIssue(path, 'report is missing marker checks'))
      continue
    }
    const names = []
    markers.forEach((marker, index) => {
      const item = `${path}/${index}`
      if (!isPlainObject(marker)) {
        issues.push(makeIssue(item, 'marker check must be an object with a result'))
        return
      }
      if (isText(marker.name)) names.push(marker.name)
      else issues.push(makeIssue(`${item}/name`, 'marker check needs a name'))
      const results = ['ok', 'passed', 'result'].filter(key => Object.hasOwn(marker, key))
      if (results.length === 0) issues.push(makeIssue(item, 'marker check did not pass'))
      for (const key of results) {
        const ok = marker[key]
        if (ok !== true && ok !== 'pass' && ok !== 'passed') {
          issues.push(makeIssue(`${item}/${key}`, 'marker check did not pass'))
        }
      }
    })
    names.sort()
    if (previous && !isDeepStrictEqual(names, previous)) issues.push(makeIssue(path, 'marker check lists disagree'))
    previous = names
  }
}

function sameStringSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  const a = [...new Set(left)].sort()
  const b = [...new Set(right)].sort()
  return a.length === b.length && a.every((value, index) => value === b[index])
}

const CERTIFICATION_LINK_FIELDS = Object.freeze(['runId', 'recordDigest', 'archiveSha256', 'targetId'])
const TARGET_ID_PATTERN = /^CT-[a-z0-9-]+$/u

// A denial echoed as the positive result cannot demonstrate an allow.
export function distinctCapabilityChecks(record, cap) {
  const pair = pairedCapabilityChecks(record, cap)
  if (!pair) return undefined
  // Even an allow or a descriptive check excluded from the pair can declare
  // a denial code for this capability.
  const denials = new Set(record.checks
    .filter(check => Array.isArray(check?.capabilities) && check.capabilities.includes(cap) && isText(check.denialCode))
    .map(check => check.denialCode))
  if (pair.allow.some(check => denials.has(check.actual))) return undefined
  return pair
}

function indexCertificationRecords(input, issues) {
  const byRunId = new Map()
  const byTargetId = new Map()
  const add = (value, key) => {
    if (!isPlainObject(value)) return
    const record = isPlainObject(value.record) ? value.record : value
    if (!isPlainObject(record)) return
    const runId = isText(record.runId) ? record.runId : (isText(key) && !String(key).startsWith('CT-') ? key : undefined)
    if (runId !== undefined) {
      if (byRunId.has(runId)) issues.push(makeIssue('/certificationRecords', 'duplicate certification run ' + runId))
      byRunId.set(runId, record)
    }
    if (isText(record.targetId)) byTargetId.set(record.targetId, record)
    else if (isText(key) && String(key).startsWith('CT-')) byTargetId.set(key, record)
  }
  if (Array.isArray(input)) for (const item of input) add(item)
  else if (input instanceof Map) for (const [key, value] of input) add(value, key)
  else if (isPlainObject(input)) {
    if (Array.isArray(input.records)) for (const item of input.records) add(item)
    else for (const [key, value] of Object.entries(input)) add(value, key)
  }
  return { provided: true, byRunId, byTargetId }
}

function validateCertificationLink({ link, pointer, report, evidenceRecord, contextsById, certificationRecords, requireCertificationLinks, options, localIssues }) {
  const linkPointer = `${pointer}/certification`
  if (!isPlainObject(link)) {
    localIssues.push(makeIssue(linkPointer, 'certification link must be an object'))
    return
  }
  for (const key of Object.keys(link)) {
    if (!CERTIFICATION_LINK_FIELDS.includes(key)) localIssues.push(makeIssue(`${linkPointer}/${escapePointer(key)}`, 'unknown certification link field'))
  }
  const before = localIssues.length
  for (const field of CERTIFICATION_LINK_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(link, field)) localIssues.push(makeIssue(`${linkPointer}/${field}`, 'missing certification link field'))
  }
  if (!isId(link.runId)) localIssues.push(makeIssue(`${linkPointer}/runId`, 'certification link runId must be a UUID v4 Id'))
  if (!isHash(link.recordDigest)) localIssues.push(makeIssue(`${linkPointer}/recordDigest`, 'certification link recordDigest must be lowercase 64-hex SHA-256'))
  if (!isHash(link.archiveSha256)) localIssues.push(makeIssue(`${linkPointer}/archiveSha256`, 'certification link archiveSha256 must be lowercase 64-hex SHA-256'))
  if (typeof link.targetId !== 'string' || !TARGET_ID_PATTERN.test(link.targetId)) localIssues.push(makeIssue(`${linkPointer}/targetId`, 'certification link targetId must name a certification target'))
  if (localIssues.length !== before) return
  if (certificationRecords === undefined) {
    if (requireCertificationLinks) localIssues.push(makeIssue(linkPointer, 'certification records were not provided; cannot verify sealed certification link'))
    return
  }
  let sealed = certificationRecords.byRunId.get(link.runId)
  if (sealed === undefined) {
    const byTarget = certificationRecords.byTargetId.get(link.targetId)
    if (byTarget !== undefined && byTarget.runId === link.runId) sealed = byTarget
  }
  if (sealed === undefined) {
    localIssues.push(makeIssue(linkPointer, `certification link references unknown sealed record "${link.runId}"`))
    return
  }
  if (sealed.runId !== link.runId) localIssues.push(makeIssue(`${linkPointer}/runId`, 'certification link runId does not match sealed record'))
  if (sealed.digest !== link.recordDigest) localIssues.push(makeIssue(`${linkPointer}/recordDigest`, 'certification link recordDigest does not match sealed record digest'))
  if (!isPlainObject(sealed.archive) || sealed.archive.sha256 !== link.archiveSha256) localIssues.push(makeIssue(`${linkPointer}/archiveSha256`, 'certification link archiveSha256 does not match sealed archive digest'))
  if (sealed.targetId !== link.targetId) localIssues.push(makeIssue(`${linkPointer}/targetId`, 'certification link targetId does not match sealed record target'))
  if (sealed.status !== 'PASS') localIssues.push(makeIssue(linkPointer, `sealed certification record status "${String(sealed.status)}" cannot back passing capability evidence`))
  const managed = managedCapabilities(options.managedProof, sealed)
  for (const cap of Array.isArray(evidenceRecord.caps) ? evidenceRecord.caps : []) {
    if (!distinctCapabilityChecks(sealed, cap)) {
      localIssues.push(makeIssue(linkPointer, 'sealed checks lack paired observations for ' + cap))
    }
    if (evidenceRecord.scope === 'native' && (!managed.includes(cap) ||
      report.managedIndexSha256 !== options.managedProof?.indexSha256)) {
      localIssues.push(makeIssue(linkPointer, 'no independent managed proof for ' + cap))
    }
  }
  const env = isPlainObject(sealed.environment) ? sealed.environment : undefined
  const artifact = isPlainObject(sealed.artifact) ? sealed.artifact : undefined
  if (env === undefined) localIssues.push(makeIssue(linkPointer, 'sealed certification record is missing environment identity'))
  if (artifact === undefined) localIssues.push(makeIssue(linkPointer, 'sealed certification record is missing artifact identity'))
  if (env !== undefined) {
    if (report.host !== undefined && report.host !== env.host) localIssues.push(makeIssue(pointer, `cross-record link: report host "${String(report.host)}" does not match sealed environment host "${String(env.host)}"`))
    if (report.os !== undefined && report.os !== env.platform) localIssues.push(makeIssue(pointer, `cross-record link: report os "${String(report.os)}" does not match sealed environment platform "${String(env.platform)}"`))
    if (report.mode !== undefined && report.mode !== env.mode) localIssues.push(makeIssue(pointer, `cross-record link: report mode "${String(report.mode)}" does not match sealed environment mode "${String(env.mode)}"`))
    if (isText(sealed.testedCommit) && report.testedCommit !== undefined && report.testedCommit !== sealed.testedCommit) {
      localIssues.push(makeIssue(pointer, `cross-record link: report testedCommit "${String(report.testedCommit)}" does not match sealed record testedCommit "${sealed.testedCommit}"`))
    }
  }
  for (const [field, key] of [['environment', 'environment'], ['sealedArtifact', 'artifact'], ['archive', 'archive'],
    ['checks', 'checks'], ['sourceMapping', 'sourceMapping']]) {
    if (Object.hasOwn(report, field) && !isDeepStrictEqual(report[field], sealed[key])) {
      localIssues.push(makeIssue(pointer, 'cross-record link: report ' + field + ' does not match sealed certification'))
    }
  }
  const adapter = sealed.build?.inputDigest
  const runtime = sealed.build?.flagsDigest
  if (!isHash(adapter) || !isHash(runtime)) localIssues.push(makeIssue(linkPointer, 'missing sealed build identity'))
  if (artifact !== undefined && isPlainObject(report.artifact)) {
    const reportArtifact = report.artifact
    if (artifact.name !== undefined && reportArtifact.packageName !== undefined && reportArtifact.packageName !== artifact.name) localIssues.push(makeIssue(pointer, `cross-record link: report packageName "${String(reportArtifact.packageName)}" does not match sealed artifact "${String(artifact.name)}"`))
    if (artifact.version !== undefined && reportArtifact.version !== undefined && reportArtifact.version !== artifact.version) localIssues.push(makeIssue(pointer, `cross-record link: report artifact version "${String(reportArtifact.version)}" does not match sealed artifact version "${String(artifact.version)}"`))
    for (const [reportField, artifactField] of [['tarball', 'tarballSha256'], ['core', 'coreDigest'], ['provider', 'packageDigest']]) {
      if (isHash(artifact[artifactField]) && isHash(reportArtifact[reportField]) && reportArtifact[reportField] !== artifact[artifactField]) {
        localIssues.push(makeIssue(pointer, `cross-record link: report artifact ${reportField} does not match sealed artifact ${artifactField}`))
      }
    }
    if (reportArtifact.adapter !== adapter) {
      localIssues.push(makeIssue(pointer, 'cross-record link: report artifact adapter is not derived from the sealed record'))
    }
    if (reportArtifact.runtime !== runtime) {
      localIssues.push(makeIssue(pointer, 'cross-record link: report artifact runtime is not derived from the sealed record'))
    }
  }
  for (const contextId of Array.isArray(evidenceRecord.contexts) ? evidenceRecord.contexts : []) {
    const context = contextsById.get(contextId)
    if (context === undefined) continue
    if (isText(sealed.sourceMapping) && context.source !== sealed.sourceMapping) {
      localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} source "${String(context.source)}" does not match sealed sourceMapping "${sealed.sourceMapping}"`))
    }
    if (env !== undefined) {
      if (context.host !== undefined && context.host !== env.host) localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} host does not match sealed environment`))
      if (context.os !== undefined && context.os !== env.platform) localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} os does not match sealed environment`))
      if (context.mode !== undefined && context.mode !== env.mode) localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} mode does not match sealed environment`))
      if (!matchesSealedVersions(context, sealed)) {
        localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} version does not match sealed environment version`))
      }
      for (const [contextField, envField] of [['node', 'node'], ['abi', 'abi'], ['arch', 'arch'], ['osBuild', 'osBuild']]) {
        if (!isText(env[envField]) || context[contextField] !== env[envField]) {
          localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} ${contextField} does not match sealed environment`))
        }
      }
    }
    if (artifact !== undefined) {
      if (isText(artifact.name) && isText(context.packageName) && context.packageName !== artifact.name) localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} packageName does not match sealed artifact`))
      if (isText(artifact.version) && isText(context.version) && context.version !== artifact.version) localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} version does not match sealed artifact version`))
      for (const [contextField, artifactField] of [['tarball', 'tarballSha256'], ['core', 'coreDigest'], ['provider', 'packageDigest']]) {
        if (isHash(artifact[artifactField]) && isHash(context[contextField]) && context[contextField] !== artifact[artifactField]) {
          localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} ${contextField} does not match sealed artifact`))
        }
      }
      if (context.adapter !== adapter) localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} adapter is not derived from the sealed record`))
      if (context.runtime !== runtime) localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} runtime is not derived from the sealed record`))
    }
    if (Array.isArray(options.targets)) {
      const target = options.targets.find(item => isPlainObject(item) && item.id === link.targetId)
      if (target === undefined) localIssues.push(makeIssue(linkPointer, `certification target "${link.targetId}" is not a release target`))
      else if (!targetMatchesContext(target, context, options.supportVersions ?? options.supportMatrix)) {
        localIssues.push(makeIssue(pointer, `cross-record link: context ${contextId} does not map to certified target "${link.targetId}"`))
      }
    }
  }
}

export function gateEvidence(catalog, options = {}) {
  const issues = []
  const evidence = Array.isArray(catalog?.evidence) ? catalog.evidence : []
  const rules = Array.isArray(catalog?.rules) ? catalog.rules : []
  const contexts = Array.isArray(catalog?.contexts) ? catalog.contexts : []
  const contextsById = new Map(contexts.filter(context => isPlainObject(context) && isId(context.id)).map(context => [context.id, context]))
  const definitions = new Set((Array.isArray(catalog?.definitions) ? catalog.definitions : []).map(definition => definition?.id))
  const testedCommit = options.testedCommit
  const expectedSpecContext = options.specContext
  const artifactManifest = isPlainObject(options.artifactManifest) ? options.artifactManifest : undefined
  const now = options.now
  const requireCertificationLinks = options.requireCertificationLinks === true
  const certificationRecords = options.certificationRecords === undefined ? undefined : indexCertificationRecords(options.certificationRecords, issues)

  // Build report/digest lookup from explicit expected reports, files, or resolver callback.
  const reportsById = new Map()
  const reportsByHash = new Map()
  const expectedDigests = new Map()
  const registerReport = (content, { id, digest, expectedDigest, pointer } = {}) => {
    if (!isPlainObject(content)) {
      issues.push(makeIssue(pointer ?? '/expectedReports', 'expected report must be a JSON object'))
      return
    }
    const computed = digestReport(content)
    if (id !== undefined) reportsById.set(id, content)
    if (digest !== undefined && digest !== computed) {
      issues.push(makeIssue(pointer ?? '/expectedReports', `expected report digest mismatch: declared ${digest}, computed ${computed}`))
    }
    const actual = digest ?? computed
    reportsByHash.set(actual, content)
    reportsByHash.set(computed, content)
    if (expectedDigest !== undefined) expectedDigests.set(expectedDigest, content)
    if (id !== undefined && expectedDigest !== undefined) expectedDigests.set(`${id}:${expectedDigest}`, content)
  }
  const addReportSource = (source, pointer) => {
    if (source === undefined) return
    if (Array.isArray(source)) {
      source.forEach((item, index) => {
        const itemPointer = `${pointer}/${index}`
        if (isPlainObject(item) && isPlainObject(item.report)) {
          const digest = item.digest ?? item.reportHash
          const expectedId = item.id ?? item.evidenceId
          registerReport(item.report, { id: expectedId, digest, expectedDigest: digest, pointer: itemPointer })
        } else if (isPlainObject(item)) {
          const digest = item.digest ?? item.reportHash
          const expectedId = item.id ?? item.evidenceId
          registerReport(item, { id: expectedId, digest, expectedDigest: digest, pointer: itemPointer })
        } else issues.push(makeIssue(itemPointer, 'expected report must be an object'))
      })
      return
    }
    if (isPlainObject(source)) {
      for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'string' && isHash(value)) {
          expectedDigests.set(key, value)
          continue
        }
        if (typeof value === 'string') {
          reportsById.set(key, value)
          continue
        }
        if (isPlainObject(value) && isPlainObject(value.report)) {
          registerReport(value.report, { id: key, digest: value.digest ?? value.reportHash, expectedDigest: value.digest ?? value.reportHash, pointer: `${pointer}/${escapePointer(key)}` })
        } else if (isPlainObject(value)) {
          registerReport(value, { id: key, digest: value.digest ?? value.reportHash, expectedDigest: value.digest ?? value.reportHash, pointer: `${pointer}/${escapePointer(key)}` })
        }
      }
      return
    }
    issues.push(makeIssue(pointer, 'expectedReports must be an array or object'))
  }
  addReportSource(options.expectedReports, '/expectedReports')
  if (isPlainObject(options.expectedDigests)) {
    for (const [key, digest] of Object.entries(options.expectedDigests)) {
      if (!isHash(digest)) issues.push(makeIssue(`/expectedDigests/${escapePointer(key)}`, 'expected digest must be lowercase 64-hex SHA-256'))
      else expectedDigests.set(key, digest)
    }
  }

  // Evidence files: bounded read, recompute raw and canonical digests.
  const addFile = (file, key) => {
    try {
      const raw = readBoundedText(file)
      const parsed = JSON.parse(raw)
      const envelope = isPlainObject(parsed) && isPlainObject(parsed.report)
      const content = envelope ? parsed.report : parsed
      const digest = digestReport(content)
      const declared = envelope ? (parsed.digest ?? parsed.reportHash) : undefined
      if (declared !== undefined && declared !== digest) {
        issues.push(makeIssue(`/evidenceFiles/${escapePointer(key ?? file)}`, `declared report digest mismatch: declared ${declared}, computed ${digest}`))
      }
      if (key !== undefined) reportsById.set(key, content)
      reportsByHash.set(digest, content)
      reportsByHash.set(sha256(raw), content)
      expectedDigests.set(key ?? digest, declared ?? digest)
      if (envelope && typeof parsed.id === 'string') reportsById.set(parsed.id, content)
    } catch (error) {
      issues.push(makeIssue(`/evidenceFiles/${escapePointer(key ?? file)}`, `cannot read evidence report: ${error.message}`))
    }
  }
  if (options.evidenceFiles !== undefined) {
    if (typeof options.evidenceFiles === 'string') addFile(options.evidenceFiles, options.evidenceFiles)
    else if (Array.isArray(options.evidenceFiles)) options.evidenceFiles.forEach((file, index) => {
      if (typeof file !== 'string') issues.push(makeIssue(`/evidenceFiles/${index}`, 'evidence file path must be a string'))
      else addFile(file, file)
    })
    else if (isPlainObject(options.evidenceFiles)) for (const [key, file] of Object.entries(options.evidenceFiles)) {
      if (typeof file !== 'string') issues.push(makeIssue(`/evidenceFiles/${escapePointer(key)}`, 'evidence file path must be a string'))
      else addFile(file, key)
    } else issues.push(makeIssue('/evidenceFiles', 'evidenceFiles must be a string, array, or object'))
  }

  const resolveEvidence = (record) => {
    let content
    let expectedDigest
    let source = 'missing'
    const direct = reportsById.get(record.id)
    if (direct !== undefined) { content = direct; source = 'expectedReports' }
    if (content === undefined && reportsByHash.has(record.report)) {
      content = reportsByHash.get(record.report)
      source = 'report-hash'
    }
    if (content === undefined) {
      const expected = expectedDigests.get(record.id) ?? expectedDigests.get(record.report)
      if (typeof expected === 'string') expectedDigest = expected
    }
    if (typeof options.digestResolver === 'function') {
      const resolved = options.digestResolver(record, catalog)
      if (typeof resolved === 'string') {
        if (!isHash(resolved)) issues.push(makeIssue(`/evidence/${evidence.indexOf(record)}`, 'digest resolver returned an invalid digest'))
        else expectedDigest = resolved
        source = 'digestResolver'
      } else if (isPlainObject(resolved) && isPlainObject(resolved.report)) {
        content = resolved.report
        expectedDigest = resolved.digest
        source = 'digestResolver'
      }
    }
    return { content, expectedDigest, source }
  }

  if (evidence.length === 0) {
    issues.push(makeIssue('/evidence', 'no evidence records; capability claims cannot be certified'))
  }
  const seenPairs = new Map()
  const seenIds = new Map()
  const verifiedEvidence = new Set()
  const badEvidence = new Set()

  evidence.forEach((record, index) => {
    const pointer = `/evidence/${index}`
    const localIssues = []
    if (!isPlainObject(record)) {
      localIssues.push(makeIssue(pointer, 'evidence record must be an object'))
      issues.push(...localIssues)
      return
    }
    if (!isText(record.id) || !isId(record.id)) localIssues.push(makeIssue(`${pointer}/id`, 'evidence id must be a UUID v4 Id'))
    else {
      if (seenIds.has(record.id)) localIssues.push(makeIssue(`${pointer}/id`, `duplicate evidence id "${record.id}"`))
      seenIds.set(record.id, index)
    }
    if (!isHash(record.report)) localIssues.push(makeIssue(`${pointer}/report`, 'report must be lowercase 64-hex SHA-256'))
    const pairKey = `${record.report}|${record.revision}`
    if (seenPairs.has(pairKey)) localIssues.push(makeIssue(pointer, `duplicate evidence report/revision also used by evidence ${seenPairs.get(pairKey)}`))
    else seenPairs.set(pairKey, record.id)
    if (!Array.isArray(record.contexts) || record.contexts.length === 0) localIssues.push(makeIssue(`${pointer}/contexts`, 'evidence must list at least one context'))
    if (!Array.isArray(record.caps) || record.caps.length === 0) localIssues.push(makeIssue(`${pointer}/caps`, 'evidence must list at least one capability'))
    if (!Array.isArray(record.cases) || record.cases.length === 0) localIssues.push(makeIssue(`${pointer}/cases`, 'evidence cases must be non-empty'))
    if (!Array.isArray(record.negative) || record.negative.length === 0) localIssues.push(makeIssue(`${pointer}/negative`, 'evidence negative cases must be non-empty'))
    if (record.result !== 'pass') localIssues.push(makeIssue(`${pointer}/result`, `evidence result "${String(record.result)}" cannot certify; only pass is accepted`))
    for (const cap of Array.isArray(record.caps) ? record.caps : []) {
      if (RETIRED_SET.has(cap)) localIssues.push(makeIssue(`${pointer}/caps`, `retired capability "${cap}" cannot be certified`))
      if (!definitions.has(cap)) localIssues.push(makeIssue(`${pointer}/caps`, `capability "${cap}" has no definition`))
    }
    for (const contextId of Array.isArray(record.contexts) ? record.contexts : []) {
      if (!contextsById.has(contextId)) localIssues.push(makeIssue(`${pointer}/contexts`, `evidence references unknown context "${contextId}"`))
    }

    const { content, expectedDigest, source } = resolveEvidence(record)
    if (content === undefined) {
      if (expectedDigest !== undefined) {
        localIssues.push(makeIssue(pointer, `report content is unavailable for digest/identity verification (expected digest ${expectedDigest})`))
      } else {
        localIssues.push(makeIssue(pointer, 'report digest cannot be recomputed: no expected report, evidence file, or digest resolver provided'))
      }
    } else {
      const computed = digestReport(content)
      if (computed !== record.report) {
        localIssues.push(makeIssue(`${pointer}/report`, `report digest mismatch: record has ${record.report}, computed ${computed}`))
      } else if (source !== 'missing') {
        verifiedEvidence.add(record.id)
      }
      if (expectedDigest !== undefined && expectedDigest !== record.report) {
        localIssues.push(makeIssue(`${pointer}/report`, `provided expected digest ${expectedDigest} does not match record digest ${record.report}`))
      }
      const report = content
      if (report.stale === true || report.freshness === 'stale' || report.freshness === 'expired') {
        localIssues.push(makeIssue(pointer, 'stale evidence report cannot certify'))
      }
      if (typeof now === 'number' && typeof report.expiresAt === 'number' && report.expiresAt < now) {
        localIssues.push(makeIssue(pointer, 'expired evidence report cannot certify'))
      }
      if (report.mockPlatform === true || report.platform === 'mock' || (isPlainObject(report.platform) && report.platform.mock === true)) {
        localIssues.push(makeIssue(pointer, 'mock platform evidence cannot certify a real host'))
      }
      if (report.id !== undefined && report.id !== record.id) {
        localIssues.push(makeIssue(pointer, `report id "${report.id}" does not match evidence id "${record.id}"`))
      }
      if (!isText(report.testedCommit)) {
        localIssues.push(makeIssue(pointer, 'report is missing testedCommit'))
      } else {
        if (report.testedCommit !== record.revision) {
          localIssues.push(makeIssue(pointer, `stale evidence: testedCommit "${report.testedCommit}" does not match revision "${record.revision}"`))
        }
        if (testedCommit !== undefined && report.testedCommit !== testedCommit) {
          localIssues.push(makeIssue(pointer, `stale evidence: testedCommit "${report.testedCommit}" does not match expected ${testedCommit}`))
        }
      }
      if (!isText(report.specContext)) {
        localIssues.push(makeIssue(pointer, 'report is missing specContext'))
      } else if (expectedSpecContext !== undefined && report.specContext !== expectedSpecContext) {
        localIssues.push(makeIssue(pointer, `stale evidence: specContext "${report.specContext}" does not match expected ${expectedSpecContext}`))
      }
      if (report.result !== 'pass') {
        localIssues.push(makeIssue(pointer + '/result', `report result "${String(report.result)}" is not pass`))
      }
      if (!sameStringSet(report.contexts, record.contexts)) {
        localIssues.push(makeIssue(pointer, 'report contexts do not exactly match evidence contexts (cross-context evidence rejected)'))
      }
      if (!sameStringSet(report.caps, record.caps)) {
        localIssues.push(makeIssue(pointer, 'report capabilities do not exactly match evidence capabilities'))
      }
      const reportCases = assertionEntries(report.cases, 'case', `${pointer}/cases`, localIssues)
      if (reportCases.size > 0 && !sameStringSet([...reportCases.keys()], record.cases)) {
        localIssues.push(makeIssue(pointer, 'report cases do not match evidence cases'))
      }
      const reportNegative = assertionEntries(report.negative, 'negative', `${pointer}/negative`, localIssues)
      if (reportNegative.size > 0 && !sameStringSet([...reportNegative.keys()], record.negative)) {
        localIssues.push(makeIssue(pointer, 'report negative assertions do not match evidence negative cases'))
      }
      checkMarkers(report, pointer, localIssues)
      if (!isPlainObject(report.artifact)) {
        localIssues.push(makeIssue(pointer, 'report is missing artifact identity'))
      } else {
        for (const field of ['tarball', 'core', 'adapter', 'provider', 'runtime']) {
          if (!isHash(report.artifact[field])) localIssues.push(makeIssue(`${pointer}/artifact/${field}`, `${field} must be lowercase 64-hex SHA-256`))
        }
        for (const contextId of record.contexts) {
          const context = contextsById.get(contextId)
          if (context === undefined) continue
          for (const field of ['tarball', 'core', 'adapter', 'provider', 'runtime']) {
            if (isHash(report.artifact[field]) && isHash(context[field]) && report.artifact[field] !== context[field]) {
              localIssues.push(makeIssue(pointer, `cross-artifact evidence: report ${field} does not match context ${contextId} (${field})`))
            }
          }
          for (const [reportKey, contextField] of [['packageName', 'packageName'], ['version', 'version'], ['node', 'node'], ['abi', 'abi'], ['arch', 'arch']]) {
            if (report.artifact[reportKey] !== undefined && report.artifact[reportKey] !== context[contextField]) {
              localIssues.push(makeIssue(pointer, `cross-artifact evidence: report ${reportKey} does not match context ${contextId} (${contextField})`))
            }
          }
        }
      }
      if (artifactManifest !== undefined) {
        for (const field of ['tarball', 'core', 'adapter', 'provider', 'runtime']) {
          if (isHash(artifactManifest[field]) && isPlainObject(report.artifact) && isHash(report.artifact[field]) && artifactManifest[field] !== report.artifact[field]) {
            localIssues.push(makeIssue(pointer, `stale evidence: artifact manifest ${field} differs from report`))
          }
        }
      }
      for (const field of ['host', 'os', 'mode']) {
        if (!isText(report[field])) {
          localIssues.push(makeIssue(pointer + '/' + field, 'report is missing ' + field))
          continue
        }
        for (const contextId of record.contexts) {
          const context = contextsById.get(contextId)
          if (context !== undefined && report[field] !== context[field]) {
            localIssues.push(makeIssue(pointer + '/' + field, `report ${field} "${report[field]}" does not match context ${contextId} ${field} "${context[field]}"`))
          }
        }
      }
      // Legacy reports need no duplicate environment object. If provided,
      // its fields cannot contradict the context, even without a sealed link.
      if (report.environment !== undefined) {
        const environment = report.environment
        if (!isPlainObject(environment)) localIssues.push(makeIssue(pointer + '/environment', 'report environment must be an object'))
        else for (const contextId of record.contexts) {
          const context = contextsById.get(contextId)
          if (context === undefined) continue
          // In a TUI record dshVersion identifies the TUI Host. Its DSH
          // backend is bound separately by matchesSealedVersions.
          const fields = {
            host: 'host', platform: 'os', mode: 'mode', osBuild: 'osBuild', arch: 'arch',
            node: 'node', abi: 'abi', dshVersion: context.host === 'tui' ? 'hostVersion' : 'dsh',
          }
          for (const [field, axis] of Object.entries(fields)) {
            if (Object.hasOwn(environment, field) && environment[field] !== context[axis]) {
              localIssues.push(makeIssue(pointer + '/environment/' + field, `report environment ${field} differs from context ${contextId} ${axis}`))
            }
          }
        }
      }
      if (report.certification === undefined) {
        if (requireCertificationLinks) localIssues.push(makeIssue(pointer, 'report is missing certification link to a verified sealed record'))
      } else {
        validateCertificationLink({
          link: report.certification,
          pointer,
          report,
          evidenceRecord: record,
          contextsById,
          certificationRecords,
          requireCertificationLinks,
          options,
          localIssues,
        })
      }
    }
    if (localIssues.length > 0 && isId(record.id)) {
      localIssues[0].reason = `evidence "${record.id}": ${localIssues[0].reason}`
    }
    issues.push(...localIssues)
    if (localIssues.length > 0 || !verifiedEvidence.has(record.id)) badEvidence.add(record.id)
  })

  // Rules claiming support must reference valid passing evidence for the exact context and cap.
  rules.forEach((rule, index) => {
    if (!isPlainObject(rule) || !isPlainObject(rule.verdict)) return
    if (rule.verdict.status !== 'SUPPORTED' && rule.verdict.status !== 'CONDITIONAL') return
    const ids = Array.isArray(rule.verdict.evidence) ? rule.verdict.evidence : []
    if (ids.length === 0) issues.push(makeIssue(`/rules/${index}/verdict/evidence`, 'supporting verdict requires evidence'))
    for (let evIndex = 0; evIndex < ids.length; evIndex += 1) {
      const id = ids[evIndex]
      const evidenceIndex = evidence.findIndex(record => isPlainObject(record) && record.id === id)
      const pointer = `/rules/${index}/verdict/evidence/${evIndex}`
      if (evidenceIndex < 0) {
        issues.push(makeIssue(pointer, `rule references missing evidence "${id}"`))
        continue
      }
      const record = evidence[evidenceIndex]
      const definitions = Array.isArray(catalog.definitions) ? catalog.definitions : []
      const definition = definitions.find(item => item?.id === rule.cap) ?? { id: rule.cap }
      if (requiresNativeProof(definition) && record.scope !== 'native') {
        issues.push(makeIssue(pointer, 'portable observations cannot support native proof for ' + rule.cap))
      }
      if (badEvidence.has(id)) issues.push(makeIssue(pointer, `rule relies on evidence "${id}" that failed verification`))
      if (record.result !== 'pass') issues.push(makeIssue(pointer, `rule relies on non-passing evidence "${id}" (${String(record.result)})`))
      for (const contextId of Array.isArray(rule.contexts) ? rule.contexts : []) {
        if (!Array.isArray(record.contexts) || !record.contexts.includes(contextId)) {
          issues.push(makeIssue(pointer, `evidence "${id}" does not cover context "${contextId}"`))
        }
        const context = contextsById.get(contextId)
        if (context !== undefined && context.source !== 'verified') {
          issues.push(makeIssue(pointer, `rule claims ${rule.verdict.status} in unverified-source context "${contextId}"`))
        }
      }
      if (!Array.isArray(record.caps) || !record.caps.includes(rule.cap)) {
        issues.push(makeIssue(pointer, `evidence "${id}" does not cover capability "${rule.cap}"`))
      }
    }
  })

  const positive = evidence.length + rules.filter(rule => isPlainObject(rule?.verdict) && rule.verdict.status === 'SUPPORTED').length
  return gateResult('evidence', issues, positive, 'capability-evidence-invalid')
}

// ---------------------------------------------------------------------------
// Gate 4: Condition exhaustiveness and fail-closed fact handling.
// ---------------------------------------------------------------------------

function validateConditionTree(condition, pointer, issues) {
  const before = issues.length
  validateConditionShape(condition, pointer, issues)
  return issues.length === before
}

function firstSatisfyingAssignment(condition) {
  const facts = {}
  for (let mask = 0; mask < (1 << FACTS.length); mask += 1) {
    for (let bit = 0; bit < FACTS.length; bit += 1) facts[FACTS[bit]] = (mask & (1 << bit)) !== 0
    if (evaluateCondition(condition, facts) === true) return { ...facts }
  }
  return undefined
}

function verifyConditionSemantics(condition, pointer, issues) {
  if (!validateConditionTree(condition, pointer, issues)) return
  const enumerated = enumerateCondition(condition)
  if (enumerated.trueCount === 0) {
    issues.push(makeIssue(pointer, 'unsatisfiable condition: no fact assignment enables it'))
    return
  }
  if (enumerated.trueCount === enumerated.total) {
    issues.push(makeIssue(pointer, 'tautological condition: no deny code, otherwise, or unavailable branch is reachable'))
    return
  }
  const satisfying = firstSatisfyingAssignment(condition)
  if (satisfying !== undefined) {
    for (const fact of usedFacts(condition)) {
      const without = { ...satisfying }
      delete without[fact]
      if (evaluateCondition(condition, without) === true) {
        issues.push(makeIssue(pointer, `missing fact "${fact}" still enables the condition`))
      }
      if (evaluateCondition(condition, satisfying, { expiredFacts: [fact] }) === true) {
        issues.push(makeIssue(pointer, `expired fact "${fact}" still enables the condition`))
      }
    }
  }
  // A condition must not silently evaluate true on an empty fact map.
  if (evaluateCondition(condition, {}) === true) {
    issues.push(makeIssue(pointer, 'condition evaluates true without trusted probe facts'))
  }
}

export function gateCondition(catalog, options = {}) {
  const issues = []
  let positive = 0
  const rules = Array.isArray(catalog?.rules) ? catalog.rules : []
  const requirements = Array.isArray(catalog?.requirements) ? catalog.requirements : []

  if (options.facts !== undefined) {
    if (!isPlainObject(options.facts)) issues.push(makeIssue('/facts', 'facts must be an object'))
    else for (const [fact, value] of Object.entries(options.facts)) {
      if (!FACTS.includes(fact)) issues.push(makeIssue(`/facts/${escapePointer(fact)}`, `unknown capability fact "${fact}"`))
      else if (typeof value !== 'boolean') issues.push(makeIssue(`/facts/${escapePointer(fact)}`, `fact "${fact}" must be boolean`))
    }
  }
  const expiredFacts = []
  for (const listName of ['expiredFacts', 'staleFacts']) {
    const list = options[listName]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      issues.push(makeIssue('/' + listName, listName + ' must be an array'))
      continue
    }
    for (const fact of list) {
      if (!FACTS.includes(fact)) issues.push(makeIssue('/' + listName, 'unknown capability fact ' + JSON.stringify(fact)))
      else expiredFacts.push(fact)
    }
  }
  if (options.factsStale !== undefined && typeof options.factsStale !== 'boolean') {
    issues.push(makeIssue('/factsStale', 'factsStale must be boolean'))
  }

  rules.forEach((rule, index) => {
    if (!isPlainObject(rule) || !isPlainObject(rule.verdict)) return
    const verdict = rule.verdict
    if (verdict.status !== 'CONDITIONAL') {
      if (verdict.status === 'SUPPORTED' && verdict.when !== undefined) {
        issues.push(makeIssue(`/rules/${index}/verdict`, 'SUPPORTED verdict cannot carry a condition'))
      }
      if (verdict.status !== 'CONDITIONAL') positive += 1
      return
    }
    const pointer = `/rules/${index}/verdict/when`
    const before = issues.length
    verifyConditionSemantics(verdict.when, pointer, issues)
    if (!isText(verdict.otherwise)) issues.push(makeIssue(`/rules/${index}/verdict/otherwise`, 'CONDITIONAL verdict lacks a deny/otherwise path'))
    if (issues.length === before) positive += 1
  })

  requirements.forEach((need, needIndex) => {
    if (!isPlainObject(need)) return
    if (!Array.isArray(need.extra)) return
    need.extra.forEach((entry, extraIndex) => {
      const pointer = `/requirements/${needIndex}/extra/${extraIndex}`
      if (!isPlainObject(entry)) return
      const before = issues.length
      verifyConditionSemantics(entry.when, `${pointer}/when`, issues)
      if (!Array.isArray(entry.require) || entry.require.length === 0) {
        issues.push(makeIssue(`${pointer}/require`, 'extra variant has no required capability; no denial path'))
      }
      if (issues.length === before) positive += 1
    })
    // Mandatory capabilities are implicitly required by every operation need,
    // so even an empty shared `all` column retains an explicit deny path.
    const effectiveCaps = new Set([...MANDATORY_CAPABILITIES, ...(need.all ?? [])])
    for (const entry of need.extra) for (const cap of entry.require ?? []) effectiveCaps.add(cap)
    if (effectiveCaps.size === 0) {
      issues.push(makeIssue(`/requirements/${needIndex}`, `operation "${String(need.operation)}" has no deny path`))
    }
  })

  // Runtime availability checks for supplied fact snapshots and expired facts.
  const facts = isPlainObject(options.facts) ? options.facts : undefined
  if (facts !== undefined || options.factsStale === true || expiredFacts.length > 0) {
    const contexts = Array.isArray(catalog?.contexts) ? catalog.contexts : []
    for (const context of contexts) {
      if (!isPlainObject(context) || !isId(context.id)) continue
      const compiled = compileContext(catalog, context.id)
      for (const [cap, entry] of compiled.verdicts) {
        const verdict = entry.verdict
        if (verdict.status === 'CONDITIONAL') {
          const used = [...usedFacts(verdict.when)]
          for (const fact of used) {
            const pointer = `/facts/${escapePointer(fact)}`
            if (options.factsStale === true || expiredFacts.includes(fact)) {
              issues.push(makeIssue(pointer, `expired fact "${fact}" for CONDITIONAL capability "${cap}" in context ${context.id}`))
            } else if (facts !== undefined && !Object.hasOwn(facts, fact)) {
              issues.push(makeIssue(pointer, `missing fact "${fact}" for CONDITIONAL capability "${cap}" in context ${context.id}`))
            }
          }
          if (!options.factsStale && evaluateCondition(verdict.when, facts, { expiredFacts }) === true) positive += 1
        }
        if (verdict.status === 'UNVERIFIED' || verdict.status === 'UNSUPPORTED') {
          // These states never enter the runtime set.
          if (verdict.status === 'UNSUPPORTED' && !isText(verdict.basis)) issues.push(makeIssue('/rules', 'UNSUPPORTED verdict lacks a basis'))
        }
      }
    }
  }

  return gateResult('condition', issues, positive, 'capability-condition-invalid')
}

// ---------------------------------------------------------------------------
// Gate 5: Consistency of compiled rules, docs/UI/runtime matrices, and kinds.
// ---------------------------------------------------------------------------

function normalizeStatus(value) {
  if (typeof value === 'string') return value.toUpperCase()
  if (isPlainObject(value)) {
    if (typeof value.status === 'string') return value.status.toUpperCase()
    if (isPlainObject(value.verdict) && typeof value.verdict.status === 'string') return value.verdict.status.toUpperCase()
  }
  return undefined
}

function normalizeCapabilityMatrix(input, label, issues) {
  const entries = []
  if (input === undefined || input === null) {
    issues.push(makeIssue(`/${label}`, `${label === 'docs' ? 'documentation' : 'UI'} capability matrix is missing`))
    return entries
  }
  const source = isPlainObject(input) && (input.matrix !== undefined || input.statuses !== undefined || input.capabilities !== undefined)
    ? input.matrix ?? input.statuses ?? input.capabilities
    : input
  if (Array.isArray(source)) {
    source.forEach((entry, index) => {
      const pointer = `/${label}/${index}`
      if (typeof entry === 'string') {
        issues.push(makeIssue(pointer, `${label} entry must be an object or [capability, status] pair`))
        return
      }
      if (Array.isArray(entry) && entry.length === 2) {
        entries.push({ capability: entry[0], status: entry[1], context: undefined, pointer })
        return
      }
      if (!isPlainObject(entry)) {
        issues.push(makeIssue(pointer, `${label} entry must be an object`))
        return
      }
      const capability = entry.capability ?? entry.cap ?? entry.id
      const status = normalizeStatus(entry.status ?? entry.verdict ?? entry.value)
      if (!isText(capability)) issues.push(makeIssue(pointer, `${label} entry lacks a capability id`))
      if (status === undefined) issues.push(makeIssue(pointer, `${label} entry lacks a status`))
      entries.push({ capability, status, context: entry.context ?? entry.contextId, pointer })
    })
    return entries
  }
  if (isPlainObject(source)) {
    for (const [capability, value] of Object.entries(source)) {
      const status = normalizeStatus(value)
      const context = isPlainObject(value) ? value.context ?? value.contextId : undefined
      if (status === undefined) issues.push(makeIssue(`/${label}/${escapePointer(capability)}`, `${label} status for "${capability}" is invalid`))
      else entries.push({ capability, status, context, pointer: `/${label}/${escapePointer(capability)}` })
    }
    return entries
  }
  issues.push(makeIssue(`/${label}`, `${label} capability matrix must be an array or object`))
  return entries
}

function aggregateStatus(compiledByContext, contexts, cap) {
  if (contexts.length === 0) return 'UNVERIFIED'
  const rank = { UNSUPPORTED: 0, UNVERIFIED: 1, CONDITIONAL: 2, SUPPORTED: 3 }
  let worst = 'SUPPORTED'
  for (const context of contexts) {
    const verdict = compiledByContext[context.id]?.get(cap)
    const status = verdict?.verdict?.status ?? 'UNVERIFIED'
    if (rank[status] < rank[worst]) worst = status
  }
  return worst
}

function normalizeKnownUnsupported(input) {
  const map = new Map()
  if (input === undefined || input === null) return map
  if (Array.isArray(input)) {
    for (const cap of input) if (isText(cap)) map.set(cap, 'listed known unsupported')
    return map
  }
  if (isPlainObject(input)) {
    for (const [cap, value] of Object.entries(input)) {
      if (value === false || value === null) continue
      if (Array.isArray(value)) {
        for (const item of value) if (isText(item)) map.set(item, `known unsupported via ${cap}`)
      } else map.set(cap, typeof value === 'string' ? value : 'known unsupported')
    }
  }
  return map
}

export function gateConsistency(catalog, options = {}) {
  const issues = []
  let positive = 0
  const contexts = Array.isArray(catalog?.contexts) ? catalog.contexts.filter(context => isPlainObject(context) && isId(context.id)) : []
  const definitions = Array.isArray(catalog?.definitions) ? catalog.definitions : []
  const definitionsById = new Map()
  definitions.forEach((definition, index) => {
    if (!isPlainObject(definition) || !isText(definition.id)) return
    if (!definitionsById.has(definition.id)) definitionsById.set(definition.id, { definition, index })
  })
  const rules = Array.isArray(catalog?.rules) ? catalog.rules : []
  const evidence = Array.isArray(catalog?.evidence) ? catalog.evidence : []
  const requirements = Array.isArray(catalog?.requirements) ? catalog.requirements : []
  const compiledByContext = {}
  const compiled = compileCatalog(catalog)
  for (const issue of compiled.issues) issues.push(issue)
  for (const context of contexts) {
    const result = compileContext(catalog, context.id)
    compiledByContext[context.id] = result.verdicts
    if (result.issues.length > 0) positive += 0
    else positive += 1
  }

  // Known UNSUPPORTED capabilities cannot be promoted by a public/group rule
  // without explicit passing evidence covering the exact context and cap.
  const knownUnsupported = normalizeKnownUnsupported(options.knownUnsupported ?? options.surfaces?.knownUnsupported)
  rules.forEach((rule, index) => {
    if (!isPlainObject(rule) || !isPlainObject(rule.verdict)) return
    if (rule.verdict.status !== 'SUPPORTED' && rule.verdict.status !== 'CONDITIONAL') return
    if (!knownUnsupported.has(rule.cap)) return
    const ids = Array.isArray(rule.verdict.evidence) ? rule.verdict.evidence : []
    const backed = ids.some(id => {
      const record = evidence.find(item => isPlainObject(item) && item.id === id)
      return record !== undefined && record.result === 'pass'
        && Array.isArray(record.caps) && record.caps.includes(rule.cap)
        && (Array.isArray(rule.contexts) ? rule.contexts : []).every(contextId => Array.isArray(record.contexts) && record.contexts.includes(contextId))
        && Array.isArray(record.cases) && record.cases.length > 0
        && Array.isArray(record.negative) && record.negative.length > 0
    })
    if (!backed) {
      issues.push(makeIssue(`/rules/${index}/verdict`, `public rule overrides known UNSUPPORTED capability "${rule.cap}" without evidence in context ${rule.contexts.join(', ')}`))
    }
  })

  // Documentation matrix comparison.
  const docsOption = options.docs ?? options.surfaces?.docs
  const uiOption = options.ui ?? options.surfaces?.ui
  const docsEntries = normalizeCapabilityMatrix(docsOption, 'docs', issues)
  for (const entry of docsEntries) {
    if (!isCapabilityId(entry.capability) || !definitionsById.has(entry.capability)) {
      issues.push(makeIssue(entry.pointer, `docs references unknown capability "${String(entry.capability)}"`))
      continue
    }
    const expected = entry.context !== undefined
      ? (compiledByContext[entry.context]?.get(entry.capability)?.verdict?.status ?? 'UNVERIFIED')
      : aggregateStatus(compiledByContext, contexts, entry.capability)
    if (entry.status !== expected) {
      issues.push(makeIssue(entry.pointer, `docs status "${entry.status}" for "${entry.capability}" does not match compiled status "${expected}"`))
    } else positive += 1
  }
  if (docsOption !== undefined && docsOption !== null) {
    const covered = new Set(docsEntries.map(entry => entry.capability))
    for (const cap of ACTIVE_CAPABILITIES) {
      if (!covered.has(cap)) issues.push(makeIssue('/docs', `documentation matrix is missing capability "${cap}"`))
    }
  }

  // UI recommendation matrix comparison.
  const uiEntries = normalizeCapabilityMatrix(uiOption, 'ui', issues)
  for (const entry of uiEntries) {
    if (!isCapabilityId(entry.capability) || !definitionsById.has(entry.capability)) {
      issues.push(makeIssue(entry.pointer, `UI references unknown capability "${String(entry.capability)}"`))
      continue
    }
    const expected = entry.context !== undefined
      ? (compiledByContext[entry.context]?.get(entry.capability)?.verdict?.status ?? 'UNVERIFIED')
      : aggregateStatus(compiledByContext, contexts, entry.capability)
    if (entry.status !== expected) {
      issues.push(makeIssue(entry.pointer, `UI status "${entry.status}" for "${entry.capability}" does not match compiled status "${expected}"`))
    } else positive += 1
  }
  if (uiOption !== undefined && uiOption !== null) {
    const covered = new Set(uiEntries.map(entry => entry.capability))
    for (const cap of ACTIVE_CAPABILITIES) {
      if (!covered.has(cap)) issues.push(makeIssue('/ui', `UI capability matrix is missing capability "${cap}"`))
    }
  }

  // Optional runtime compiled results comparison.
  if (options.runtime !== undefined && options.runtime !== null) {
    const complete = isPlainObject(options.runtime) && options.runtime.compiled !== undefined
    const runtimeSource = complete ? options.runtime.compiled : options.runtime
    const prefix = complete ? '/runtime/compiled' : '/runtime'
    const seen = new Map()
    const compare = (context, cap, status, pointer) => {
      const expected = Object.hasOwn(compiledByContext, context) ? compiledByContext[context].get(cap)?.verdict?.status : undefined
      if (expected === undefined) {
        issues.push(makeIssue(pointer, `runtime capability "${cap}" is undeclared in context ${context}`))
      } else if (status !== expected) {
        issues.push(makeIssue(pointer, `runtime compiled status "${String(status)}" for "${cap}" does not match catalog status "${expected}"`))
      } else positive += 1
      if (!seen.has(context)) seen.set(context, new Set())
      seen.get(context).add(cap)
    }
    if (isPlainObject(runtimeSource)) {
      for (const [contextId, map] of Object.entries(runtimeSource)) {
        const pointer = pointerOf(prefix, contextId)
        if (!Object.hasOwn(compiledByContext, contextId)) {
          issues.push(makeIssue(pointer, `runtime context "${contextId}" is not declared in the catalog`))
          continue
        }
        if (!isPlainObject(map)) {
          issues.push(makeIssue(pointer, 'runtime compiled result must map capabilities to statuses'))
          continue
        }
        seen.set(contextId, new Set())
        for (const [cap, value] of Object.entries(map)) compare(contextId, cap, normalizeStatus(value), pointerOf(pointer, cap))
      }
    } else {
      const entries = normalizeCapabilityMatrix(runtimeSource, prefix.slice(1), issues)
      for (const entry of entries) {
        if (entry.context !== undefined) compare(entry.context, entry.capability, entry.status, entry.pointer)
      }
    }
    // Bare diagnostic projections check only the supplied keys. A declared
    // compiled result must also account for every actual context and key.
    if (complete) for (const [contextId, map] of Object.entries(compiledByContext)) {
      const pointer = pointerOf(prefix, contextId)
      const checked = seen.get(contextId)
      if (!checked) issues.push(makeIssue(pointer, 'missing runtime context ' + contextId))
      else for (const cap of map.keys()) {
        if (!checked.has(cap)) issues.push(makeIssue(pointerOf(pointer, cap), `missing runtime capability "${cap}" in context ${contextId}`))
      }
    }
  }

  // Mandatory/optional/operation definition kinds and requirement usage.
  const requiredCaps = new Set()
  const operations = new Set()
  requirements.forEach((need, index) => {
    if (!isPlainObject(need)) return
    if (operations.has(need.operation)) issues.push(makeIssue(`/requirements/${index}/operation`, `duplicate requirement operation "${need.operation}"`))
    operations.add(need.operation)
    if (!isText(need.contract)) issues.push(makeIssue(`/requirements/${index}/contract`, 'requirement contract must be non-empty'))
    if (!DENIAL_SCOPES.includes(need.denialScope)) issues.push(makeIssue(`/requirements/${index}/denialScope`, 'requirement denialScope is invalid'))
    for (const cap of need.all ?? []) {
      requiredCaps.add(cap)
      if (!definitionsById.has(cap)) issues.push(makeIssue(`/requirements/${index}/all`, `requirement references undefined capability "${cap}"`))
    }
    for (const [extraIndex, entry] of (need.extra ?? []).entries()) {
      if (!Array.isArray(entry?.require) || entry.require.length === 0) {
        issues.push(makeIssue(`/requirements/${index}/extra/${extraIndex}/require`, 'extra variant requires no capability'))
      }
      for (const cap of entry?.require ?? []) {
        requiredCaps.add(cap)
        if (!definitionsById.has(cap)) issues.push(makeIssue(`/requirements/${index}/extra/${extraIndex}/require`, `requirement references undefined capability "${cap}"`))
      }
    }
  })
  definitions.forEach((definition, index) => {
    if (!isPlainObject(definition)) return
    if (ACTIVE_CAPABILITIES.includes(definition.id)) {
      const expectedKind = capabilityKind(definition.id)
      if (definition.kind !== expectedKind) {
        issues.push(makeIssue(`/definitions/${index}/kind`, `definition kind "${definition.kind}" for "${definition.id}" does not match frozen kind "${expectedKind}"`))
      } else positive += 1
    }
    if (definition.kind === 'operation' && !requiredCaps.has(definition.id)) {
      issues.push(makeIssue(`/definitions/${index}`, `operation capability "${definition.id}" is not required by any operation`))
    }
  })

  // Mandatory capabilities must be explicitly compiled per context; missing or
  // unverified mandatory capabilities cannot be treated as available.
  for (const context of contexts) {
    const map = compiledByContext[context.id]
    for (const cap of MANDATORY_CAPABILITIES) {
      const entry = map?.get(cap)
      if (entry === undefined) continue // Completeness reports missing rules.
      const status = entry.verdict.status
      if (status !== 'SUPPORTED' && status !== 'CONDITIONAL') {
        issues.push(makeIssue('/rules', `mandatory capability "${cap}" is not available in context "${context.id}" (${status})`))
      }
    }
  }

  return gateResult('consistency', issues, positive, 'capability-inconsistency')
}

// ---------------------------------------------------------------------------
// Gate 6: Regression, approved changes, dependency invalidation, reuse.
// ---------------------------------------------------------------------------

function parseDependencyGraph(input, knownCaps) {
  const deps = new Map()
  const add = (cap, target) => {
    if (!isText(cap) || !isText(target)) return
    const set = deps.get(cap) ?? new Set()
    set.add(target)
    deps.set(cap, set)
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') continue
      if (isPlainObject(item) && isText(item.cap)) {
        for (const dep of item.dependsOn ?? item.dependencies ?? []) add(item.cap, dep)
      }
    }
  } else if (isPlainObject(input)) {
    for (const [cap, value] of Object.entries(input)) {
      const list = Array.isArray(value) ? value : isPlainObject(value) ? value.dependsOn ?? value.dependencies ?? [] : []
      for (const dep of list) add(cap, dep)
    }
  }
  // Parent-child capability prefix dependency (e.g. grant.fixed.readonly -> grant.fixed).
  for (const cap of knownCaps) {
    if (!isText(cap)) continue
    const parts = cap.split('.')
    if (parts.length >= 3) {
      const parent = parts.slice(0, -1).join('.')
      if (knownCaps.has(parent)) add(cap, parent)
    }
  }
  return deps
}

function addRequirementDependencies(deps, requirements, knownCaps) {
  for (const need of requirements) {
    if (!isPlainObject(need)) continue
    const group = new Set()
    for (const cap of need.all ?? []) if (knownCaps.has(cap)) group.add(cap)
    for (const entry of need.extra ?? []) for (const cap of entry.require ?? []) if (knownCaps.has(cap)) group.add(cap)
    const caps = [...group]
    for (const cap of caps) {
      const set = deps.get(cap) ?? new Set()
      for (const other of caps) if (other !== cap) set.add(other)
      deps.set(cap, set)
    }
  }
  return deps
}

function normalizeApprovals(input) {
  const tokens = new Set()
  const records = []
  for (const item of input ?? []) {
    if (typeof item === 'string') {
      tokens.add(item)
      continue
    }
    if (isPlainObject(item)) {
      const decision = item.decision ?? item.id ?? item.approvedBy
      if (!isText(decision)) continue
      // Keep a scoped decision scoped. Recording a widening must not
      // authorize reuse of old evidence or clear a dependent's obligation.
      if (isText(item.key) || isText(item.cap)) records.push(item)
    }
  }
  return {
    records,
    has(key, cap, changes) {
      const candidates = new Set([key, cap])
      for (const change of changes) {
        if (!isText(change)) continue
        candidates.add(`${key}:${change}`)
        candidates.add(`${cap}:${change}`)
        candidates.add(`${change}:${cap}`)
      }
      for (const candidate of candidates) if (candidate && tokens.has(candidate)) return true
      for (const record of records) {
        const recordKey = record.key ?? record.cap
        if (recordKey !== key && recordKey !== cap) continue
        if (record.field !== undefined && !changes.includes(record.field)) continue
        if (record.change !== undefined && !changes.includes(record.change)) continue
        return true
      }
      return false
    },
  }
}

function normalizeBaseline(baseline) {
  if (baseline === undefined || baseline === null) return { entries: new Map(), definitions: new Map(), contexts: new Map(), evidence: new Map(), provided: false }
  if (isPlainObject(baseline) && baseline.schema === SCHEMA_VERSION && Array.isArray(baseline.definitions) && Array.isArray(baseline.rules)) {
    const compiled = compileCatalog(baseline)
    const entries = new Map()
    const contexts = Array.isArray(baseline.contexts) ? baseline.contexts : []
    for (const context of contexts) {
      const map = compiled.byContext[context.id]
      if (!map) continue
      for (const [cap, entry] of map) {
        const effective = entry.verdict
        entries.set(`${context.id}:${cap}`, {
          status: effective.status,
          when: effective.when,
          evidence: effective.status === 'SUPPORTED' || effective.status === 'CONDITIONAL' ? [...(effective.evidence ?? [])].sort() : undefined,
          contexts: [...(entry.rule?.contexts ?? [])].sort(),
        })
      }
    }
    const definitions = new Map()
    for (const definition of baseline.definitions) {
      if (isPlainObject(definition) && isText(definition.id)) definitions.set(definition.id, {
        guarantee: definition.guarantee,
        kind: definition.kind,
        platforms: Array.isArray(definition.platforms) ? [...definition.platforms].sort() : definition.platforms,
        nativeProof: definition.nativeProof,
      })
    }
    const contextMap = new Map()
    for (const context of contexts) if (isPlainObject(context) && isText(context.id)) contextMap.set(context.id, context)
    const evidence = new Map()
    for (const record of Array.isArray(baseline.evidence) ? baseline.evidence : []) {
      if (isPlainObject(record) && isText(record.id)) evidence.set(record.id, record)
    }
    return { entries, definitions, contexts: contextMap, evidence, provided: true, baselineCatalog: baseline }
  }
  const entries = new Map()
  const definitions = new Map()
  const source = isPlainObject(baseline) ? baseline : {}
  if (isPlainObject(source.capabilities)) {
    for (const [cap, value] of Object.entries(source.capabilities)) {
      if (isPlainObject(value) && value.definition !== undefined) definitions.set(cap, value.definition)
      const status = normalizeStatus(value)
      if (status !== undefined) {
        entries.set(cap, {
          status,
          when: value?.when ?? value?.verdict?.when,
          evidence: isPlainObject(value) && Array.isArray(value.evidence) ? [...value.evidence].sort() : undefined,
          contexts: isPlainObject(value) && Array.isArray(value.contexts) ? [...value.contexts].sort() : undefined,
        })
      }
    }
  }
  if (isPlainObject(source.rules)) {
    for (const [key, value] of Object.entries(source.rules)) {
      const status = normalizeStatus(value)
      if (status !== undefined) entries.set(key, {
        status,
        when: value?.when ?? value?.verdict?.when,
        evidence: isPlainObject(value) && Array.isArray(value.evidence) ? [...value.evidence].sort() : undefined,
        contexts: isPlainObject(value) && Array.isArray(value.contexts) ? [...value.contexts].sort() : undefined,
      })
    }
  }
  for (const [key, value] of Object.entries(source)) {
    if (['capabilities', 'rules', 'definitions', 'contexts', 'evidence', 'schema'].includes(key)) continue
    if (key.startsWith('def:')) {
      const cap = key.slice(4)
      if (isPlainObject(value)) definitions.set(cap, value)
      continue
    }
    const normalized = normalizeStatus(value)
    if (normalized === undefined) continue
    entries.set(key, {
      status: normalized,
      when: value?.when ?? value?.verdict?.when,
      evidence: isPlainObject(value) && Array.isArray(value.evidence) ? [...value.evidence].sort() : undefined,
      contexts: isPlainObject(value) && Array.isArray(value.contexts) ? [...value.contexts].sort() : undefined,
      fields: isPlainObject(value) ? value : undefined,
    })
  }
  const definitionsSource = isPlainObject(source.definitions) ? source.definitions : undefined
  if (definitionsSource !== undefined) for (const [cap, value] of Object.entries(definitionsSource)) definitions.set(cap, value)
  const contexts = new Map()
  if (Array.isArray(source.contexts)) for (const context of source.contexts) if (isPlainObject(context) && isText(context.id)) contexts.set(context.id, context)
  const evidence = new Map()
  if (Array.isArray(source.evidence)) for (const record of source.evidence) if (isPlainObject(record) && isText(record.id)) evidence.set(record.id, record)
  return { entries, definitions, contexts, evidence, provided: entries.size > 0 || definitions.size > 0 || contexts.size > 0, ...(isPlainObject(source.artifacts) ? { artifacts: source.artifacts } : {}) }
}

// Compare the finite truth sets, including which probe facts must be
// present. Reordering a conjunction alone does not change its coverage.
function conditionChanges(before, after) {
  if (canonicalJson(before) === canonicalJson(after)) return []
  const previous = usedFacts(before)
  const current = usedFacts(after)
  const dropsProbe = [...previous].some(fact => !current.has(fact))
  const addsProbe = [...current].some(fact => !previous.has(fact))
  const changes = new Set()
  const facts = {}
  for (let mask = 0; mask < (1 << FACTS.length); mask += 1) {
    for (let bit = 0; bit < FACTS.length; bit += 1) facts[FACTS[bit]] = (mask & (1 << bit)) !== 0
    const left = evaluateCondition(before, facts)
    const right = evaluateCondition(after, facts)
    if (right === true && (left !== true || dropsProbe)) changes.add('widening')
    if (left === true && (right !== true || addsProbe)) changes.add('downgrade')
    if (changes.size === 2) break
  }
  return [...changes]
}

export function gateRegression(catalog, options = {}) {
  const issues = []
  let positive = 0
  const baseline = normalizeBaseline(options.baseline)
  const approvals = normalizeApprovals(options.approvedChanges)
  const definitions = Array.isArray(catalog?.definitions) ? catalog.definitions : []
  const definitionsById = new Map(definitions.filter(definition => isPlainObject(definition) && isText(definition.id)).map(definition => [definition.id, definition]))
  const contexts = Array.isArray(catalog?.contexts) ? catalog.contexts.filter(context => isPlainObject(context) && isId(context.id)) : []
  const compiled = compileCatalog(catalog)
  const evidence = Array.isArray(catalog?.evidence) ? catalog.evidence : []

  const rank = { UNSUPPORTED: 0, UNVERIFIED: 1, CONDITIONAL: 2, SUPPORTED: 3 }
  const currentByKey = new Map()
  for (const context of contexts) {
    const map = compiled.byContext[context.id] ?? new Map()
    for (const [cap, entry] of map) {
      const verdict = entry.verdict
      currentByKey.set(`${context.id}:${cap}`, {
        status: verdict.status,
        when: verdict.when,
        evidence: verdict.status === 'SUPPORTED' || verdict.status === 'CONDITIONAL' ? [...(verdict.evidence ?? [])].sort() : undefined,
        contexts: [...(entry.rule?.contexts ?? [])].sort(),
        contextId: context.id,
        cap,
      })
    }
  }
  const aggregateCurrent = cap => {
    if (contexts.length === 0) return undefined
    let worst
    let present = false
    for (const context of contexts) {
      const entry = compiled.byContext[context.id]?.get(cap)
      const status = entry?.verdict?.status
      if (status === undefined) {
        if (worst === undefined || rank.UNVERIFIED < rank[worst]) worst = 'UNVERIFIED'
        continue
      }
      present = true
      if (worst === undefined || rank[status] < rank[worst]) worst = status
    }
    return present ? worst : undefined
  }

  // Preserve context keys through the entire reverse walk. A compact
  // per-capability baseline has no narrower scope than the catalog.
  const changedOrigins = new Map()
  const markChanged = (cap, contextId) => {
    if (!isText(cap)) return
    const ids = contextId !== undefined || contexts.length === 0 ? [contextId] : contexts.map(item => item.id)
    for (const id of ids) changedOrigins.set(id + ':' + cap, { cap, contextId: id })
  }

  if (baseline.provided) {
    for (const [key, before] of baseline.entries) {
      const cap = key.includes(':') && key.slice(0, key.indexOf(':')).length > 0 && !isCapabilityId(key) ? key.slice(key.indexOf(':') + 1) : key
      const contextId = key !== cap ? key.slice(0, key.indexOf(':')) : undefined
      const after = contextId !== undefined
        ? currentByKey.get(key)
        : (() => {
          const status = aggregateCurrent(cap)
          if (status === undefined) return undefined
          const evidenceSet = new Set()
          const covered = []
          for (const context of contexts) {
            const entry = compiled.byContext[context.id]?.get(cap)
            if (entry) covered.push(context.id)
            if (isPlainObject(entry?.verdict) && Array.isArray(entry.verdict.evidence)) for (const id of entry.verdict.evidence) evidenceSet.add(id)
          }
          return { status, evidence: [...evidenceSet].sort(), contexts: covered.sort() }
        })()
      const pointer = `/baseline/${escapePointer(key)}`
      if (after === undefined) {
        issues.push(makeIssue(pointer, `promise deleted for "${key}"; an approved change record is required`))
        markChanged(cap, contextId)
        continue
      }
      // A decision covers its own change. A condition may both admit new
      // fact combinations and cease admitting previously supported ones.
      const changes = []
      if (before.status !== after.status) {
        const status = ['status']
        if (rank[after.status] > rank[before.status]) status.push('widening')
        if (rank[after.status] < rank[before.status]) status.push('downgrade')
        if (before.status === 'SUPPORTED' && after.status === 'UNVERIFIED') status.push('silent-downgrade')
        changes.push(status)
      }
      if (before.status === 'CONDITIONAL' && before.when !== undefined && after.status === 'CONDITIONAL') {
        const entries = contextId === undefined ? contexts.map(context => currentByKey.get(context.id + ':' + cap)) : [after]
        const directions = new Set(entries.filter(item => item?.when).flatMap(item => conditionChanges(before.when, item.when)))
        for (const direction of directions) changes.push(['condition', direction])
      }
      if (before.evidence !== undefined && JSON.stringify(before.evidence) !== JSON.stringify(after.evidence ?? [])) changes.push(['evidence'])
      if (before.contexts !== undefined && JSON.stringify(before.contexts) !== JSON.stringify(after.contexts ?? [])) changes.push(['contexts'])
      if (before.fields?.guarantee !== undefined && before.fields.guarantee !== definitionsById.get(cap)?.guarantee) changes.push(['guarantee'])
      if (before.fields?.kind !== undefined && before.fields.kind !== definitionsById.get(cap)?.kind) changes.push(['kind'])
      if (changes.length > 0) markChanged(cap, contextId)
      const missing = new Set(changes.filter(group => !approvals.has(key, cap, group)).flat())
      if (missing.size > 0) {
        const fields = [...missing].join(', ')
        const direction = missing.has('widening') ? 'widens support' : missing.has('downgrade') ? 'downgrades support' : `changes ${fields}`
        issues.push(makeIssue(pointer, `"${key}" ${direction} from ${before.status} to ${after.status} without an approved change record (${fields})`))
      } else positive += 1
    }

    // Definition metadata diffs (guarantee, support kind, platforms, nativeProof).
    for (const [cap, before] of baseline.definitions) {
      const current = definitionsById.get(cap)
      if (current === undefined) {
        issues.push(makeIssue('/definitions', `definition "${cap}" was deleted; an approved change record is required`))
        markChanged(cap)
        continue
      }
      for (const field of ['guarantee', 'kind', 'platforms', 'nativeProof']) {
        if (before[field] === undefined) continue
        const left = field === 'platforms' && Array.isArray(before[field]) ? [...before[field]].sort() : before[field]
        const right = field === 'platforms' && Array.isArray(current[field]) ? [...current[field]].sort() : current[field]
        if (JSON.stringify(left) !== JSON.stringify(right)) {
          markChanged(cap)
          if (!approvals.has(cap, cap, [field, 'definition'])) {
            issues.push(makeIssue('/definitions', `definition "${cap}" changed ${field} without an approved change record`))
          } else positive += 1
        }
      }
    }
    // New promises in the current catalog require approval once a baseline exists.
    for (const [key, after] of currentByKey) {
      if (baseline.entries.has(key)) continue
      const cap = after.cap
      if (baseline.entries.has(cap)) continue
      if (after.status === 'SUPPORTED' || after.status === 'CONDITIONAL') {
        markChanged(cap, after.contextId)
        if (!approvals.has(key, cap, ['widening', 'addition'])) {
          issues.push(makeIssue(`/rules`, `new promise "${key}" (${after.status}) widens support without an approved change record`))
        } else positive += 1
      } else positive += 1
    }
  }

  // Dependency closure invalidation.
  const knownCaps = new Set([...definitionsById.keys(), ...ACTIVE_CAPABILITIES])
  const deps = parseDependencyGraph(options.dependencyGraph, knownCaps)
  addRequirementDependencies(deps, Array.isArray(catalog?.requirements) ? catalog.requirements : [], knownCaps)
  const reverse = new Map()
  for (const [cap, dependencies] of deps) {
    for (const dep of dependencies) {
      const set = reverse.get(dep) ?? new Set()
      set.add(cap)
      reverse.set(dep, set)
    }
  }
  // An approved origin or a separate status change of a dependent does
  // not settle the dependency. Visit each reachable key once per origin,
  // including where paths converge or the dependency graph contains cycles.
  for (const { cap: origin, contextId } of changedOrigins.values()) {
    const reached = new Set(reverse.get(origin))
    for (const dependent of reached) {
      for (const next of reverse.get(dependent) ?? []) reached.add(next)
      const key = contextId === undefined ? dependent : `${contextId}:${dependent}`
      if (approvals.has(key, dependent, ['dependency', 'invalidation'])) continue
      const scope = contextId === undefined ? '' : ` in context "${contextId}"`
      issues.push(makeIssue(`/baseline/${escapePointer(dependent)}`, `dependency closure invalidation: "${dependent}" depends on changed capability "${origin}"${scope}`))
    }
  }

  // A changed certification axis invalidates evidence for that environment
  // only. Older compact baselines may specify just a subset of the axes.
  const changedByContext = new Map()
  for (const context of contexts) {
    const previous = baseline.contexts.get(context.id)
    if (!previous) continue
    const fields = CERTIFICATION_FIELDS.filter(field => previous[field] !== undefined && previous[field] !== context[field])
    if (fields.length > 0) changedByContext.set(context.id, fields)
  }
  // A registry reference may be renamed while the underlying observation
  // stays identical. Match that observation independently of its current ID.
  const originalProofs = new Map()
  for (const previous of baseline.evidence.values()) {
    const key = JSON.stringify([previous.report, previous.revision])
    const originals = originalProofs.get(key) ?? []
    originals.push(previous)
    originalProofs.set(key, originals)
  }
  for (const current of evidence) {
    const originals = originalProofs.get(JSON.stringify([current.report, current.revision]))
    if (!originals) continue
    const fields = new Set((current.contexts ?? []).flatMap(context => changedByContext.get(context) ?? []))
    if (originals.some(previous => Array.isArray(previous.contexts) && !sameStringSet(previous.contexts, current.contexts))) fields.add('contexts')
    if (fields.size === 0) continue
    if (!approvals.has(current.id, current.id, ['reuse'])) {
      issues.push(makeIssue('/evidence', `evidence "${current.id}" cannot be reused across version/artifact differences without an approved change record (${[...fields].join(', ')})`))
    } else positive += 1
  }

  return gateResult('regression', issues, positive, 'capability-regression')
}

// ---------------------------------------------------------------------------
// Six-gate runner and distribution summary.
// ---------------------------------------------------------------------------

function countVerdicts(catalog) {
  const verdicts = { SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 0 }
  const ruleCounts = { SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 0 }
  const capabilityCounts = { SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 0 }
  const contexts = Array.isArray(catalog?.contexts) ? catalog.contexts.filter(context => isPlainObject(context) && isId(context.id)) : []
  const definitions = Array.isArray(catalog?.definitions) ? catalog.definitions.filter(definition => isPlainObject(definition) && isText(definition.id)) : []
  const compiled = compileCatalog(catalog)
  for (const context of contexts) {
    const map = compiled.byContext[context.id] ?? new Map()
    for (const entry of map.values()) {
      const status = entry.verdict?.status
      if (Object.prototype.hasOwnProperty.call(ruleCounts, status)) ruleCounts[status] += 1
    }
  }
  const rank = { UNSUPPORTED: 0, UNVERIFIED: 1, CONDITIONAL: 2, SUPPORTED: 3 }
  for (const definition of definitions) {
    let worst = undefined
    if (contexts.length === 0) worst = 'UNVERIFIED'
    else {
      for (const context of contexts) {
        const status = compiled.byContext[context.id]?.get(definition.id)?.verdict?.status ?? 'UNVERIFIED'
        if (worst === undefined || rank[status] < rank[worst]) worst = status
      }
    }
    const bucket = worst ?? 'UNVERIFIED'
    capabilityCounts[bucket] += 1
    verdicts[bucket] += 1
  }
  return { verdicts, ruleCounts, capabilityCounts, compiled }
}

/** Four-state counts for capabilities and rules plus compact gate results. */
export function summarizeCapabilityState(catalog) {
  const distribution = countVerdicts(catalog)
  return {
    counts: { ...distribution.verdicts },
    verdicts: { ...distribution.verdicts },
    rules: { ...distribution.ruleCounts },
    capabilities: { ...distribution.capabilityCounts },
  }
}

export function summarizeGateResults(result) {
  const gates = {}
  for (const [name, gate] of Object.entries(result?.gates ?? {})) {
    gates[name] = {
      gate: gate?.gate ?? name,
      ok: gate?.ok === true,
      code: gate?.code,
      positive: Number.isInteger(gate?.positive) ? gate.positive : 0,
      negative: Number.isInteger(gate?.negative) ? gate.negative : 0,
      issueCount: Array.isArray(gate?.issues) ? gate.issues.length : 0,
    }
  }
  return {
    ok: result?.ok === true,
    gates,
    counts: { ...(result?.counts ?? {}) },
    verdicts: { ...(result?.verdicts ?? {}) },
  }
}

function rejectedGateResults(catalog, gates, distribution) {
  // A rejected registry can describe its input, never a usable capability set.
  // Count raw rows even when malformed input cannot be expanded into contexts.
  const rows = Array.isArray(catalog?.rules) ? catalog.rules : []
  const definitions = Array.isArray(catalog?.definitions) ? catalog.definitions.length : 0
  const unverified = total => ({ SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: total })
  const raw = unverified(0)
  let invalid = 0
  for (const row of rows) {
    const status = row?.verdict?.status
    if (typeof status === 'string' && Object.hasOwn(raw, status)) raw[status] += 1
    else invalid += 1
  }
  const denySupport = counts => ({
    ...unverified(counts.UNVERIFIED + counts.SUPPORTED + counts.CONDITIONAL),
    UNSUPPORTED: counts.UNSUPPORTED,
  })
  const capabilities = distribution ? denySupport(distribution.capabilityCounts) : unverified(definitions)
  const rules = distribution ? denySupport(distribution.ruleCounts) : unverified(rows.length)
  return {
    ok: false, gates, compiled: {}, counts: capabilities, verdicts: capabilities,
    verdictDistribution: { rules, capabilities },
    rejectedInput: {
      definitions, rules: raw, invalidRules: invalid,
      ...(distribution ? { projected: { rules: distribution.ruleCounts, capabilities: distribution.capabilityCounts } } : {}),
    },
  }
}

export function runSixGates(input = {}) {
  const schema = gateSchema(input.catalog)
  const catalog = schema.catalog
  const { catalog: _omit, ...schemaGate } = schema
  const gate = (name, fn) => {
    if (!schema.ok) {
      return {
        gate: name, ok: false, code: 'catalog-unavailable',
        issues: [makeIssue('/', 'catalog unavailable because schema validation failed')],
        positive: 0, negative: 1,
      }
    }
    return fn(catalog)
  }
  const completeness = gate('completeness', value => gateCompleteness(value, input))
  const evidence = gate('evidence', value => gateEvidence(value, input))
  const condition = gate('condition', value => gateCondition(value, input))
  const consistency = gate('consistency', value => gateConsistency(value, input))
  const regression = gate('regression', value => gateRegression(value, input))
  const gates = {
    schema: schemaGate,
    completeness,
    evidence,
    condition,
    consistency,
    regression,
  }
  if (!schema.ok) return rejectedGateResults(catalog, gates)
  const distribution = countVerdicts(catalog)
  if (input.inputErrors?.length || Object.values(gates).some(value => !value.ok)) {
    return rejectedGateResults(catalog, gates, distribution)
  }
  return {
    ok: true,
    gates,
    compiled: Object.fromEntries(Object.entries(distribution.compiled.byContext).map(([contextId, map]) => [
      contextId,
      Object.fromEntries([...map].map(([cap, entry]) => [cap, entry.verdict])),
    ])),
    verdicts: distribution.verdicts,
    verdictDistribution: {
      rules: distribution.ruleCounts,
      capabilities: distribution.capabilityCounts,
    },
    counts: distribution.verdicts,
  }
}

// ---------------------------------------------------------------------------
// Pure runtime capability narrowing and requirement enforcement.
// ---------------------------------------------------------------------------

export const FIXED_DENIAL_REASONS = Object.freeze({
  'capability-missing': { code: 'capability-missing', remedy: 'verify the required capabilities for this operation' },
  'capability-unsupported-on-host': { code: 'capability-unsupported-on-host', remedy: 'verify the required capabilities are supported on this Host' },
  'native-contract-unsupported': { code: 'native-contract-unsupported', remedy: 'run this operation in the certified Enhanced mode for this exact host and version' },
  'condition-unavailable': { code: 'capability-condition-unavailable', remedy: 'refresh trusted capability probes and retry the operation' },
  'missing-fact': { code: 'capability-condition-unavailable', remedy: 'refresh trusted capability probes and retry the operation' },
  'unknown-fact': { code: 'capability-condition-unavailable', remedy: 'refresh trusted capability probes and retry the operation' },
  'stale-fact': { code: 'capability-condition-unavailable', remedy: 'refresh trusted capability probes and retry the operation' },
  'foreign-epoch': { code: 'session-stale', remedy: 're-establish the session binding and retry the operation' },
  'stale-binding': { code: 'session-stale', remedy: 're-establish the session binding and retry the operation' },
  'stale-composition': { code: 'stale-authorization', remedy: 'refresh the live authorization binding and retry the operation' },
  'stale-capability-epoch': { code: 'stale-authorization', remedy: 'refresh the live authorization binding and retry the operation' },
  'configuration-changed': { code: 'stale-authorization', remedy: 'refresh the live authorization binding and retry the operation' },
  'provider-changed': { code: 'stale-authorization', remedy: 'refresh the live authorization binding and retry the operation' },
  'authority-generation-changed': { code: 'authority-changed', remedy: 'reconnect to the current Authority generation and retry the operation' },
  'outside-certified-verdicts': { code: 'capability-widening-rejected', remedy: 'request only capabilities certified for this exact context' },
  'unknown-operation': { code: 'capability-missing', remedy: 'verify the operation has a registered capability need' },
  'invalid-capability-registry': { code: 'invalid-capability-registry', remedy: 'repair the capability registry and retry the operation' },
})

const DEFAULT_CORRELATION = '00000000-0000-4000-8000-000000000001'

function fixedDenialDescriptor(reason, overrides = {}) {
  const policy = FIXED_DENIAL_REASONS[reason] ?? { code: 'capability-missing', remedy: 'verify the required capabilities for this operation' }
  const code = overrides.code ?? policy.code
  return {
    code,
    reason,
    contract: isText(overrides.contract) ? overrides.contract : 'TGT-CAPABILITY',
    missing: [...new Set((overrides.missing ?? []).filter(cap => typeof cap === 'string'))],
    scope: DENIAL_SCOPES.includes(overrides.scope) ? overrides.scope : 'operation',
    remedy: isText(overrides.remedy) ? overrides.remedy : policy.remedy,
    ...(overrides.requiredMode === 'enhanced' ? { requiredMode: 'enhanced' } : {}),
    correlation: isId(overrides.correlation) ? overrides.correlation : DEFAULT_CORRELATION,
  }
}

/**
 * Pure mode-hint rule: only a certified, authorized Enhanced-mode
 * alternative with exact matching host/version/platform dimensions and all
 * required capabilities may yield requiredMode. Revocation bypass is rejected.
 */
export function enhancedRemedy(proof, required) {
  if (!isPlainObject(proof)) return undefined
  if (proof.certified !== true || proof.authorized !== true) return undefined
  if (proof.revoked === true || proof.revocationBypass === true) return undefined
  const { current, alternative } = proof
  if (!isPlainObject(current) || !isPlainObject(alternative)) return undefined
  if (current.mode !== 'native' || alternative.mode !== 'enhanced') return undefined
  for (const field of ['host', 'hostVersion', 'dsh', 'os', 'osBuild', 'arch', 'version']) {
    if (!isText(current[field]) || !isText(alternative[field]) || current[field] !== alternative[field]) return undefined
  }
  const available = proof.available
  const has = cap => {
    if (available === null || available === undefined) return false
    if (typeof available.has === 'function') return available.has(cap)
    if (Array.isArray(available)) return available.includes(cap)
    if (isPlainObject(available)) return available[cap] === true
    return false
  }
  return (required ?? []).every(cap => has(cap)) ? 'enhanced' : undefined
}

function invalidExpiry({ expiredFacts = [], staleFacts = [], factsStale }) {
  return !Array.isArray(expiredFacts) || !Array.isArray(staleFacts) ||
    (factsStale !== undefined && typeof factsStale !== 'boolean')
}

function sameBindingField(left, right) {
  if (left === undefined || right === undefined) return true
  return left === right
}

/**
 * Pure narrowing over compiled certified verdicts. Never widens beyond the
 * compiled context, rejects unknown/stale/foreign-epoch probes and binding
 * changes, and returns a Denial-shaped error on failure.
 */
export function narrowCapabilities(input = {}) {
  const {
    catalog,
    context,
    facts = {},
    factsEpoch,
    epoch,
    authorityGeneration,
    factsAuthorityGeneration,
    expectedBinding,
    binding,
    expiredFacts = [],
    staleFacts = [],
    factsStale,
    within,
    contract = 'TGT-CAPABILITY',
    scope = 'operation',
    correlation,
    reasonScope,
  } = input
  const fail = (reason, overrides = {}) => ({
    ok: false,
    error: fixedDenialDescriptor(reason, {
      contract,
      scope,
      correlation,
      ...overrides,
    }),
  })
  if (!isId(context)) return fail('invalid-capability-registry', { reason: 'missing-context', missing: [] })
  if (binding !== undefined && expectedBinding !== undefined) {
    if (!isPlainObject(binding) || !isPlainObject(expectedBinding)) return fail('stale-binding', { missing: [] })
    if (!sameBindingField(binding.hostRun, expectedBinding.hostRun) || !sameBindingField(binding.compositionEpoch, expectedBinding.compositionEpoch)) {
      return fail('stale-binding', { missing: [] })
    }
    if (!sameBindingField(binding.capabilityEpoch, expectedBinding.capabilityEpoch)) return fail('stale-capability-epoch', { missing: [] })
    if (!sameBindingField(binding.configHash, expectedBinding.configHash)) return fail('configuration-changed', { missing: [] })
    if (!sameBindingField(binding.providerHash, expectedBinding.providerHash)) return fail('provider-changed', { missing: [] })
    if (!sameBindingField(binding.authorityGeneration, expectedBinding.authorityGeneration)) return fail('authority-generation-changed', { missing: [] })
  }
  if (epoch !== undefined && factsEpoch !== undefined && factsEpoch !== epoch) return fail('foreign-epoch', { missing: [] })
  if (authorityGeneration !== undefined && factsAuthorityGeneration !== undefined && factsAuthorityGeneration !== authorityGeneration) {
    return fail('authority-generation-changed', { missing: [] })
  }
  if (invalidExpiry(input)) return fail('unknown-fact', { missing: [] })
  if (factsStale === true) return fail('stale-fact', { missing: [] })
  if (!isPlainObject(facts)) return fail('unknown-fact', { missing: [] })
  for (const [key, value] of Object.entries(facts)) {
    if (!FACTS.includes(key)) return fail('unknown-fact', { missing: [] })
    if (typeof value !== 'boolean') return fail('unknown-fact', { missing: [] })
  }
  const expired = [...new Set([...expiredFacts, ...staleFacts])]
  for (const fact of expired) {
    if (!FACTS.includes(fact)) return fail('unknown-fact', { missing: [] })
  }
  if (expired.length > 0) return fail('stale-fact', { missing: [] })

  if (!isPlainObject(catalog)) return fail('invalid-capability-registry', { missing: [] })
  const compiled = validatedContext(catalog, context)
  if (!compiled.ok) return fail('invalid-capability-registry', { missing: [] })

  let candidates = null
  if (within !== undefined) {
    const requested = within instanceof Set ? [...within] : Array.isArray(within) ? within : null
    if (requested === null) return fail('invalid-capability-registry', { missing: [] })
    const outside = []
    for (const cap of requested) {
      const entry = compiled.verdicts.get(cap)
      if (entry === undefined || (entry.verdict.status !== 'SUPPORTED' && entry.verdict.status !== 'CONDITIONAL')) missingOutside(outside, cap)
    }
    if (outside.length > 0) return fail('outside-certified-verdicts', { missing: outside })
    candidates = new Set(requested)
  } else {
    candidates = new Set(compiled.verdicts.keys())
  }

  const available = new Set()
  const conditionalUnavailable = new Map()
  for (const cap of candidates) {
    const entry = compiled.verdicts.get(cap)
    if (entry === undefined) continue
    const verdict = entry.verdict
    if (verdict.status === 'SUPPORTED') {
      if (Array.isArray(verdict.evidence) && verdict.evidence.length > 0) available.add(cap)
      continue
    }
    if (verdict.status === 'CONDITIONAL') {
      const value = evaluateCondition(verdict.when, facts)
      if (value === true) available.add(cap)
      else {
        const used = [...usedFacts(verdict.when)]
        const missing = used.filter(fact => typeof facts[fact] !== 'boolean')
        conditionalUnavailable.set(cap, value === false ? 'condition-false' : missing.length > 0 ? 'missing-fact' : 'condition-unavailable')
      }
    }
  }
  return {
    ok: true,
    value: available,
    verdicts: compiled.verdicts,
    conditionalUnavailable,
    scope: DENIAL_SCOPES.includes(reasonScope) ? reasonScope : 'operation',
  }
}

function missingOutside(list, cap) {
  if (!list.includes(cap)) list.push(cap)
}

function uniqueCaps(caps) {
  const seen = new Set()
  const out = []
  for (const cap of caps) {
    if (seen.has(cap)) continue
    seen.add(cap)
    out.push(cap)
  }
  return out
}

/**
 * Enforce one operation requirement against a pure narrowing result, including
 * implicit mandatory capabilities, fail-closed condition extras, fixed denial
 * fields and the restricted Enhanced mode remedy.
 */
export function requireCapabilities(input = {}) {
  const {
    catalog,
    context,
    facts = {},
    operation,
    need: explicitNeed,
    call,
    correlation,
    modeRemedy,
    contract,
    scope,
    ...narrowOptions
  } = input
  let need = explicitNeed
  if (need === undefined && isText(operation)) {
    need = (Array.isArray(catalog?.requirements) ? catalog.requirements : []).find(item => isPlainObject(item) && item.operation === operation)
    if (need === undefined) {
      return {
        ok: false,
        error: fixedDenialDescriptor('unknown-operation', {
          contract: contract ?? 'TGT-CAPABILITY',
          scope: scope ?? 'operation',
          missing: [],
          correlation: call ?? correlation,
        }),
      }
    }
  }
  if (!isPlainObject(need)) {
    return {
      ok: false,
      error: fixedDenialDescriptor('invalid-capability-registry', {
        contract: contract ?? 'TGT-CAPABILITY',
        scope: scope ?? 'operation',
        missing: [],
        correlation: call ?? correlation,
      }),
    }
  }
  const denialContract = contract ?? need.contract ?? 'TGT-CAPABILITY'
  const denialScope = scope ?? need.denialScope ?? 'operation'
  const denialCorrelation = call ?? correlation
  const narrowed = narrowCapabilities({
    catalog,
    context,
    facts,
    contract: denialContract,
    scope: denialScope,
    correlation: denialCorrelation,
    ...narrowOptions,
  })
  const required = [...MANDATORY_CAPABILITIES, ...(Array.isArray(need.all) ? need.all : [])]
  if (!narrowed.ok) {
    if (narrowed.error.code !== 'capability-condition-unavailable') return narrowed
    // Invalid probe snapshots fail before narrowing. Identify only conditions
    // that can affect this operation, including its additional requirements.
    const compiled = validatedContext(catalog, context)
    if (!compiled.ok) return narrowed
    const expired = [narrowOptions.expiredFacts, narrowOptions.staleFacts].filter(Array.isArray).flat()
    const unavailable = invalidExpiry(narrowOptions) || narrowOptions.factsStale === true
    const evaluate = when => unavailable ? undefined : evaluateCondition(when, facts, { expiredFacts: expired })
    const missing = []
    for (const entry of Array.isArray(need.extra) ? need.extra : []) {
      if (!Array.isArray(entry?.require)) continue
      const value = evaluate(entry.when)
      if (value === undefined) missing.push(...entry.require)
      else if (value) required.push(...entry.require)
    }
    for (const cap of required) {
      const verdict = compiled.verdicts.get(cap)?.verdict
      if (verdict?.status === 'CONDITIONAL' && evaluate(verdict.when) === undefined) missing.push(cap)
    }
    return { ...narrowed, error: { ...narrowed.error, missing: uniqueCaps(missing) } }
  }
  const expected = FROZEN_REQUIREMENTS.find(item => item.operation === need.operation)
  const installed = catalog.requirements.filter(item => item.operation === need.operation)
  if ((operation !== undefined && operation !== need.operation) || installed.length > 1 ||
    (expected && installed.length !== 1) ||
    (expected && explicitNeed !== undefined && !validateCatalogSchema({ ...catalog, requirements: [need] }).ok)) {
    return {
      ok: false,
      error: fixedDenialDescriptor('invalid-capability-registry', {
        contract: denialContract, scope: denialScope, missing: [], correlation: denialCorrelation,
      }),
    }
  }
  // A supported snapshot capability does not establish that this run is covered.
  const uncovered = need.operation === 'ptc.resubmit' && (!Object.hasOwn(facts, 'run.covered') || facts['run.covered'] !== true)
  const available = narrowed.value
  const expiredFacts = narrowOptions.expiredFacts ?? narrowOptions.staleFacts ?? []
  for (const entry of Array.isArray(need.extra) ? need.extra : []) {
    const value = evaluateCondition(entry.when, facts, { expiredFacts })
    if (value === undefined) {
      const used = [...usedFacts(entry.when)]
      const stale = used.some(fact => expiredFacts.includes(fact))
      const missingCaps = uniqueCaps(entry.require ?? [])
      const enhanced = !uncovered && enhancedRemedy(modeRemedy, [...required, ...missingCaps]) === 'enhanced'
      return {
        ok: false,
        error: fixedDenialDescriptor(stale ? 'stale-fact' : 'missing-fact', {
          contract: denialContract,
          scope: denialScope,
          missing: missingCaps,
          correlation: denialCorrelation,
          ...(enhanced ? { requiredMode: 'enhanced' } : {}),
        }),
      }
    }
    if (value === true) required.push(...(entry.require ?? []))
  }
  const requiredUnique = uniqueCaps(required)
  const weakened = expected ? missingNeedCapabilities(expected, installed[0]) : []
  if (explicitNeed !== undefined && installed.length === 1) weakened.push(...missingNeedCapabilities(installed[0], need))
  for (const definition of catalog.definitions) {
    if (definition.kind === 'optional' && capabilityKind(definition.id) === 'operation' && requiredUnique.includes(definition.id)) {
      weakened.push(definition.id)
    }
  }
  if (weakened.length > 0) {
    return {
      ok: false,
      error: fixedDenialDescriptor('capability-missing', {
        contract: denialContract, scope: denialScope, missing: weakened, correlation: denialCorrelation,
      }),
    }
  }
  const missing = requiredUnique.filter(cap => !available.has(cap))
  if (missing.length > 0 || uncovered) {
    const conditionalMissing = missing.filter(cap => {
      const entry = narrowed.verdicts.get(cap)
      return entry?.verdict?.status === 'CONDITIONAL' && narrowed.conditionalUnavailable.get(cap) !== 'condition-false'
    })
    if (conditionalMissing.length > 0) {
      return {
        ok: false,
        error: fixedDenialDescriptor('condition-unavailable', {
          contract: denialContract,
          scope: denialScope,
          missing: conditionalMissing,
          correlation: denialCorrelation,
        }),
      }
    }
    if (uncovered) missing.push('ptc.snapshot')
    const enhanced = !uncovered && enhancedRemedy(modeRemedy, requiredUnique) === 'enhanced'
    const reason = enhanced ? 'native-contract-unsupported'
      : denialScope === 'host' ? 'capability-unsupported-on-host' : 'capability-missing'
    return {
      ok: false,
      error: fixedDenialDescriptor(reason, {
        contract: denialContract,
        scope: denialScope,
        missing,
        correlation: denialCorrelation,
        ...(enhanced ? { requiredMode: 'enhanced' } : {}),
      }),
    }
  }
  return { ok: true, value: true, available, required: requiredUnique }
}

// Resolve only after checking the whole input. A conflicting rule invalidates
// the registry even when the caller requested a different context.
function validatedContext(catalog, context) {
  const schema = validateCatalogSchema(catalog)
  if (!schema.ok) return { ok: false, issues: schema.issues }
  if (!isPlainObject(catalog) || !isId(context) || !catalog.contexts.some(row => row.id === context)) {
    return { ok: false, issues: [makeIssue('/contexts', 'missing certification context')] }
  }
  const compiled = compileCatalog(catalog)
  if (!compiled.ok) return { ok: false, issues: compiled.issues }
  // Validate the condition trees without imposing a global probe snapshot.
  // Dynamic availability is still evaluated only for the requested capabilities.
  const conditions = gateCondition(catalog)
  if (!conditions.ok) return { ok: false, issues: conditions.issues }
  return { ok: true, verdicts: compiled.byContext[context] }
}

/** Pure compile helper matching CapabilityResolver.compile shape. */
export function compileCapabilities(catalog, context) {
  const result = validatedContext(catalog, context)
  if (!result.ok) {
    return {
      ok: false,
      issues: result.issues,
      error: fixedDenialDescriptor('invalid-capability-registry', { scope: 'host', missing: [] }),
    }
  }
  const verdicts = new Map()
  for (const [cap, entry] of result.verdicts) {
    const verdict = entry.verdict
    verdicts.set(cap, verdict.status === 'SUPPORTED'
      ? { status: 'supported', evidence: verdict.evidence }
      : verdict.status === 'CONDITIONAL'
        ? { status: 'conditional', evidence: verdict.evidence, when: verdict.when, otherwise: verdict.otherwise }
        : verdict.status === 'UNSUPPORTED'
          ? { status: 'unsupported', reason: verdict.basis }
          : { status: 'unverified', reason: verdict.gap })
  }
  return { ok: true, value: verdicts }
}
