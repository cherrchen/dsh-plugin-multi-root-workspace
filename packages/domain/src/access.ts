import { enhancedRemedy, type ModeRemedy } from './capabilities.ts'
import { workspaceKeyEquals } from './identity.ts'
import { isSamePath, pathRelation, validateCanonicalPath } from './geometry.ts'
import type { Access, EffectiveAccess, Id, Mode, Platform, SessionMode, WorkspaceKey } from './identity.ts'
import { reservedRootBoundary, type ClassifiedRoot } from './model.ts'

export function effectiveAccess(stored: Access, _mode: Mode, sessionMode: SessionMode): EffectiveAccess {
  if (stored === 'read-only') return 'read-only'
  if (stored === 'read-write') return 'read-write'
  if (stored === 'inherit') {
    if (sessionMode === 'read-only') return 'read-only'
    if (sessionMode === 'workspace-write') return 'read-write'
    if (sessionMode === 'danger-full-access') return 'full-access'
  }
  return 'unavailable'
}

export type EscalationGrant = Readonly<{
  kind: 'allowed-once'
  reason: string
  callId: string
  standingMode: SessionMode
}>

const ESCALATION_REASON_PREFIX = 'escalate sandbox to danger-full-access: '

export function isEscalationValid(grant: EscalationGrant, dispatchCallId: string | undefined): boolean {
  if (grant === null || typeof grant !== 'object') return false
  if (grant.kind !== 'allowed-once') return false
  if (typeof grant.reason !== 'string' || !grant.reason.startsWith(ESCALATION_REASON_PREFIX)) return false
  if (typeof grant.callId !== 'string' || grant.callId.length === 0) return false
  if (grant.callId !== dispatchCallId) return false
  return grant.standingMode === 'read-only' || grant.standingMode === 'workspace-write'
}

export function isToolCapped(
  toolAccess: Readonly<Record<string, 'read-only'>> | undefined,
  invalid: boolean,
  tool: string | undefined,
): boolean {
  if (invalid) return true
  if (toolAccess === undefined || toolAccess === null) return false
  if (tool === undefined) return Object.keys(toolAccess).length > 0
  return toolAccess[tool] === 'read-only'
}

/** Nesting only narrows: a child cap can never relax a parent cap. */
export function narrowToolCap(parent: boolean, child: boolean): boolean {
  return parent || child
}

export type WriteDenial = Readonly<{
  code: string
  contract: string
  missing: readonly string[]
  scope: 'operation' | 'root' | 'tool' | 'session' | 'host'
  requiredMode?: 'enhanced'
}>

export type WriteDecision =
  | Readonly<{ allowed: true; effective: EffectiveAccess }>
  | Readonly<{ allowed: false; effective: EffectiveAccess; denial: WriteDenial }>

export type WriteAccessInput = Readonly<{
  stored: Access
  mode: Mode
  sessionMode: SessionMode
  available: boolean
  authority: 'available' | 'unavailable'
  tool?: string
  toolAccess?: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid?: boolean
  parentCapped?: boolean
  dispatchCallId?: string
  escalation?: EscalationGrant
  modeRemedy?: ModeRemedy
  protectedHome?: boolean
}>

type DenialScope = WriteDenial['scope']

function writeDenial(
  code: string,
  contract: string,
  missing: readonly string[],
  scope: DenialScope,
  requiredMode?: 'enhanced',
): WriteDenial {
  return requiredMode === undefined
    ? { code, contract, missing, scope }
    : { code, contract, missing, scope, requiredMode }
}

function deny(effective: EffectiveAccess, denial: WriteDenial): WriteDecision {
  return { allowed: false, effective, denial }
}

function allow(effective: EffectiveAccess): WriteDecision {
  return { allowed: true, effective }
}

function validAccess(value: unknown): value is Access {
  return value === 'inherit' || value === 'read-only' || value === 'read-write'
}

/**
 * Pure write-access adjudication for one additional-root member. The order is
 * fail-closed: availability, authority, tool caps, protected home,
 * standing grant semantics. A valid one-shot full-access escalation lifts only the
 * tool-cap and stored read-only refusals.
 */
export function evaluateWriteAccess(input: WriteAccessInput): WriteDecision {
  const baseEffective = effectiveAccess(input.stored, input.mode, input.sessionMode)
  if (!input.available) {
    return deny('unavailable', writeDenial('root-unavailable', 'TGT-ROOT-REGISTRY', [], 'root'))
  }
  if (input.authority !== 'available') {
    return deny('unavailable', writeDenial('authority-unavailable', 'TGT-AUTHORITY', ['authority.live'], 'host'))
  }
  const escalationActive = input.escalation !== undefined
    && input.sessionMode === 'danger-full-access'
    && isEscalationValid(input.escalation, input.dispatchCallId)
  const toolCapped = isToolCapped(input.toolAccess, false, input.tool)
  if (input.parentCapped || input.toolAccessInvalid) {
    return deny(
      baseEffective,
      writeDenial('tool-access-capped', 'TGT-LOCAL-AUTH', ['grant.cap'], 'tool'),
    )
  }
  if (toolCapped && !escalationActive) {
    return deny(
      baseEffective,
      writeDenial('tool-access-capped', 'TGT-LOCAL-AUTH', ['grant.cap'], 'tool',
        enhancedRemedy(input.modeRemedy, ['grant.cap'])),
    )
  }
  if (input.protectedHome) {
    return deny(
      baseEffective,
      writeDenial('protected-home', 'TGT-LOCAL-AUTH', ['home.protect'], 'root',
        enhancedRemedy(input.modeRemedy, ['home.protect'])),
    )
  }
  const stored = input.stored
  if (!validAccess(stored)) return deny(baseEffective, writeDenial('read-only-root', 'TGT-LOCAL-AUTH', [], 'root'))

  if (stored === 'read-only') {
    if (!escalationActive) {
      if (input.mode === 'native' && input.sessionMode === 'danger-full-access') {
        return deny(
          baseEffective,
          writeDenial('native-contract-unsupported', 'TGT-LOCAL-AUTH', ['grant.deny'], 'root',
            enhancedRemedy(input.modeRemedy, ['grant.deny'])),
        )
      }
      return deny(baseEffective, writeDenial('read-only-root', 'TGT-LOCAL-AUTH', [], 'root'))
    }
    return allow('full-access')
  }

  if (stored === 'read-write') {
    if (input.mode === 'native' && input.sessionMode === 'read-only') {
      return deny(
        baseEffective,
        writeDenial('native-contract-unsupported', 'TGT-LOCAL-AUTH', ['grant.fixed'], 'root',
          enhancedRemedy(input.modeRemedy, ['grant.fixed'])),
      )
    }
    return allow(escalationActive && toolCapped ? 'full-access' : baseEffective)
  }

  if (input.sessionMode === 'read-only') {
    return deny(baseEffective, writeDenial('read-only-session', 'TGT-LOCAL-AUTH', [], 'root'))
  }
  return allow(escalationActive && toolCapped ? 'full-access' : baseEffective)
}

export type ScopeRow = Readonly<{
  id: Id
  incarnation?: Id
  path: string
  access: Access
  effective: EffectiveAccess
  alias?: string
  skillsEnabled?: boolean
}>

export type ScopeInput = Readonly<{
  key: WorkspaceKey
  primaryRoot: string
  classified: readonly ClassifiedRoot[]
  mode: Mode
  sessionMode: SessionMode
  authority: 'available' | 'unavailable'
  toolAccess?: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid?: boolean
  activeTool?: string
  parentCapped?: boolean
  dispatchCallId?: string
  escalation?: EscalationGrant
  protectedHome?: string
  platform?: Platform
}>

export type EffectiveScope = Readonly<{
  key: WorkspaceKey
  primaryRoot: string
  roots: readonly ScopeRow[]
  additionalRoots: readonly string[]
  writableRoots: readonly string[]
  deniedRoots: readonly string[]
  authority: 'available' | 'unavailable'
  protectedHome?: string
}>

function scopeDecision(input: ScopeInput, access: Access, standing: boolean): WriteDecision {
  return evaluateWriteAccess({
    stored: access,
    mode: input.mode,
    sessionMode: input.sessionMode,
    available: true,
    authority: 'available',
    ...(standing || input.escalation === undefined ? {} : { escalation: input.escalation }),
    ...(input.dispatchCallId === undefined ? {} : { dispatchCallId: input.dispatchCallId }),
    ...(input.activeTool === undefined ? {} : { tool: input.activeTool }),
    ...(input.toolAccess === undefined ? {} : { toolAccess: input.toolAccess }),
    ...(input.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: input.toolAccessInvalid }),
    ...(input.parentCapped === undefined ? {} : { parentCapped: input.parentCapped }),
  })
}

/**
 * Projects the classified roots into the call's effective scope. Pure: the
 * caller supplies observations already classified and trusted config values.
 */
export function projectEffectiveScope(input: ScopeInput): EffectiveScope {
  const platform = input.platform ?? 'linux'
  const keyed = input.classified.filter(row => workspaceKeyEquals(input.key, row.key))
  // Legacy rows carry no immutable Root reference: they may only deny, never grant.
  const members = keyed.filter(row => row.rootRef !== undefined)
  const availableEntries: Array<{ readonly root: ClassifiedRoot; readonly path: string; readonly access: Access }> = []
  const seenPaths: string[] = []

  if (input.authority === 'available') {
    for (const root of members) {
      if (root.state !== 'available' || !validAccess(root.access)) continue
      const path = root.canonical ?? root.recordedPath
      if (typeof path !== 'string' || path.length === 0) continue
      if (isSamePath(path, input.primaryRoot, platform)) continue
      if (seenPaths.some(seen => isSamePath(seen, path, platform))) continue
      seenPaths.push(path)
      availableEntries.push({ root, path, access: root.access })
    }
  }

  const rows: ScopeRow[] = availableEntries.map(entry => ({
    id: entry.root.id,
    ...(entry.root.incarnation === undefined ? {} : { incarnation: entry.root.incarnation }),
    path: entry.path,
    access: entry.access,
    effective: effectiveAccess(entry.access, input.mode, input.sessionMode),
    ...(typeof entry.root.alias === 'string' ? { alias: entry.root.alias } : {}),
    ...(typeof entry.root.skillsEnabled === 'boolean' ? { skillsEnabled: entry.root.skillsEnabled } : {}),
  }))

  const denied = new Set<string>()
  let standingDeny = input.authority === 'unavailable'
  for (const root of keyed) {
    const boundary = reservedRootBoundary(root)
    if (!boundary) continue
    if (root.rootRef === undefined) {
      denied.add(boundary)
      standingDeny = true
      continue
    }
    if (input.authority !== 'available' || root.state !== 'available' || !validAccess(root.access)) {
      denied.add(boundary)
      standingDeny = true
      continue
    }
    if (!scopeDecision(input, root.access, true).allowed) standingDeny = true
    if (!scopeDecision(input, root.access, false).allowed) denied.add(boundary)
  }

  let protectedHome: string | undefined
  const homeCandidate = typeof input.protectedHome === 'string'
    && input.protectedHome.length > 0
    && validateCanonicalPath(input.protectedHome, platform).ok
    ? input.protectedHome
    : undefined
  if (input.sessionMode === 'danger-full-access' && standingDeny && homeCandidate !== undefined) {
    let alreadyDenied = false
    for (const boundary of denied) {
      if (isSamePath(boundary, homeCandidate, platform)) {
        alreadyDenied = true
        break
      }
    }
    if (!alreadyDenied) denied.add(homeCandidate)
    protectedHome = homeCandidate
  }

  const writableRoots = availableEntries
    .filter(entry => scopeDecision(input, entry.access, false).allowed)
    .map(entry => entry.path)
  return {
    key: input.key,
    primaryRoot: input.primaryRoot,
    roots: rows,
    additionalRoots: rows.map(row => row.path),
    writableRoots,
    deniedRoots: [...denied],
    authority: input.authority,
    ...(protectedHome === undefined ? {} : { protectedHome }),
  }
}

/**
 * Whether this call's additional-root scope permits writing the canonical
 * path. Explicit deny boundaries win over writable grants; authority loss
 * grants nothing through this projection.
 */
export function canWriteInScope(
  scope: EffectiveScope,
  canonicalPath: string,
  platform: Platform = 'linux',
): boolean {
  if (scope.authority !== 'available') return false
  if (typeof canonicalPath !== 'string' || canonicalPath.length === 0) return false
  for (const denied of scope.deniedRoots) {
    const relation = pathRelation(canonicalPath, denied, platform)
    if (relation === 'same' || relation === 'inside') return false
  }
  for (const writable of scope.writableRoots) {
    const relation = pathRelation(canonicalPath, writable, platform)
    if (relation === 'same' || relation === 'inside') return true
  }
  return false
}
