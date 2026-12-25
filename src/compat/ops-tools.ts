import { AsyncLocalStorage } from 'node:async_hooks'
import { realpathSync } from 'node:fs'
import { tmpdir as osTmpdir } from 'node:os'
import { isAbsolute as isPathAbsolute, relative as pathRelative } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { effectiveAccess, type WorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import {
  OPS_ERROR_CODES,
  opsProtectionReady,
  type OpsCompatibilityState,
  type OpsFeature,
  type OpsGuardDecision,
  type OpsGuardInput,
  type OpsProtectionState,
} from '@dsh-plugin-multi-root-workspace/features/ops'
export {
  assertOpsProtectionOwner,
  assertOpsProtectionReady,
  claimOpsProtection,
  createOpsProtectionState,
  drainOpsProtection,
  enterOpsProtection,
  leaveOpsProtection,
  opsProtectionReady,
  revokeOpsProtection,
} from '@dsh-plugin-multi-root-workspace/features/ops'
export type { OpsProtectionState } from '@dsh-plugin-multi-root-workspace/features/ops'
import type { FilesystemScope, MultiRootScopeService } from '../scope.ts'
import { productionIdentity, productionPlatform } from '../production/identity.ts'
import { getSharedOpsFeature } from '../production/ops-feature.ts'
import { rootOriginOf, rootSessionEpoch, type FeatureScope } from '../production/root-gate.ts'
import type { ToolCaller } from './tool-context.ts'
import { opsCompatibilityToken } from './ops-settings.ts'

export const OPS_TOOL_PREFIX = 'ops_'

const OPS_EXEC_RAW_NAMES = [
  'inspect_local_file', 'grep', 'glob', 'replace', 'write_file', 'edit_file', 'diff', 'stat',
  'copy', 'move', 'remove', 'read_files', 'read_table', 'read_docx', 'read_pdf',
  'batch', 'result', 'bash',
] as const

const OPS_PUBLISH_RAW_NAMES = ['discover_tools', 'load_sdk'] as const

export const OPS_EXEC_NAMES: readonly string[] = OPS_EXEC_RAW_NAMES.map(raw => OPS_TOOL_PREFIX + raw)

export type OpsToolKind = 'exec' | 'publish' | 'unknown' | 'other'

export function classifyOpsTool(name: string): OpsToolKind {
  if (typeof name !== 'string' || !name.startsWith(OPS_TOOL_PREFIX)) return 'other'
  const raw = name.slice(OPS_TOOL_PREFIX.length)
  if ((OPS_EXEC_RAW_NAMES as readonly string[]).includes(raw)) return 'exec'
  if ((OPS_PUBLISH_RAW_NAMES as readonly string[]).includes(raw)) return 'publish'
  return 'unknown'
}

// A synchronous handoff from the enforcing spawn wrapper to the scope-owned
// guard. It cannot be saved as argv or inherited by a later asynchronous task.
const spawnPermit = new AsyncLocalStorage<{ state: OpsProtectionState; active: boolean }>()

export function withOpsSpawnPermit<T>(state: OpsProtectionState, body: () => T): T {
  const permit = { state, active: true }
  try { return spawnPermit.run(permit, body) } finally { permit.active = false }
}

export function opsSpawnPermitted(state: OpsProtectionState): boolean {
  const permit = spawnPermit.getStore()
  return permit?.state === state && permit.active
}

const OPS_RESULT_CACHE_LEAF = /^dsh-ops-results-[0-9a-f]{64}$/u

function cacheRefusal(detail: string): Error {
  return new Error(`multi-root workspace: ${detail}; refusing to prepare the OPS execution`)
}

function containsPath(root: string, path: string): boolean {
  if (root === path) return true
  const rel = pathRelative(root, path)
  return rel !== '' && !rel.startsWith('..') && !isPathAbsolute(rel)
}

export function assertOpsPosixCacheAdmission(deniedRoots: readonly string[]): void {
  let canonicalTmp: string
  try {
    canonicalTmp = realpathSync.native(osTmpdir())
  } catch (error) {
    throw cacheRefusal(`the canonical temporary directory cannot be resolved (${(error as Error).message})`)
  }
  if (!isPathAbsolute(canonicalTmp)) throw cacheRefusal('the canonical temporary directory is not absolute')
  const rawTmp = osTmpdir()
  const spellings = new Set<string>()
  for (const root of deniedRoots) {
    if (root === '') continue
    spellings.add(root)
    try { spellings.add(realpathSync.native(root)) } catch {}
    if (containsPath(rawTmp, root) || root === rawTmp) {
      const rel = pathRelative(rawTmp, root)
      spellings.add(rel === '' ? canonicalTmp : canonicalTmp + '/' + rel)
    }
  }
  for (const deny of spellings) {
    if (containsPath(deny, canonicalTmp)) {
      throw cacheRefusal(`a deny boundary ${JSON.stringify(deny)} covers the temporary directory`)
    }
    const rel = pathRelative(canonicalTmp, deny)
    if (rel === '' || rel.startsWith('..') || isPathAbsolute(rel)) continue
    const first = rel.split('/')[0]
    if (first !== undefined && OPS_RESULT_CACHE_LEAF.test(first)) {
      throw cacheRefusal(`a deny boundary ${JSON.stringify(deny)} overlaps the OPS result cache`)
    }
  }
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** The shared package OpsFeature and its projection for this root Context. */
export interface RootOpsFeatureAccess {
  readonly feature: OpsFeature
  readonly status: OpsCompatibilityState
}

/**
 * Resolve the one shared package OpsFeature for this root Context.
 *
 * Returns undefined when the Settings-facing root service is absent, preserving
 * the existing "no compatibility gate" behavior for bare compositions. The
 * service getter remains the single settings-sync point, so reading the token
 * refreshes the package feature before its projection is used.
 */
export function rootOpsFeature(ctx: Context): RootOpsFeatureAccess | undefined {
  if (ctx.get('multiRootOpsCompatibility') === undefined) return undefined
  void opsCompatibilityToken(ctx)
  const feature = getSharedOpsFeature(ctx).feature
  return { feature, status: feature.status() }
}

function opsFeatureScope(
  ctx: Context,
  scope: FilesystemScope,
  policy: SandboxExecutionPolicy,
  sessionId: string,
  epoch: FeatureScope['sessionEpoch'],
): FeatureScope {
  const identity = productionIdentity(ctx)
  const session = sessionId as unknown as FeatureScope['session']
  const origin = { session, epoch, hostRun: identity.hostRun }
  const roots = scope.roots.map(root => ({
    id: root.id as unknown as FeatureScope['roots'][number]['id'],
    path: root.path,
    access: root.access,
    effective: effectiveAccess(root.access, 'native', policy.mode),
    ...(root.alias === undefined ? {} : { alias: root.alias }),
  }))
  const registered = roots.map(root => ({
    id: root.id,
    path: root.path,
    state: 'available' as const,
    access: root.access,
  }))
  return {
    origin,
    session,
    sessionEpoch: origin.epoch,
    hostRun: identity.hostRun,
    key: { store: identity.store, primarySpelling: scope.primaryRoot } as WorkspaceKey,
    primaryRoot: scope.primaryRoot,
    effectiveCwd: scope.primaryRoot,
    platform: productionPlatform(),
    mode: 'native',
    sessionMode: policy.mode,
    authority: scope.authority,
    revision: '0' as unknown as FeatureScope['revision'],
    incarnation: identity.hostRun as unknown as FeatureScope['incarnation'],
    roots,
    registered,
    writableRoots: [...scope.writableRoots],
    deniedRoots: [...scope.deniedRoots],
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
  }
}

function isBackgroundBash(exec: ToolCaller): boolean {
  return exec.name === `${OPS_TOOL_PREFIX}bash`
    && object(exec.arguments)
    && exec.arguments.run_in_background === true
}

/** Fixed facts used to translate package guard decisions to root messages. */
export interface RootOpsGuardFacts {
  readonly name: string
  readonly mode: SandboxExecutionPolicy['mode']
  readonly kind: OpsToolKind
  readonly background: boolean
}

export function rootOpsGuardFacts(exec: ToolCaller, policy: SandboxExecutionPolicy): RootOpsGuardFacts {
  return {
    name: exec.name,
    mode: policy.mode,
    kind: classifyOpsTool(exec.name),
    background: isBackgroundBash(exec),
  }
}

/**
 * Translate one root scope/policy projection into the package OpsGuardInput.
 *
 * The root preview/resolved scope is already the authoritative boundary set
 * (including tool caps folded into deniedRoots), so no second cap projection is
 * invented here. Root's conservative background subset applies only while a
 * deny boundary exists; that translation is reflected in the input.
 */
export function rootOpsGuardInput(
  ctx: Context,
  scope: FilesystemScope,
  policy: SandboxExecutionPolicy,
  exec: ToolCaller,
  protectionReady: boolean,
): OpsGuardInput | undefined {
  const session = exec.agent?.session
  if (session === undefined) return undefined
  const sessionId = String(session.id ?? policy.sessionId ?? 'session')
  const store = ctx.get('sessions' as never) as { get?(id: string): unknown } | undefined
  const current = store?.get ? rootOriginOf(ctx, sessionId) : undefined
  const epoch = rootSessionEpoch(session)
  if (current !== undefined && (!current.ok || current.value.epoch !== epoch)) return undefined
  const featureScope = opsFeatureScope(ctx, scope, policy, sessionId, epoch || sessionId as FeatureScope['sessionEpoch'])
  const kind = classifyOpsTool(exec.name)
  return {
    trustedDispatch: true,
    operation: exec.name,
    tool: exec.name,
    kind: kind === 'unknown' ? 'unknown' : 'exec',
    origin: featureScope.origin,
    scope: featureScope,
    ...(typeof exec.callId === 'string' && exec.callId.length > 0 ? { callId: exec.callId } : {}),
    protectionReady,
    capabilityProven: true,
    ...(isBackgroundBash(exec) && scope.deniedRoots.length > 0 ? { backgroundBash: true } : {}),
  }
}

export function opsBarrierDenialMessage(decision: OpsGuardDecision, facts: RootOpsGuardFacts): string {
  switch (decision.code) {
    case OPS_ERROR_CODES.authorityUnavailable:
      return `the multi-root registry authority is unavailable; the OPS call ${JSON.stringify(facts.name)} is refused before dispatch`
    case OPS_ERROR_CODES.denyBoundary:
      return `the OPS call ${JSON.stringify(facts.name)} is refused in ${facts.mode}: private preparation and worker write boundaries cannot be proven without OPS integration`
    case OPS_ERROR_CODES.capabilityUnproven:
      if (facts.kind === 'unknown') return `the unrecognized OPS capability ${JSON.stringify(facts.name)} is refused while write boundaries apply`
      if (facts.background) return 'run_in_background is refused while danger-full-access write boundaries apply'
      return `the OPS capability ${JSON.stringify(facts.name)} cannot be proven while write boundaries apply`
    case OPS_ERROR_CODES.protectionUnavailable:
      return `the OPS execution protection is not installed; the call ${JSON.stringify(facts.name)} is refused`
    case OPS_ERROR_CODES.disabled:
      return `the OPS compatibility adapter is closed; the OPS call ${JSON.stringify(facts.name)} is refused`
    default:
      return `the OPS call ${JSON.stringify(facts.name)} is refused${decision.message === undefined ? '' : `: ${decision.message}`}`
  }
}

export function opsDispatchDenialMessage(decision: OpsGuardDecision, facts: RootOpsGuardFacts): string {
  switch (decision.code) {
    case OPS_ERROR_CODES.authorityUnavailable:
      return 'multi-root workspace: the registry authority is unavailable; refusing the OPS execution'
    case OPS_ERROR_CODES.denyBoundary:
      return `multi-root workspace: the OPS execution is refused in ${facts.mode}: private preparation and worker write boundaries cannot be proven without OPS integration`
    case OPS_ERROR_CODES.capabilityUnproven:
      if (facts.kind === 'unknown') return `multi-root workspace: the unrecognized OPS capability ${JSON.stringify(facts.name)} is refused while write boundaries apply`
      if (facts.background) return 'multi-root workspace: run_in_background is refused while danger-full-access write boundaries apply'
      return 'multi-root workspace: the OPS capability cannot be proven while write boundaries apply'
    case OPS_ERROR_CODES.protectionUnavailable:
      return 'multi-root workspace: the OPS execution protection is not installed on this scope'
    case OPS_ERROR_CODES.disabled:
      return 'multi-root workspace: the OPS compatibility adapter is closed; refusing the OPS execution'
    default:
      return `multi-root workspace: ${decision.message ?? 'the OPS execution is refused'}`
  }
}

export function opsDispatchBarrier(ctx: Context, scope: MultiRootScopeService, exec: ToolCaller): string | undefined {
  const kind = classifyOpsTool(exec.name)
  if (kind === 'other' || kind === 'publish') return undefined
  const access = rootOpsFeature(ctx)
  if (access === undefined) return undefined
  if (access.status.closed) {
    const decision = access.feature.guardBeforeBody({ trustedDispatch: true })
    return opsBarrierDenialMessage(decision, { name: exec.name, mode: 'read-only', kind, background: false })
  }
  if (!access.status.enabled) return undefined
  if (ctx.get('multiRootCompat') === undefined || ctx.get('multiRootProviders') === undefined) return undefined
  const session = exec.agent?.session
  const policyService = ctx.get('sandboxPolicy')
  let policy: SandboxExecutionPolicy | undefined
  if (session !== undefined && policyService !== undefined) {
    try { policy = policyService.resolve({ session }) } catch { policy = undefined }
  }
  if (policy === undefined) {
    return `the OPS tool ${JSON.stringify(exec.name)} cannot be confirmed against a trusted session and policy`
  }
  const preview = scope.previewForTool(policy, exec.name)
  const input = rootOpsGuardInput(ctx, preview, policy, exec, opsProtectionReady(scope.opsProtection))
  if (input === undefined) {
    return `the OPS tool ${JSON.stringify(exec.name)} cannot be confirmed against a trusted session and policy`
  }
  const decision = access.feature.guardBeforeBody(input)
  if (decision.allowed) return undefined
  return opsBarrierDenialMessage(decision, rootOpsGuardFacts(exec, policy))
}
