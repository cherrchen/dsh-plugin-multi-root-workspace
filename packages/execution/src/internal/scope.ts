/**
 * Frozen per-operation execution scope. Domain owns the access adjudication;
 * this module adds only the execution-facing projection (sandbox mode,
 * platform, tool-cap/approval facts) and the path-location checks every
 * Provider shares. No second authorization source is created here: the
 * Authority Admission remains the only positive grant for additional roots.
 */

import { tmpdir } from 'node:os'
import type {
  Access,
  ClassifiedRoot,
  EffectiveScope,
  EscalationGrant,
  Mode,
  Platform,
  ScopeInput,
  ScopeRow,
  SessionMode,
  WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import {
  canWriteInScope,
  isEscalationValid,
  isPathUnder,
  isSamePath,
  isToolCapped,
  pathRelation,
  projectEffectiveScope,
} from '@dsh-plugin-multi-root-workspace/domain'
import { fail, ok, type Admission, type Invocation, type Relative, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalPath } from './path.ts'

export type ExecutionScope = EffectiveScope & Readonly<{
  mode: Mode
  sessionMode: SessionMode
  platform: Platform
  toolAccess?: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid?: boolean
  activeTool?: string
  parentCapped?: boolean
  dispatchCallId?: string
  escalation?: EscalationGrant
  /** Platform-owned temp roots for workspace-write parity (upstream accepts them). */
  tempRoots?: readonly string[]
}>

export type ExecutionScopeInput = ScopeInput & Readonly<{
  mode: Mode
  sessionMode: SessionMode
  platform?: Platform
}>

export type ScopeResolver = (input: {
  readonly invocation: Invocation
  readonly admission: Admission
}) => Result<ExecutionScope>

function defaultPlatform(): Platform {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

function platformTempRoots(platform: Platform): readonly string[] {
  if (platform === 'win32') {
    const roots = [process.env.TEMP, process.env.TMP, tmpdir()].filter((value): value is string => typeof value === 'string' && value.length > 0)
    return [...new Set(roots.map(canonicalPath))]
  }
  return [...new Set(['/tmp', tmpdir()].map(canonicalPath))]
}

/** Project a domain EffectiveScope into the immutable execution snapshot. */
export function projectExecutionScope(input: ExecutionScopeInput): ExecutionScope {
  const platform = input.platform ?? defaultPlatform()
  const projected = projectEffectiveScope({ ...input, platform })
  const scope: ExecutionScope = {
    ...projected,
    mode: input.mode,
    sessionMode: input.sessionMode,
    platform,
    ...(input.toolAccess === undefined ? {} : { toolAccess: { ...input.toolAccess } }),
    ...(input.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: input.toolAccessInvalid }),
    ...(input.activeTool === undefined ? {} : { activeTool: input.activeTool }),
    ...(input.parentCapped === undefined ? {} : { parentCapped: input.parentCapped }),
    ...(input.dispatchCallId === undefined ? {} : { dispatchCallId: input.dispatchCallId }),
    ...(input.escalation === undefined ? {} : { escalation: input.escalation }),
    tempRoots: platformTempRoots(platform),
  }
  return freezeExecutionScope(scope)
}

/** Deep-freeze a scope snapshot; callers can never mutate an admitted frame. */
export function freezeExecutionScope(scope: ExecutionScope): ExecutionScope {
  const frozen = Object.freeze({
    ...scope,
    roots: Object.freeze(scope.roots.map(row => Object.freeze({ ...row }))),
    additionalRoots: Object.freeze([...scope.additionalRoots]),
    writableRoots: Object.freeze([...scope.writableRoots]),
    deniedRoots: Object.freeze([...scope.deniedRoots]),
    ...(scope.tempRoots === undefined ? {} : { tempRoots: Object.freeze([...scope.tempRoots]) }),
    ...(scope.toolAccess === undefined ? {} : { toolAccess: Object.freeze({ ...scope.toolAccess }) }),
    ...(scope.escalation === undefined ? {} : { escalation: Object.freeze({ ...scope.escalation }) }),
  })
  return frozen as ExecutionScope
}

/** Build an explicit execution scope for tests or trusted Host projections. */
export function createExecutionScope(input: {
  key: WorkspaceKey
  primaryRoot: string
  roots: readonly ScopeRow[]
  writableRoots: readonly string[]
  deniedRoots: readonly string[]
  authority: 'available' | 'unavailable'
  mode: Mode
  sessionMode: SessionMode
  platform?: Platform
  protectedHome?: string
  toolAccess?: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid?: boolean
  activeTool?: string
  parentCapped?: boolean
  dispatchCallId?: string
  escalation?: EscalationGrant
  tempRoots?: readonly string[]
}): ExecutionScope {
  const platform = input.platform ?? defaultPlatform()
  return freezeExecutionScope({
    key: input.key,
    primaryRoot: input.primaryRoot,
    roots: input.roots,
    additionalRoots: input.roots.map(root => root.path),
    writableRoots: input.writableRoots,
    deniedRoots: input.deniedRoots,
    authority: input.authority,
    mode: input.mode,
    sessionMode: input.sessionMode,
    platform,
    ...(input.protectedHome === undefined ? {} : { protectedHome: input.protectedHome }),
    ...(input.toolAccess === undefined ? {} : { toolAccess: input.toolAccess }),
    ...(input.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: input.toolAccessInvalid }),
    ...(input.activeTool === undefined ? {} : { activeTool: input.activeTool }),
    ...(input.parentCapped === undefined ? {} : { parentCapped: input.parentCapped }),
    ...(input.dispatchCallId === undefined ? {} : { dispatchCallId: input.dispatchCallId }),
    ...(input.escalation === undefined ? {} : { escalation: input.escalation }),
    tempRoots: input.tempRoots ?? platformTempRoots(platform),
  })
}

export type TargetLocation =
  | { kind: 'denied'; boundary: string; reason: 'denied-root' | 'protected-home' }
  | { kind: 'member'; root: ScopeRow }
  | { kind: 'primary'; root: string }
  | { kind: 'temp'; root: string }
  | { kind: 'outside' }

function sameOrUnder(candidate: string, root: string, platform: Platform): boolean {
  return isPathUnder(candidate, root, platform)
}

/** Locate one fresh canonical target against the frozen scope. */
export function locateTarget(scope: ExecutionScope, target: string): TargetLocation {
  if (scope.protectedHome !== undefined && pathRelation(target, scope.protectedHome, scope.platform) !== 'disjoint') {
    return { kind: 'denied', boundary: scope.protectedHome, reason: 'protected-home' }
  }
  for (const boundary of scope.deniedRoots) {
    if (pathRelation(target, boundary, scope.platform) !== 'disjoint') {
      return { kind: 'denied', boundary, reason: 'denied-root' }
    }
  }
  for (const root of scope.roots) {
    if (sameOrUnder(target, root.path, scope.platform)) return { kind: 'member', root }
  }
  if (sameOrUnder(target, scope.primaryRoot, scope.platform)) return { kind: 'primary', root: scope.primaryRoot }
  for (const temp of scope.tempRoots ?? []) {
    if (sameOrUnder(target, temp, scope.platform)) return { kind: 'temp', root: temp }
  }
  return { kind: 'outside' }
}

function deniedCode(scope: ExecutionScope, location: Extract<TargetLocation, { kind: 'denied' }>): string {
  if (location.reason === 'protected-home') return 'protected-home'
  if (scope.authority === 'unavailable') return 'authority-unavailable'
  const root = scope.roots.find(row => isSamePath(row.path, location.boundary, scope.platform))
  if (root === undefined) return 'read-only-root'
  const effective = root.effective
  if (effective === 'read-only') return scope.mode === 'native' && scope.sessionMode === 'danger-full-access'
    ? 'native-contract-unsupported'
    : 'read-only-root'
  return 'tool-access-capped'
}

function deniedMessage(scope: ExecutionScope, target: string, location: Extract<TargetLocation, { kind: 'denied' }>): string {
  if (location.reason === 'protected-home') {
    return `cannot write "${target}": ${location.boundary} is the protected DSH home directory`
  }
  const root = scope.roots.find(row => isSamePath(row.path, location.boundary, scope.platform))
  if (root === undefined) return `cannot write "${target}": ${location.boundary} is not writable`
  if (root.access === 'read-only') return `cannot write "${target}": ${location.boundary} is a read-only additional root`
  return `cannot write "${target}": ${location.boundary} is an additional root this call may not write`
}

function admissionRightFor(admission: Admission | undefined, member: ScopeRow['id'], access: 'read' | 'write'): boolean {
  if (admission === undefined) return true
  return admission.rights.some(right => right.target.member === member
    && (access === 'read' ? right.access === 'read' || right.access === 'write' : right.access === 'write'))
}

function matchesRelative(
  relative: Relative,
  target: string,
  root: string,
  platform: Platform,
  scope: ExecutionScope,
  allowAncestor: boolean,
): boolean {
  if (relative.member === '' || relative.components.length === 0) return true
  const segments = target.startsWith(root)
    ? target.slice(root.length).split(platform === 'win32' ? /[\\/]+/u : /\/+/u).filter(Boolean)
    : []
  const comparable = (value: string): string => platform === 'win32' ? value.toLowerCase() : value
  if (segments.length < relative.components.length) {
    if (!allowAncestor || segments.length === 0) return false
    return segments.every((segment, index) => comparable(segment) === comparable(relative.components[index]!))
  }
  return relative.components.every((component, index) => comparable(segments[index]!) === comparable(component))
    || (relative.components.length === 0 && isSamePath(target, root, platform))
}

function admittedForTarget(
  scope: ExecutionScope,
  target: string,
  admission: Admission | undefined,
  access: 'read' | 'write',
  member: ScopeRow['id'],
  allowAncestor: boolean,
): boolean {
  if (admission === undefined) return true
  const rights = admission.rights.filter(right => right.target.member === member
    && (access === 'read' ? true : right.access === 'write'))
  if (rights.length === 0) return false
  const root = scope.roots.find(row => row.id === member)
  if (root === undefined) return false
  return rights.some(right => matchesRelative(right.target, target, root.path, scope.platform, scope, allowAncestor))
}

export type WriteAuthorizationInput = Readonly<{
  scope: ExecutionScope
  canonicalTarget: string
  admission?: Admission
  /** Member root selected by the caller when the target is inside a member. */
  member?: ScopeRow['id']
  /** Elevated approval valid only for this dispatch. */
  dispatchCallId?: string
  /** Internal parent-directory creation covered by an admitted descendant path. */
  allowAncestorForParentCreation?: boolean
}>

export type AuthorizedTarget = Readonly<{
  location: TargetLocation
  writable: true
}>

/**
 * Decide whether one fresh canonical target may be written under this frozen
 * scope and, when supplied, the matching Authority admission. Denied
 * boundaries win over every writable mode.
 */
export function authorizeWritePath(input: WriteAuthorizationInput): Result<AuthorizedTarget> {
  const { scope, canonicalTarget, admission } = input
  const location = locateTarget(scope, canonicalTarget)
  if (location.kind === 'denied') {
    const code = deniedCode(scope, location)
    return fail(code, deniedMessage(scope, canonicalTarget, location), {
      contract: code === 'protected-home' ? 'TGT-LOCAL-AUTH' : 'TGT-LOCAL-AUTH',
      missing: code === 'protected-home' ? ['home.protect'] : code === 'tool-access-capped' ? ['grant.cap'] : ['grant.deny'],
      scope: location.reason === 'protected-home' ? 'root' : 'root',
    })
  }
  if (scope.authority === 'unavailable') {
    // An unavailable registry may hide read-only roots: only the primary root
    // remains writable under writable modes, and never under read-only.
    if (scope.sessionMode === 'read-only' || location.kind !== 'primary') {
      return fail('authority-unavailable', `cannot write "${canonicalTarget}": the registry authority is unavailable`, {
        contract: 'TGT-AUTHORITY',
        missing: ['authority.live'],
        scope: 'host',
      })
    }
    return ok({ location, writable: true })
  }
  // One-shot escalation lifts only read-only-root and tool-cap refusals for
  // the exact dispatch; it never lifts protected home or lost authority.
  const escalationActive = scope.escalation !== undefined
    && isEscalationValid(scope.escalation, input.dispatchCallId ?? scope.dispatchCallId)
  const effectiveSession: SessionMode = escalationActive ? 'danger-full-access' : scope.sessionMode
  if (scope.mode === 'native' && effectiveSession === 'danger-full-access') {
    // Native Full cannot subtract an explicit read-only boundary.
    if (location.kind === 'member') {
      const root = location.root
      const denied = root.effective === 'read-only' || root.access === 'read-only' || isToolCapped(scope.toolAccess, scope.toolAccessInvalid === true, scope.activeTool)
      if (denied && !escalationActive) {
        return fail('native-contract-unsupported', `cannot write "${canonicalTarget}": Native Full cannot enforce an additional-root write boundary`, {
          contract: 'TGT-LOCAL-AUTH',
          missing: ['grant.deny'],
          scope: 'root',
        })
      }
    }
  }
  if (scope.mode === 'enhanced' && location.kind === 'member') {
    if (scope.sessionMode === 'read-only' && location.root.access !== 'read-write' && !escalationActive) {
      return fail('read-only-session', `cannot write "${canonicalTarget}": the session is read-only`, {
        contract: 'TGT-LOCAL-AUTH',
        missing: ['grant.fixed'],
        scope: 'session',
      })
    }
  }
  const memberId = input.member ?? (location.kind === 'member' ? location.root.id : undefined)
  switch (location.kind) {
    case 'member': {
      if (!scope.writableRoots.includes(location.root.path)) {
        const rootEffective = location.root.effective
        const code = rootEffective === 'read-only' ? 'read-only-root' : 'tool-access-capped'
        return fail(code, `cannot write "${canonicalTarget}": ${location.root.path} is not in this call's writable set`, {
          contract: 'TGT-LOCAL-AUTH',
          missing: code === 'tool-access-capped' ? ['grant.cap'] : ['grant.deny'],
          scope: 'root',
        })
      }
      if (!admissionRightFor(admission, location.root.id, 'write')
        || (admission !== undefined && !admittedForTarget(
          scope,
          canonicalTarget,
          admission,
          'write',
          location.root.id,
          input.allowAncestorForParentCreation === true,
        ))) {
        return fail('admission-denied', `cannot write "${canonicalTarget}": the Authority admission does not grant this member`, {
          contract: 'TGT-AUTHORITY',
          missing: ['admission.ordered'],
          scope: 'operation',
        })
      }
      if (memberId !== undefined && memberId !== location.root.id) {
        return fail('stale-authorization', `cannot write "${canonicalTarget}": the target member changed`, {
          contract: 'TGT-AUTHORITY',
          missing: ['dispatch.bound'],
          scope: 'operation',
        })
      }
      return ok({ location, writable: true })
    }
    case 'primary': {
      if (effectiveSession === 'read-only') {
        return fail('read-only-session', `cannot write "${canonicalTarget}": file access denied under read-only mode`, {
          contract: 'TGT-LOCAL-AUTH',
          missing: ['grant.fixed'],
          scope: 'session',
        })
      }
      if (!canWriteInScope(scope, canonicalTarget, scope.platform) && effectiveSession !== 'danger-full-access') {
        // The primary root is implicitly writable in workspace-write mode even
        // when no additional roots are registered.
        const allowedPrimary = scope.sessionMode === 'workspace-write' || scope.sessionMode === 'danger-full-access'
        if (!allowedPrimary) {
          return fail('read-only-session', `cannot write "${canonicalTarget}": file access denied under ${scope.sessionMode} mode`, {
            contract: 'TGT-LOCAL-AUTH',
            missing: ['grant.fixed'],
            scope: 'session',
          })
        }
      }
      if (scope.mode === 'enhanced' && scope.sessionMode === 'read-only') {
        return fail('read-only-session', `cannot write "${canonicalTarget}": file access denied under read-only mode`, {
          contract: 'TGT-LOCAL-AUTH',
          missing: ['grant.fixed'],
          scope: 'session',
        })
      }
      return ok({ location, writable: true })
    }
    case 'temp': {
      if (scope.sessionMode !== 'workspace-write') {
        return fail('read-only-session', `cannot write "${canonicalTarget}": file access denied under ${scope.sessionMode} mode`, {
          contract: 'TGT-LOCAL-AUTH',
          missing: ['grant.fixed'],
          scope: 'operation',
        })
      }
      return ok({ location, writable: true })
    }
    case 'outside': {
      if (effectiveSession !== 'danger-full-access') {
        return fail('FS_SANDBOX_DENIED', `cannot write "${canonicalTarget}": file access denied under ${effectiveSession} mode`, {
          contract: 'TGT-LOCAL-AUTH',
          missing: ['grant.deny'],
          scope: 'operation',
        })
      }
      // Explicit deny boundaries were already checked above; every non-denied
      // path remains ambient-native behavior under Full access.
      return ok({ location, writable: true })
    }
  }
}

/** Ensure an admission's stamps and rights refer to the invocation it approves. */
export function assertAdmissionMatches(invocation: Invocation, admission: Admission): Result<true> {
  if (admission.call !== invocation.call) {
    return fail('stale-authorization', 'the admission belongs to another call', {
      contract: 'TGT-AUTHORITY',
      missing: ['dispatch.bound'],
      scope: 'operation',
    })
  }
  return ok(true)
}

export function targetMember(relative: Relative): Relative['member'] {
  return relative.member
}

export function classifiedRootsOf(scope: ExecutionScope): readonly ClassifiedRoot[] {
  return scope.roots.map(root => ({
    key: scope.key,
    id: root.id,
    ...(root.incarnation === undefined ? {} : { incarnation: root.incarnation }),
    path: root.path,
    canonical: root.path,
    recordedPath: root.path,
    access: root.access,
    state: 'available',
    position: 0,
  } as unknown as ClassifiedRoot))
}

export { isToolCapped }
export type { Access }
