/** Read-only Auto Review context builder with monotonic fingerprint and fixed failures. */

import type { Mode, SessionMode } from '@dsh-plugin-multi-root-workspace/domain'
import type { Budget, Denial, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  checkBudget,
  defaultNowMonoMs,
  digestText,
  digestValue,
  isNonEmptyText,
  isRecord,
  sameOrigin,
  utf8ByteLength,
  withinRoot,
  type FeatureGate,
  type FeatureScope,
  type Hash,
  type Id,
  type Platform,
} from './contracts.ts'
import { AUTO_REVIEW_ERROR_CODES } from './review-release.ts'
import { reviewIsAbsolute } from './review-paths.ts'

export const AUTO_REVIEW_CONTEXT_MAX_BYTES = 65536

export type ReviewSessionHeader = Readonly<{ cwd: string }>
export type ReviewSessionRef = Readonly<{ header?: ReviewSessionHeader | null | undefined }>
export type ReviewPolicy = Readonly<{ mode: SessionMode }>

export type ReviewInstructionChain = 'top-level' | 'active-chain' | 'pending-target' | 'effective-cwd'

const INSTRUCTION_CHAINS: readonly ReviewInstructionChain[] = [
  'top-level',
  'active-chain',
  'pending-target',
  'effective-cwd',
]

export type ReviewInstructionSource = Readonly<{
  path: string
  text: string
  digest?: string | undefined
  root?: string | undefined
  relativeDirectory?: string | undefined
  chain?: ReviewInstructionChain | undefined
}>

export type ReviewInstructionConstraint = Readonly<{
  root: string
  path: string
  relativeDirectory: string
  digest: string
  text: string
  chain: ReviewInstructionChain
}>

export type ReviewInstructionQuery = Readonly<{
  origin: OriginRef
  sessionOrigin: string
  effectiveCwd: string
  activeChain: readonly string[]
  pendingTargets: readonly string[]
  chains: readonly ReviewInstructionChain[]
  budget: Budget
  opsToken: string
  opsEpoch?: string | undefined
  nowMonoMs: () => number
}>

/** Read-only instruction probe. Implementations must not touch main Agent delivery state. */
export interface ReviewInstructionPort {
  snapshot(query: ReviewInstructionQuery): Promise<Result<readonly ReviewInstructionSource[]>>
}

/** Registry view/refresh port. `refresh` always runs before the context view read. */
export interface ReviewRegistryPort {
  refresh(originKey: string, budget: Budget): Promise<Result<unknown>>
  view(originKey: string, budget: Budget): Promise<Result<FeatureScope>>
}

export type ReviewEnvironmentProjection = Readonly<{
  sessionOrigin: string
  effectiveCwd: string
  sandboxMode: SessionMode
  registryAuthority: 'available' | 'unavailable'
  roots: readonly Readonly<{
    path: string
    access: string
    effectiveWritable: boolean
  }>[]
  writableRoots: readonly string[]
  deniedRoots: readonly string[]
  protectedHome?: string
  ambientWrites: boolean
  readConfinement: false
  primaryRootWritable: boolean
  writeBoundary: string
  grantsWrites?: false
  platform?: Platform
}>

export type ReviewContextSnapshot = Readonly<{
  schemaVersion: 1
  environment: ReviewEnvironmentProjection
  instructionProvenanceRoots: readonly string[]
  constraints: readonly ReviewInstructionConstraint[]
  completeness: 'complete'
  fingerprint: Hash
  opsToken: string
  opsEpoch?: string
  effectiveCwd: string
  sessionOrigin: string
  sessionId: Id
  sessionEpoch: Id
  nativeInstructionFingerprint: string
}>

export type ReviewContextBuildFailure = Denial & Readonly<{
  retryable: boolean
  failure: true
}>

/*
 * Holding a Session object is not proof that the live Session store still has
 * it; this build deliberately does not query live-store membership (INV-REVIEW-007).
 */
export type ReviewContextBuildInput = Readonly<{
  origin: OriginRef
  sessionId: Id
  sessionEpoch: Id
  agent?: unknown
  session?: ReviewSessionRef | null | undefined
  effectiveCwd?: string | undefined
  mode: Mode
  sessionMode: SessionMode
  policy?: ReviewPolicy | null | undefined
  environmentKind: string
  opsToken: string
  opsEpoch?: string | undefined
  readOpsToken?: (() => string) | undefined
  readOpsEpoch?: (() => string | undefined) | undefined
  registry: ReviewRegistryPort
  budget: Budget
  nowMonoMs?: (() => number) | undefined
  maxBytes?: number | undefined
  gate: FeatureGate
  instructionSource: ReviewInstructionPort
  nativeInstructionFingerprint?: string | undefined
  nativeInstructionProvenance?: readonly string[] | undefined
  activeChain?: readonly string[] | undefined
  pendingTargets?: readonly string[] | undefined
}>

function failure<T>(code: string, message: string, retryable = false): Result<T> {
  const error: ReviewContextBuildFailure = {
    code,
    message,
    retryable,
    failure: true,
  }
  return { ok: false, error }
}

function isSessionMode(value: unknown): value is SessionMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

function hasAbsoluteSpelling(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path)
}

function mapBudget<T>(denial: Denial): Result<T> {
  if (denial.code === 'cancelled') {
    return failure(AUTO_REVIEW_ERROR_CODES.cancelled, 'review-context/cancelled: the context build was cancelled', true)
  }
  return failure(AUTO_REVIEW_ERROR_CODES.budgetExceeded, 'review-context/budget-exceeded: the context build budget elapsed', true)
}

function mapPortFailure<T>(code: string, denial: Denial, what: string): Result<T> {
  if (denial.code === 'cancelled' || denial.code === 'timeout') return mapBudget(denial)
  return failure(code, `${code}: ${what} failed (${denial.code}: ${denial.message})`, true)
}

function writeBoundaryFor(authority: FeatureScope['authority'], mode: SessionMode): string {
  if (authority === 'unavailable' && mode !== 'read-only') {
    return 'primary-root-only; no shared temp grants; explicit denies take precedence; review context grants no writes'
  }
  if (mode === 'danger-full-access') {
    return 'ambient host writes minus explicit deny boundaries; membership is not an access allowlist; review context grants no writes'
  }
  if (mode === 'workspace-write') {
    return 'primary root, effective writable additional roots and upstream host temp grants; explicit denies take precedence; review context grants no writes'
  }
  return 'only effective writable additional roots; explicit denies take precedence; review context grants no writes'
}

function projectEnvironment(
  scope: FeatureScope,
  sessionOrigin: string,
  effectiveCwd: string,
  sandboxMode: SessionMode,
): ReviewEnvironmentProjection {
  const roots = scope.roots.map(root => ({
    path: root.path,
    access: root.access,
    effectiveWritable: scope.writableRoots.includes(root.path)
      && !scope.deniedRoots.some(deny => withinRoot(deny, root.path, scope.platform)),
  }))
  const primaryRootWritable = sandboxMode !== 'read-only'
    && !scope.deniedRoots.some(deny => withinRoot(deny, scope.primaryRoot, scope.platform))
  return {
    sessionOrigin,
    effectiveCwd,
    sandboxMode,
    registryAuthority: scope.authority,
    roots,
    writableRoots: [...scope.writableRoots],
    deniedRoots: [...scope.deniedRoots],
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
    ambientWrites: sandboxMode === 'danger-full-access' && scope.authority === 'available',
    readConfinement: false,
    primaryRootWritable,
    writeBoundary: writeBoundaryFor(scope.authority, sandboxMode),
    grantsWrites: false,
    platform: scope.platform,
  }
}

function normalizeInstructionSources(
  sources: readonly ReviewInstructionSource[],
  scope: FeatureScope,
  sessionOrigin: string,
): Result<readonly ReviewInstructionConstraint[]> {
  const constraints: ReviewInstructionConstraint[] = []
  for (const source of sources) {
    if (!isRecord(source) || !isNonEmptyText(source.path) || typeof source.text !== 'string') {
      return failure(
        AUTO_REVIEW_ERROR_CODES.instructionFailed,
        'review-context/instruction-failed: instruction source is malformed',
        true,
      )
    }
    if (!reviewIsAbsolute(source.path, scope.platform)) {
      return failure(
        AUTO_REVIEW_ERROR_CODES.instructionFailed,
        'review-context/instruction-failed: instruction source path must be absolute',
        true,
      )
    }
    let chain: ReviewInstructionChain = 'effective-cwd'
    if (source.chain !== undefined) {
      if (!INSTRUCTION_CHAINS.includes(source.chain)) {
        return failure(
          AUTO_REVIEW_ERROR_CODES.instructionFailed,
          'review-context/instruction-failed: unknown instruction chain',
          true,
        )
      }
      chain = source.chain
    }
    let root = sessionOrigin
    if (source.root !== undefined) {
      if (!isNonEmptyText(source.root) || !reviewIsAbsolute(source.root, scope.platform)) {
        return failure(
          AUTO_REVIEW_ERROR_CODES.instructionFailed,
          'review-context/instruction-failed: instruction source root must be absolute',
          true,
        )
      }
      root = source.root
    }
    const relativeDirectory = source.relativeDirectory === undefined
      ? '.'
      : isNonEmptyText(source.relativeDirectory)
        ? source.relativeDirectory
        : '.'
    const digest = source.digest === undefined
      ? digestText(source.text)
      : isNonEmptyText(source.digest)
        ? source.digest
        : digestText(source.text)
    constraints.push({
      root,
      path: source.path,
      relativeDirectory,
      digest,
      text: source.text,
      chain,
    })
  }
  return ok(constraints)
}

function uniquePaths(paths: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const path of paths) {
    if (!seen.has(path)) {
      seen.add(path)
      result.push(path)
    }
  }
  return result
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function sameReviewScope(left: FeatureScope, right: FeatureScope): boolean {
  if (!sameOrigin(left.origin, right.origin)) return false
  if (left.session !== right.session
    || left.sessionEpoch !== right.sessionEpoch
    || left.hostRun !== right.hostRun
    || left.incarnation !== right.incarnation
    || left.revision !== right.revision
    || left.authority !== right.authority) return false
  if (left.key.store !== right.key.store || left.key.primarySpelling !== right.key.primarySpelling) return false
  if (left.primaryRoot !== right.primaryRoot
    || left.effectiveCwd !== right.effectiveCwd
    || left.platform !== right.platform
    || left.mode !== right.mode
    || left.sessionMode !== right.sessionMode) return false
  if (left.roots.length !== right.roots.length) return false
  for (let index = 0; index < left.roots.length; index += 1) {
    const a = left.roots[index]!
    const b = right.roots[index]!
    if (a.id !== b.id
      || a.path !== b.path
      || a.access !== b.access
      || a.effective !== b.effective
      || a.incarnation !== b.incarnation
      || a.alias !== b.alias
      || a.aliasId !== b.aliasId
      || a.skillsEnabled !== b.skillsEnabled
      || a.addedAt !== b.addedAt) return false
  }
  if (left.registered.length !== right.registered.length) return false
  for (let index = 0; index < left.registered.length; index += 1) {
    const a = left.registered[index]!
    const b = right.registered[index]!
    if (a.id !== b.id
      || a.path !== b.path
      || a.state !== b.state
      || a.access !== b.access
      || a.reason !== b.reason
      || a.denyBoundary !== b.denyBoundary
      || a.incarnation !== b.incarnation) return false
  }
  if (!sameStringList(left.writableRoots, right.writableRoots)) return false
  if (!sameStringList(left.deniedRoots, right.deniedRoots)) return false
  if (left.protectedHome !== right.protectedHome) return false
  if (left.toolAccessInvalid !== right.toolAccessInvalid || left.activeTool !== right.activeTool) return false
  const leftToolKeys = left.toolAccess === undefined ? [] : Object.keys(left.toolAccess).sort()
  const rightToolKeys = right.toolAccess === undefined ? [] : Object.keys(right.toolAccess).sort()
  if (!sameStringList(leftToolKeys, rightToolKeys)) return false
  return leftToolKeys.every(key => left.toolAccess?.[key] === right.toolAccess?.[key])
}

/**
 * Build one complete, read-only review context snapshot. Any refusal is a
 * fixed failure code; no truncated context is ever marked complete.
 */
export async function buildReviewContext(input: ReviewContextBuildInput): Promise<Result<ReviewContextSnapshot>> {
  const nowMonoMs = input.nowMonoMs ?? defaultNowMonoMs
  const budget = input.budget
  const initialBudget = checkBudget(budget, nowMonoMs)
  if (!initialBudget.ok) return mapBudget(initialBudget.error)

  if (input.environmentKind !== 'local') {
    return failure(
      AUTO_REVIEW_ERROR_CODES.remoteEnvironment,
      'review-context/remote-environment: a non-local target runs outside the local review fence',
      false,
    )
  }
  if (!isRecord(input.agent)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.missingSession,
      'review-context/missing-session: the Agent/session object is missing',
      true,
    )
  }
  const session = input.session
  if (!isRecord(session) || !isRecord(session.header) || !isNonEmptyText(session.header.cwd)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.missingSession,
      'review-context/missing-session: the Session header cwd is unavailable',
      true,
    )
  }
  const originKey = session.header.cwd
  if (!hasAbsoluteSpelling(originKey)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.missingSession,
      'review-context/missing-session: the Session origin is not an absolute path',
      true,
    )
  }
  const policy = input.policy
  if (!isRecord(policy) || !isSessionMode(policy.mode)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.missingPolicy,
      'review-context/missing-policy: the session sandbox policy is unresolved',
      true,
    )
  }
  const sandboxMode = policy.mode
  const effectiveCwdInput = input.effectiveCwd
  if (!isNonEmptyText(effectiveCwdInput)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.effectiveCwdUnavailable,
      'review-context/effective-cwd-unavailable: the effective working directory is unresolved',
      true,
    )
  }
  const effectiveCwd = effectiveCwdInput
  if (!hasAbsoluteSpelling(effectiveCwd)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.effectiveCwdUnavailable,
      'review-context/effective-cwd-unavailable: the effective working directory is not absolute',
      true,
    )
  }
  const readOpsToken = () => input.readOpsToken === undefined ? input.opsToken : input.readOpsToken()
  const readOpsEpoch = () => input.readOpsEpoch === undefined ? input.opsEpoch : input.readOpsEpoch()
  const opsTokenAtStart = readOpsToken()
  const opsEpochAtStart = readOpsEpoch()

  const initialProbe = await input.gate.probe(input.origin)
  if (!initialProbe.ok) {
    return failure(initialProbe.error.code, initialProbe.error.message, true)
  }
  const checkAfterProbe = checkBudget(budget, nowMonoMs)
  if (!checkAfterProbe.ok) return mapBudget(checkAfterProbe.error)

  // The Registry key is the upstream Session origin spelling, never effective cwd.
  const refreshed = await input.registry.refresh(originKey, budget)
  if (!refreshed.ok) {
    return mapPortFailure(AUTO_REVIEW_ERROR_CODES.registryUnavailable, refreshed.error, 'registry refresh')
  }
  const checkAfterRefresh = checkBudget(budget, nowMonoMs)
  if (!checkAfterRefresh.ok) return mapBudget(checkAfterRefresh.error)

  const viewed = await input.registry.view(originKey, budget)
  if (!viewed.ok) {
    return mapPortFailure(AUTO_REVIEW_ERROR_CODES.registryUnavailable, viewed.error, 'registry view')
  }
  const scope = viewed.value
  if (!reviewIsAbsolute(originKey, scope.platform)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.missingSession,
      'review-context/missing-session: the Session origin is not an absolute path',
      true,
    )
  }
  if (!reviewIsAbsolute(effectiveCwd, scope.platform)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.effectiveCwdUnavailable,
      'review-context/effective-cwd-unavailable: the effective working directory is not absolute',
      true,
    )
  }
  if (!sameOrigin(scope.origin, input.origin)
    || scope.session !== input.sessionId
    || scope.sessionEpoch !== input.sessionEpoch) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.sessionStale,
      'review-context/session-stale: the Registry view does not belong to this Session',
      true,
    )
  }
  const checkBeforeInstructions = checkBudget(budget, nowMonoMs)
  if (!checkBeforeInstructions.ok) return mapBudget(checkBeforeInstructions.error)

  const query: ReviewInstructionQuery = {
    origin: input.origin,
    sessionOrigin: originKey,
    effectiveCwd,
    activeChain: [...(input.activeChain ?? [])],
    pendingTargets: [...(input.pendingTargets ?? [])],
    chains: INSTRUCTION_CHAINS,
    budget,
    opsToken: opsTokenAtStart,
    ...(opsEpochAtStart === undefined ? {} : { opsEpoch: opsEpochAtStart }),
    nowMonoMs,
  }
  let instructionResult: Result<readonly ReviewInstructionSource[]>
  try {
    instructionResult = await input.instructionSource.snapshot(query)
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error'
    return failure(
      AUTO_REVIEW_ERROR_CODES.instructionFailed,
      `review-context/instruction-failed: instruction probe threw (${detail})`,
      true,
    )
  }
  if (!instructionResult.ok) {
    if (instructionResult.error.code === 'cancelled' || instructionResult.error.code === 'timeout') {
      return mapBudget(instructionResult.error)
    }
    return failure(
      AUTO_REVIEW_ERROR_CODES.instructionFailed,
      `review-context/instruction-failed: ${instructionResult.error.code}: ${instructionResult.error.message}`,
      true,
    )
  }
  const checkAfterInstructions = checkBudget(budget, nowMonoMs)
  if (!checkAfterInstructions.ok) return mapBudget(checkAfterInstructions.error)

  const constraintsResult = normalizeInstructionSources(instructionResult.value, scope, originKey)
  if (!constraintsResult.ok) return constraintsResult
  const constraints = constraintsResult.value

  // Revalidate admission and OPS generation after every await boundary.
  const finalProbe = await input.gate.probe(input.origin)
  if (!finalProbe.ok) {
    return failure(finalProbe.error.code, finalProbe.error.message, true)
  }
  const finalScope = finalProbe.value
  if (!sameOrigin(finalScope.origin, input.origin)
    || finalScope.session !== input.sessionId
    || finalScope.sessionEpoch !== input.sessionEpoch
    || !sameReviewScope(scope, finalScope)) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.sessionStale,
      'review-context/session-stale: the Session or workspace scope changed while the context was building',
      true,
    )
  }
  const opsTokenAfter = readOpsToken()
  const opsEpochAfter = readOpsEpoch()
  if (opsTokenAfter !== opsTokenAtStart || opsEpochAfter !== opsEpochAtStart) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.opsGenerationChanged,
      'review-context/ops-generation-changed: OPS compatibility changed during the build; retry',
      true,
    )
  }
  const finalBudget = checkBudget(budget, nowMonoMs)
  if (!finalBudget.ok) return mapBudget(finalBudget.error)

  const environment = projectEnvironment(scope, originKey, effectiveCwd, sandboxMode)
  const nativeProvenance = (input.nativeInstructionProvenance ?? [])
    .filter((path): path is string => typeof path === 'string' && path.length > 0)
  const instructionProvenanceRoots = uniquePaths([
    ...scope.roots.map(root => root.path),
    ...nativeProvenance,
    ...constraints.map(constraint => constraint.root),
  ])
  const nativeInstructionFingerprint = input.nativeInstructionFingerprint
    ?? digestValue({ provenance: nativeProvenance })
  const payload = {
    schemaVersion: 1 as const,
    environment,
    instructionProvenanceRoots,
    constraints,
    completeness: 'complete' as const,
  }
  const serialized = JSON.stringify(payload)
  const maxBytes = input.maxBytes ?? AUTO_REVIEW_CONTEXT_MAX_BYTES
  if (utf8ByteLength(serialized) > maxBytes) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.budgetExceeded,
      'review-context/budget-exceeded: the review context exceeds the shared byte budget',
      false,
    )
  }
  const fingerprint = digestValue({
    payload,
    nativeInstructionFingerprint,
    scopeIncarnation: scope.incarnation,
    revision: scope.revision,
    opsToken: opsTokenAfter,
    opsEpoch: opsEpochAfter ?? null,
    effectiveCwd,
    sessionId: input.sessionId,
    sessionEpoch: input.sessionEpoch,
    origin: input.origin,
    mode: input.mode,
    sessionMode: input.sessionMode,
  })
  return ok({
    ...payload,
    fingerprint,
    opsToken: opsTokenAfter,
    ...(opsEpochAfter === undefined ? {} : { opsEpoch: opsEpochAfter }),
    effectiveCwd,
    sessionOrigin: originKey,
    sessionId: input.sessionId,
    sessionEpoch: input.sessionEpoch,
    nativeInstructionFingerprint,
  })
}

/** Rebuild and compare the monotonic fingerprint; stale snapshots are refused. */
export async function assertReviewContextCurrent(
  input: ReviewContextBuildInput,
  snapshot: ReviewContextSnapshot,
): Promise<Result<ReviewContextSnapshot>> {
  const rebuilt = await buildReviewContext(input)
  if (!rebuilt.ok) return rebuilt
  if (rebuilt.value.fingerprint !== snapshot.fingerprint) {
    return failure(
      AUTO_REVIEW_ERROR_CODES.fingerprintChanged,
      'review-context/fingerprint-changed: the snapshot changed; retry the review operation',
      true,
    )
  }
  return rebuilt
}
