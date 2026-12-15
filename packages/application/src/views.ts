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
