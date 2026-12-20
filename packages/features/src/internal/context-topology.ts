/**
 * Pure model-visible workspace topology snapshot. It states only the granted
 * authorization projection and never reads or writes files.
 */

import type { Hash, Id, Mode, Platform, SessionMode, U64 } from './context-shared.ts'
import {
  DEFAULT_TOPOLOGY_CONTEXT_NAME,
  ESCALATION_OVERRIDE_NOTE,
  REGISTRY_UNAVAILABLE_NOTE,
  compareStrings,
  digestText,
  isRecord,
  isSessionMode,
  samePath,
  toolCapNames,
  withinRoot,
  type FeatureScope,
  type FeatureScopeRoot,
} from './context-shared.ts'

export type TopologyRootAccess = 'read-write' | 'read-only' | 'inherit'

export type TopologyRootSummary = Readonly<{
  id: string
  path: string
  access: TopologyRootAccess
  effective: string
  group: 'writable' | 'read-only'
}>

export type TopologySnapshot = Readonly<{
  sessionOrigin: string
  primaryRoot: string
  effectiveCwd: string
  sessionMode: SessionMode
  platform: Platform
  authority: 'available' | 'unavailable'
  roots: readonly TopologyRootSummary[]
  writableRoots: readonly string[]
  readOnlyRoots: readonly string[]
  toolCaps: readonly string[]
  toolAccessInvalid: boolean
  protectedHome?: string
  scopeIncarnation?: Id
  revision?: U64
}>

export type TopologyContextContribution = Readonly<{
  name: typeof DEFAULT_TOPOLOGY_CONTEXT_NAME
  text: string
  hash: Hash
  empty: boolean
  snapshot: TopologySnapshot
  messages: readonly never[]
}>

export type TopologyContextInput = Readonly<{
  scope?: FeatureScope
  platform?: Platform
  sessionMode?: SessionMode
  mode?: SessionMode | Mode
  primaryRoot?: string
  sessionOrigin?: string
  effectiveCwd?: string
  roots?: readonly FeatureScopeRoot[]
  toolAccess?: Readonly<Record<string, 'read-only'>>
  cappedTools?: readonly string[]
  toolAccessInvalid?: boolean
  activeTool?: string
  authority?: 'available' | 'unavailable'
  protectedHome?: string
}>

function normalizeSessionMode(input: TopologyContextInput, scope: FeatureScope | undefined): SessionMode {
  if (input.sessionMode !== undefined) return input.sessionMode
  if (isSessionMode(input.mode)) return input.mode
  if (scope !== undefined) return scope.sessionMode
  return 'workspace-write'
}

function rootAccessOf(root: FeatureScopeRoot): TopologyRootAccess {
  if (root.access === 'read-only' || root.access === 'read-write' || root.access === 'inherit') return root.access
  return 'inherit'
}

function rootIsRuntimeAvailable(root: FeatureScopeRoot): boolean {
  const record = root as unknown
  if (!isRecord(record)) return true
  const state = record['state']
  if (state === undefined) return true
  return state === 'available'
}

function resolveTopologyRoots(input: TopologyContextInput, scope: FeatureScope | undefined): readonly FeatureScopeRoot[] {
  const source = input.roots ?? scope?.roots ?? []
  const allowed = scope === undefined
    ? undefined
    : new Set(scope.roots.map(root => `${root.id}\u0000${root.path}\u0000${root.incarnation ?? ''}`))
  return source.filter(root => {
    if (!rootIsRuntimeAvailable(root)) return false
    if (root.effective === 'unavailable') return false
    if (allowed !== undefined) {
      const key = `${root.id}\u0000${root.path}\u0000${root.incarnation ?? ''}`
      if (!allowed.has(key)) {
        const sameRoot = scope!.roots.some(candidate => candidate.id === root.id && candidate.path === root.path)
        if (!sameRoot) return false
      }
    }
    return true
  })
}

function grantStatement(primaryRoot: string): string {
  return `The session origin remains the primary root (${JSON.stringify(primaryRoot)}); `
    + 'changing the working directory does not change these grants, and switching worktrees does not change them either. '
    + 'Grant changes apply to later operations and newly started processes, not to processes already running.'
}

function fullAccessEscalationStatement(): string {
  return ' An approved one-shot danger-full-access escalation lifts the read-only-root and per-tool refusals '
    + 'for that call only; it never lifts the protected-home boundary or a lost registry authority.'
}

function readTopology(input: TopologyContextInput): Readonly<{
  platform: Platform
  sessionMode: SessionMode
  primaryRoot: string
  sessionOrigin: string
  effectiveCwd: string
  roots: readonly FeatureScopeRoot[]
  cappedTools: readonly string[]
  toolAccessInvalid: boolean
  authority: 'available' | 'unavailable'
  protectedHome?: string
  scope?: FeatureScope
  scopeIncarnation?: Id
  revision?: U64
}> {
  const scope = input.scope
  const platform = input.platform ?? scope?.platform ?? 'linux'
  const sessionMode = normalizeSessionMode(input, scope)
  const primaryRoot = input.primaryRoot ?? scope?.primaryRoot ?? input.sessionOrigin ?? ''
  const sessionOrigin = input.sessionOrigin ?? input.primaryRoot ?? scope?.primaryRoot ?? ''
  const effectiveCwd = input.effectiveCwd ?? scope?.effectiveCwd ?? primaryRoot
  const roots = resolveTopologyRoots(input, scope)
  const toolAccess = input.toolAccess ?? scope?.toolAccess
  const toolAccessInvalid = input.toolAccessInvalid ?? scope?.toolAccessInvalid ?? false
  const authority = input.authority ?? scope?.authority ?? 'available'
  const protectedHome = input.protectedHome ?? scope?.protectedHome
  const cappedTools = input.cappedTools !== undefined
    ? [...input.cappedTools].filter(name => typeof name === 'string').sort(compareStrings)
    : toolCapNames(toolAccess)
  const result = {
    platform,
    sessionMode,
    primaryRoot,
    sessionOrigin,
    effectiveCwd,
    roots,
    cappedTools,
    toolAccessInvalid,
    authority,
    ...(protectedHome === undefined ? {} : { protectedHome }),
    ...(scope === undefined ? {} : { scope }),
    ...(scope === undefined ? {} : { scopeIncarnation: scope.incarnation }),
    ...(scope === undefined ? {} : { revision: scope.revision }),
  }
  return result
}

/**
 * Render the deterministic model-visible topology statement. The result is a
 * pure function of its inputs; an empty string means no topology contribution
 * and no safety note is required.
 */
export function renderTopologyContext(input: TopologyContextInput): string {
  const view = readTopology(input)
  const {
    platform, sessionMode, primaryRoot, roots, cappedTools, toolAccessInvalid, authority, protectedHome,
  } = view
  const authorityNote = authority === 'unavailable' && sessionMode !== 'read-only'
    ? REGISTRY_UNAVAILABLE_NOTE
    : ''
  const homeNote = protectedHome !== undefined && sessionMode === 'danger-full-access'
    ? `Writes under the DSH home directory at ${JSON.stringify(protectedHome)} are refused.`
    : ''
  const lead = [authorityNote, homeNote].filter(note => note !== '').join(' ')
  if (authority === 'unavailable') return lead
  if (roots.length === 0) return lead
  const prefix = lead === '' ? '' : `${lead} `
  const members = JSON.stringify(roots.map(root => root.path))
  const readOnly = roots.filter(root => rootAccessOf(root) === 'read-only').map(root => root.path)
  const capNote = cappedTools.length === 0
    ? ''
    : ` The tools ${JSON.stringify(cappedTools)} cannot write additional roots even where they are writable.`
  const grant = grantStatement(primaryRoot)

  if (sessionMode === 'read-only') {
    const writable = toolAccessInvalid
      ? []
      : roots.filter(root => rootAccessOf(root) === 'read-write').map(root => root.path)
    if (writable.length === 0) {
      return prefix
        + `Current DSH workspace roots: ${members} are additional roots of this session's workspace and are readable; `
        + `nothing is writable in read-only mode. ${grant}`
        + capNote
        + ESCALATION_OVERRIDE_NOTE
    }
    const readable = roots.filter(root => rootAccessOf(root) !== 'read-write').map(root => root.path)
    const overrideNote = readable.length > 0 || cappedTools.length > 0 || toolAccessInvalid
      ? ESCALATION_OVERRIDE_NOTE
      : ''
    let text = `Current DSH workspace roots: ${JSON.stringify(writable)} are additional roots that stay writable even in read-only mode`
    if (readable.length > 0) text += `, and ${JSON.stringify(readable)} are readable additional roots`
    return prefix + text + ` of this session's workspace; everything else is read-only. ${grant}` + capNote + overrideNote
  }

  if (sessionMode === 'danger-full-access') {
    const refused = toolAccessInvalid ? roots.map(root => root.path) : readOnly
    const refusal = refused.length > 0
      ? (toolAccessInvalid
          ? `, except writes under the additional roots ${JSON.stringify(refused)} are still refused because toolAccess is invalid.`
          : `, except writes under the explicit read-only additional roots ${JSON.stringify(refused)} are still refused.`)
      : '.'
    return prefix
      + `Current DSH workspace roots: ${members} are additional roots of this session's workspace; `
      + `danger-full-access mode has no sandbox isolation${refusal} `
      + grant
      + fullAccessEscalationStatement()
      + capNote
  }

  const writable = toolAccessInvalid
    ? []
    : roots.filter(root => rootAccessOf(root) !== 'read-only').map(root => root.path)
  const groups: string[] = []
  if (toolAccessInvalid) {
    groups.push(`${members} are readable additional roots (all additional-root writes are refused because toolAccess is invalid)`)
  }
  if (writable.length > 0) groups.push(`${JSON.stringify(writable)} are writable additional roots`)
  if (!toolAccessInvalid && readOnly.length > 0) {
    groups.push(`${JSON.stringify(readOnly)} are read-only additional roots (writes are refused)`)
  }
  let text = `Current DSH workspace roots: ${groups.join(' and ')} of this session's workspace. ${grant}`
  if (platform === 'win32' && !toolAccessInvalid) {
    text += ' Writable additional roots are enforced for shell processes by the upstream Windows ACL '
      + 'restricted-token sandbox, whose enforcement is reported as partial; reads are not confined by it.'
  }
  const overrideNote = readOnly.length > 0 || cappedTools.length > 0 || toolAccessInvalid
    ? ESCALATION_OVERRIDE_NOTE
    : ''
  return prefix + text + capNote + overrideNote
}

/** Build the structured contribution that a host can log and replay. */
export function buildTopologyContribution(input: TopologyContextInput): TopologyContextContribution {
  const view = readTopology(input)
  const text = renderTopologyContext(input)
  const effectiveRoots = view.authority === 'unavailable' ? [] : view.roots
  const roots: TopologyRootSummary[] = effectiveRoots.map(root => {
    const access = rootAccessOf(root)
    const writable = view.toolAccessInvalid
      ? false
      : view.sessionMode === 'read-only'
        ? access === 'read-write'
        : view.sessionMode === 'danger-full-access'
          ? access !== 'read-only'
          : access !== 'read-only'
    return {
      id: root.id,
      path: root.path,
      access,
      effective: (root.effective as string | undefined) ?? 'read-write',
      group: writable ? 'writable' : 'read-only',
    }
  })
  const snapshot: TopologySnapshot = {
    sessionOrigin: view.sessionOrigin,
    primaryRoot: view.primaryRoot,
    effectiveCwd: view.effectiveCwd,
    sessionMode: view.sessionMode,
    platform: view.platform,
    authority: view.authority,
    roots,
    writableRoots: roots.filter(root => root.group === 'writable').map(root => root.path),
    readOnlyRoots: roots.filter(root => root.group === 'read-only').map(root => root.path),
    toolCaps: view.cappedTools,
    toolAccessInvalid: view.toolAccessInvalid,
    ...(view.protectedHome === undefined ? {} : { protectedHome: view.protectedHome }),
    ...(view.scopeIncarnation === undefined ? {} : { scopeIncarnation: view.scopeIncarnation }),
    ...(view.revision === undefined ? {} : { revision: view.revision }),
  }
  return {
    name: DEFAULT_TOPOLOGY_CONTEXT_NAME,
    text,
    hash: digestText(text),
    empty: text === '',
    snapshot,
    messages: [],
  }
}

/** Whether the topology contribution's roots include the given path (for tests/replay). */
export function topologyContainsPath(contribution: TopologyContextContribution, path: string, platform: Platform): boolean {
  return contribution.snapshot.roots.some(root => samePath(root.path, path, platform) || withinRoot(root.path, path, platform))
}

export { compareStrings }
