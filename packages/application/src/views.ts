/**
 * Pure view builders for root management. They map classified domain roots
 * into the minimal projection surfaces consume, without I/O or mutating input.
 */

import { workspaceKeyEquals } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  ClassifiedRoot,
  EffectiveAccess,
  EffectiveScope,
  Key,
  Mode,
  Platform,
  SessionMode,
} from '@dsh-plugin-multi-root-workspace/domain'
import type { MemberView, Stamp, View } from './ports.ts'
import { fail, ok, type Result } from './ports.ts'

export type { MemberView, View, Protection } from './ports.ts'
export type { EffectiveScope } from '@dsh-plugin-multi-root-workspace/domain'

export type RootRowView = MemberView & {
  ordinal: number
  path: string
  aliasId?: string
  skillsEnabled: boolean
  addedAt: string
  effectiveAccess?: EffectiveAccess
}

export type RootsView = {
  key: Key
  version: Stamp
  primaryRoot: string
  effectiveCwd?: string
  sessionMode: SessionMode
  mode: Mode
  authority: 'available' | 'unavailable'
  rows: readonly RootRowView[]
  writableRoots: readonly string[]
  deniedRoots: readonly string[]
  protectedHome?: string
  limit: number
  count: number
  unavailable?: string
}

/** Lexical basename for either POSIX or Windows separators. */
export function basenameOf(path: string, platform?: Platform): string {
  void platform
  if (path === '') return ''
  const trimmed = path.replace(/[\\/]+$/u, '')
  if (trimmed === '') return path
  const parts = trimmed.split(/[\\/]+/u)
  return parts[parts.length - 1]!
}

/** Project one classified root into the minimal member view. */
export function memberViewOf(row: ClassifiedRoot, platform?: Platform): MemberView {
  const alias = row.alias
    ?? (basenameOf(row.canonical ?? row.recordedPath ?? '', platform) || row.id)
  const base = {
    id: row.id,
    alias,
    access: row.access ?? 'inherit',
  } as const
  if (row.state === 'withheld') {
    return { ...base, state: 'withheld', reason: row.reason ?? 'withheld' }
  }
  return {
    ...base,
    state: row.state,
    ...(row.reason === undefined ? {} : { reason: row.reason }),
  }
}

/** Build the workspace member projection in row order. */
export function createView(key: Key, version: Stamp, rows: readonly ClassifiedRoot[]): View {
  return {
    key,
    version,
    rows: rows.filter(row => workspaceKeyEquals(row.key, key)).map(row => memberViewOf(row)),
  }
}

/** Project one classified root into the management row view. */
export function rootRowViewOf(
  row: ClassifiedRoot,
  ordinal: number,
  effectiveAccess?: EffectiveAccess,
): RootRowView {
  return {
    ...memberViewOf(row),
    ordinal,
    path: row.canonical ?? row.recordedPath ?? '',
    ...(row.aliasId === undefined ? {} : { aliasId: row.aliasId }),
    skillsEnabled: row.skillsEnabled === true,
    addedAt: row.addedAt ?? '',
    ...(effectiveAccess === undefined ? {} : { effectiveAccess }),
  }
}

export type RootsViewInput = {
  key: Key
  version: Stamp
  primaryRoot: string
  effectiveCwd?: string
  sessionMode: SessionMode
  mode: Mode
  scope?: EffectiveScope
  rows: readonly ClassifiedRoot[]
  limit: number
  count?: number
  unavailable?: string
}

/** Build the complete management view, resolving effective access from the scope. */
export function createRootsView(input: RootsViewInput): RootsView {
  const scopeMismatch = input.scope !== undefined && !workspaceKeyEquals(input.scope.key, input.key)
  const scope = input.scope !== undefined && !scopeMismatch ? input.scope : undefined
  const rows = input.rows.filter(row => workspaceKeyEquals(row.key, input.key)).map((row, index) => {
    const match = scope?.roots.find(candidate => candidate.id === row.id && candidate.incarnation === row.incarnation)
    return rootRowViewOf(row, index + 1, match?.effective)
  })
  const unavailable = scopeMismatch
    ? (input.unavailable ?? 'scope-mismatch')
    : input.unavailable
  return {
    key: input.key,
    version: input.version,
    primaryRoot: input.primaryRoot,
    ...(input.effectiveCwd === undefined ? {} : { effectiveCwd: input.effectiveCwd }),
    sessionMode: input.sessionMode,
    mode: input.mode,
    authority: scope?.authority ?? (unavailable === undefined ? 'available' : 'unavailable'),
    rows,
    writableRoots: scope === undefined ? [] : [...scope.writableRoots],
    deniedRoots: scope === undefined ? [] : [...scope.deniedRoots],
    ...(scope?.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
    limit: input.limit,
    count: input.count ?? rows.length,
    ...(unavailable === undefined ? {} : { unavailable }),
  }
}

/** Strict response shapes shared by every Host and the browser client. */
export type ProviderFactView = {
  kind: 'fs' | 'sandbox'
  implementation: string | null
  branded: boolean | null
  generation: string | null
  intact: boolean
  reason?: string
}

export type RevealView = {
  kind: 'reveal'
  path: string
  opened: boolean
}

export type LifecycleStatusView = {
  kind: 'lifecycle'
  desired: { mode: Mode; version: string; explicit: boolean }
  effective: Mode | null
  activation: string
  health: string
  pendingRestart: boolean
  running: { run: string; generation: string; activation?: string; artifact: string; compositionEpoch: string } | null
  providers: { fs: ProviderFactView; sandbox: ProviderFactView }
  protection: readonly { key: string; state: string; restriction: string; reason?: string }[]
  verified: { context: string | null; capabilityEpoch: string; enabled: readonly string[] }
  authority: { role: string; gen?: string; connected: boolean }
  ready: boolean
  diagnostics: readonly { code: string; message: string }[]
  refusal?: { code: string; message: string; missing?: readonly string[]; scope?: string; remedy?: string }
  unavailable?: string
}

function isObjectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringValue(value: unknown): value is string {
  return typeof value === 'string'
}

function isAbsolutePathLike(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/u.test(value))
}

function unknownField(raw: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(raw).find(key => !allowed.includes(key))
}

const ROOTS_VIEW_FIELDS = ['key', 'version', 'primaryRoot', 'effectiveCwd', 'sessionMode', 'mode', 'authority', 'rows', 'writableRoots', 'deniedRoots', 'protectedHome', 'limit', 'count', 'unavailable'] as const
const ROW_FIELDS = ['id', 'alias', 'access', 'state', 'reason', 'ordinal', 'path', 'aliasId', 'skillsEnabled', 'addedAt', 'effectiveAccess'] as const
const VERSION_FIELDS = ['hostRun', 'composition', 'compositionEpoch', 'capabilityEpoch', 'registration', 'gen', 'rev', 'incarnations'] as const

function parseStampView(raw: unknown, label: string): Result<Stamp> {
  if (!isObjectValue(raw)) return fail('invalid-arguments', `${label} must be an object`)
  const extra = unknownField(raw, VERSION_FIELDS)
  if (extra !== undefined) return fail('invalid-arguments', `${label} has unknown field ${extra}`)
  for (const field of VERSION_FIELDS) {
    if (field === 'incarnations') {
      if (!Array.isArray(raw[field]) || !raw[field].every(isStringValue)) return fail('invalid-arguments', `${label}.incarnations must be a string array`)
      continue
    }
    if (!isStringValue(raw[field])) return fail('invalid-arguments', `${label}.${field} must be a string`)
  }
  return ok(raw as unknown as Stamp)
}

function parseMemberState(raw: Record<string, unknown>): Result<void> {
  if (raw.state === 'withheld') {
    if (!isStringValue(raw.reason)) return fail('invalid-arguments', 'withheld rows require a reason')
    return ok(undefined)
  }
  if (raw.state === 'available' || raw.state === 'missing' || raw.state === 'redirected' || raw.state === 'invalid') {
    if (raw.reason !== undefined && !isStringValue(raw.reason)) return fail('invalid-arguments', 'row reason must be a string')
    return ok(undefined)
  }
  return fail('invalid-arguments', 'row state is invalid')
}

/** Validate one complete RootsView; malformed or cross-endpoint shapes are refused. */
export function parseRootsView(raw: unknown): Result<RootsView> {
  if (!isObjectValue(raw)) return fail('invalid-arguments', 'roots view must be an object')
  const extra = unknownField(raw, ROOTS_VIEW_FIELDS)
  if (extra !== undefined) return fail('invalid-arguments', `roots view has unknown field ${extra}`)
  if (!isObjectValue(raw.key) || !isStringValue(raw.key.store) || !isStringValue(raw.key.primarySpelling)) {
    return fail('invalid-arguments', 'roots view key is invalid')
  }
  const version = parseStampView(raw.version, 'roots view version')
  if (!version.ok) return version
  if (!isAbsolutePathLike(raw.primaryRoot)) return fail('invalid-arguments', 'primaryRoot must be absolute')
  if (!isStringValue(raw.sessionMode) || !isStringValue(raw.mode) || !isStringValue(raw.authority)) return fail('invalid-arguments', 'roots view axis fields are invalid')
  if (!Array.isArray(raw.rows) || !Array.isArray(raw.writableRoots) || !raw.writableRoots.every(isStringValue)) {
    return fail('invalid-arguments', 'roots view rows or writableRoots are invalid')
  }
  if (!Array.isArray(raw.deniedRoots) || !raw.deniedRoots.every(isStringValue)) return fail('invalid-arguments', 'deniedRoots must be a string array')
  if (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 1) return fail('invalid-arguments', 'limit must be a positive integer')
  if (typeof raw.count !== 'number' || !Number.isInteger(raw.count) || raw.count < 0) return fail('invalid-arguments', 'count must be a non-negative integer')
  for (const row of raw.rows) {
    if (!isObjectValue(row)) return fail('invalid-arguments', 'each roots row must be an object')
    const rowExtra = unknownField(row, ROW_FIELDS)
    if (rowExtra !== undefined) return fail('invalid-arguments', `roots row has unknown field ${rowExtra}`)
    if (!isStringValue(row.id) || !isStringValue(row.alias) || !isStringValue(row.access)) return fail('invalid-arguments', 'roots row identity is invalid')
    const state = parseMemberState(row)
    if (!state.ok) return state
    if (!Number.isInteger(row.ordinal) || (row.ordinal as number) < 1) return fail('invalid-arguments', 'roots row ordinal must be positive')
    if (!isAbsolutePathLike(row.path)) return fail('invalid-arguments', 'roots row path must be absolute')
    if (typeof row.skillsEnabled !== 'boolean' || !isStringValue(row.addedAt)) return fail('invalid-arguments', 'roots row metadata is invalid')
  }
  return ok(raw as unknown as RootsView)
}

/** Validate one reveal response; a roots view cannot be decoded as a reveal. */
export function parseRevealView(raw: unknown): Result<RevealView> {
  if (!isObjectValue(raw)) return fail('invalid-arguments', 'reveal view must be an object')
  const extra = unknownField(raw, ['kind', 'path', 'opened'])
  if (extra !== undefined) return fail('invalid-arguments', `reveal view has unknown field ${extra}`)
  if (raw.kind !== 'reveal' || !isAbsolutePathLike(raw.path) || typeof raw.opened !== 'boolean') {
    return fail('invalid-arguments', 'reveal view shape is invalid')
  }
  return ok(raw as unknown as RevealView)
}

/** Build a lifecycle status view without any executable Ready field. */
export function createLifecycleStatusView(input: Omit<LifecycleStatusView, 'kind'>): LifecycleStatusView {
  return {
    kind: 'lifecycle',
    desired: { ...input.desired },
    effective: input.effective,
    activation: input.activation,
    health: input.health,
    pendingRestart: input.pendingRestart,
    running: input.running === null ? null : { ...input.running },
    providers: { fs: { ...input.providers.fs }, sandbox: { ...input.providers.sandbox } },
    protection: input.protection.map(row => ({ ...row })),
    verified: { ...input.verified, enabled: [...input.verified.enabled] },
    authority: { ...input.authority },
    ready: input.ready,
    diagnostics: input.diagnostics.map(row => ({ ...row })),
    ...(input.refusal === undefined ? {} : { refusal: { ...input.refusal } }),
    ...(input.unavailable === undefined ? {} : { unavailable: input.unavailable }),
  }
}

const LIFECYCLE_FIELDS = ['kind', 'desired', 'effective', 'activation', 'health', 'pendingRestart', 'running', 'providers', 'protection', 'verified', 'authority', 'ready', 'diagnostics', 'refusal', 'unavailable'] as const

/** Validate one Host lifecycle status response; unknown fields fail closed. */
export function parseLifecycleStatusView(raw: unknown): Result<LifecycleStatusView> {
  if (!isObjectValue(raw)) return fail('invalid-arguments', 'lifecycle view must be an object')
  const extra = unknownField(raw, LIFECYCLE_FIELDS)
  if (extra !== undefined) return fail('invalid-arguments', `lifecycle view has unknown field ${extra}`)
  if (raw.kind !== 'lifecycle' || typeof raw.ready !== 'boolean' || !isStringValue(raw.activation) || !isStringValue(raw.health)) {
    return fail('invalid-arguments', 'lifecycle view shape is invalid')
  }
  if (!isObjectValue(raw.desired) || !isObjectValue(raw.providers) || !isObjectValue(raw.verified) || !isObjectValue(raw.authority)) {
    return fail('invalid-arguments', 'lifecycle view sections are invalid')
  }
  if (!Array.isArray(raw.protection) || !Array.isArray(raw.diagnostics)) return fail('invalid-arguments', 'lifecycle view arrays are invalid')
  if (raw.effective !== null && !isStringValue(raw.effective)) return fail('invalid-arguments', 'effective must be a mode or null')
  if (raw.running !== null && !isObjectValue(raw.running)) return fail('invalid-arguments', 'running must be an object or null')
  return ok(raw as unknown as LifecycleStatusView)
}
