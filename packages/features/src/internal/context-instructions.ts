/**
 * Additional-root instruction delivery, topology access, OPS activity evidence
 * and independent review snapshots.
 *
 * The feature consumes the injected execution gate for every read or delivery
 * decision. Delivery state is process-local and keyed by Session; resume may
 * repeat tells but can never change roots, grants or the scope.
 */

import type {
  FeatureAdmissionRequest,
  FeatureGate,
  FeatureGateContext,
  FeatureScope,
  FeatureScopeRoot,
} from './contracts.ts'
import type { Budget, Hash, Id, OriginRef, Platform, Result, U64 } from './context-shared.ts'
import {
  CONTEXT_PLUGIN_SOURCE,
  DEFAULT_INSTRUCTION_FILE_CANDIDATES,
  DEFAULT_INSTRUCTION_MAX_BYTES,
  DEFAULT_INSTRUCTION_SOURCE_BYTES,
  DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES,
  DEFAULT_TOPOLOGY_CONTEXT_NAME,
  ancestorsUpTo,
  checkBudgetNow,
  compareStrings,
  createInstructionMessage,
  defaultNowMono,
  digestText,
  dirnamePath,
  emitLog,
  fail,
  isSignalAborted,
  isAbsolutePath,
  isExcludedInstructionPath,
  isRecord,
  joinPath,
  ok,
  pathDepth,
  pathKey,
  relativePathOf,
  resolveBudget,
  resolvePath,
  safeParentDirectory,
  samePath,
  sameScopeIdentity,
  selectSessionInput,
  touchedPathOfToolCall,
  toolTouchesFile,
  utf8ByteLength,
  withinRoot,
  type ContextFsPort,
  type ContextInstructionMessage,
  type ContextLogger,
  type ContextPathStat,
  type FeatureMessage,
  type InstructionCandidate,
  type InstructionPathExclusions,
} from './context-shared.ts'
import {
  buildTopologyContribution,
  renderTopologyContext,
  type TopologyContextContribution,
  type TopologyContextInput,
} from './context-topology.ts'

export { DEFAULT_TOPOLOGY_CONTEXT_NAME, CONTEXT_PLUGIN_SOURCE, createInstructionMessage }
export type { ContextInstructionMessage, FeatureMessage, InstructionCandidate }

/** Fixed warning code emitted when OPS activity lacks complete live evidence. */
export const OPS_ACTIVITY_INCOMPLETE_CODE = 'ops-activity-incomplete'

export type InstructionOutcome =
  | Readonly<{ kind: 'delivered'; root: string; path: string; relativeDirectory: string; fileName: string; digest: Hash; bytes: number }>
  | Readonly<{ kind: 'budget-rejected'; root: string; path: string; relativeDirectory: string; fileName: string; bytes: number; remaining: number }>
  | Readonly<{ kind: 'source-too-large'; root: string; path: string; relativeDirectory: string; fileName: string; bytes?: number }>
  | Readonly<{ kind: 'excluded'; root: string; path: string; relativeDirectory: string; fileName: string; reason: string }>
  | Readonly<{ kind: 'unreadable'; root: string; path: string; relativeDirectory: string; fileName: string; reason: string }>

export type DeliveredInstruction = Readonly<{
  root: string
  rootId: Id
  rootIncarnation?: Id
  relativeDirectory: string
  fileName: string
  path: string
  digest: Hash
  bytes: number
  source: 'top-level' | 'nested'
}>

export type InstructionRevocation = Readonly<{ root: string; rootId?: Id; rootIncarnation?: Id; reason: string }>
export type InstructionWithdrawal = Readonly<{ root: string; path: string; digest: Hash }>
export type InstructionDelivery = Readonly<{ root: string; path: string; relativeDirectory: string; fileName: string; digest: Hash; bytes: number; message: ContextInstructionMessage }>

export type KnownRootProvenance = Readonly<{
  root: string
  rootId: Id
  rootIncarnation?: Id
  active: boolean
  firstSeen: number
  deliveredFiles: readonly Readonly<{ path: string; digest: Hash; relativeDirectory: string; fileName: string; source: 'top-level' | 'nested' }>[]
}>

export type OpsActivityWarning = Readonly<{
  code: string
  activityId: string
  message: string
  paths?: readonly string[]
}>

export type OpsActivityItem = Readonly<{
  id: string
  live: boolean
  complete: boolean
  paths?: readonly string[]
  files?: readonly string[]
  touched?: readonly string[]
  targets?: readonly (string | Readonly<{ path?: string; filePath?: string; absolutePath?: string; target?: string; cwd?: string }>)[]
  cwd?: string
  fingerprintOk?: boolean
  snapshotOk?: boolean
  fingerprintFailed?: boolean
  snapshotFailed?: boolean
  fingerprint?: boolean | Readonly<{ ok?: boolean }>
  snapshot?: boolean | Readonly<{ ok?: boolean }>
  failed?: boolean
  activityIncomplete?: boolean
  sessionId?: string
  origin?: OriginRef
  session?: object
  platform?: Platform
}>

export type OpsActivityOutcome = Readonly<{
  id: string
  outcome: 'touched' | 'incomplete' | 'excluded'
  paths?: readonly string[]
  warning?: OpsActivityWarning
}>

export type ContextToolCallInput = Readonly<{
  callId: string
  tool: string
  args?: unknown
  arguments?: string
  path?: string
  filePath?: string
  cwd?: string
  sessionId?: string
  origin?: OriginRef
  session?: object
}>

export type ContextToolResultInput = Readonly<{
  callId: string
  success?: boolean
  isError?: boolean
  failed?: boolean
  error?: unknown
  tool?: string
  args?: unknown
  arguments?: string
  path?: string
  filePath?: string
  cwd?: string
  sessionId?: string
  origin?: OriginRef
  session?: object
}>

export type ContextToolEvent = Readonly<{
  type?: string
  phase?: 'call' | 'result'
  callId?: string
  tool?: string
  name?: string
  args?: unknown
  arguments?: unknown
  data?: unknown
  path?: string
  filePath?: string
  cwd?: string
  success?: boolean
  isError?: boolean
  failed?: boolean
  error?: unknown
  sessionId?: string
  origin?: OriginRef
  session?: object
}>

export type ToolEventOutcome = Readonly<{
  accepted: boolean
  phase: 'call' | 'result'
  touched: boolean
  path?: string
  reason?: string
}>

export type ContextFeatureOptions = Readonly<{
  gate: FeatureGate
  fs: ContextFsPort
  origin?: OriginRef
  sessionId?: string
  budget?: import('./context-shared.ts').ContextBudgetOption
  nowMonoMs?: () => number
  defaultTimeoutMs?: number
  platform?: Platform
  maxBytes?: number | (() => number)
  maxInstructionBytes?: number | (() => number)
  instructionMaxBytes?: number | (() => number)
  maxSourceBytes?: number
  instructionSourceBytes?: number
  instructionFileCandidates?: readonly string[]
  localInstructionFileCandidates?: readonly string[]
  dshHome?: string
  excludedPaths?: readonly string[]
  excludedInstructionPaths?: readonly string[]
  logger?: ContextLogger
}>

export type ContextSessionSelector = Readonly<{
  origin?: OriginRef
  sessionId?: string
  session?: object
  budget?: Budget
  signal?: AbortSignal
}>

export type PrepareStepInput = ContextSessionSelector

export type PreparedStep = Readonly<{
  sessionId: string
  messages: readonly ContextInstructionMessage[]
  outcomes: readonly InstructionOutcome[]
  deliveries: readonly InstructionDelivery[]
  revocations: readonly InstructionRevocation[]
  withdrawals: readonly InstructionWithdrawal[]
  warnings: readonly OpsActivityWarning[]
  knownRoots: readonly KnownRootProvenance[]
  scopeIncarnation: Id
  revision: U64
  staleDropped: boolean
}>

export type ReviewSnapshotInput = ContextSessionSelector & Readonly<{
  targetPaths?: readonly string[]
  paths?: readonly string[]
  target?: string | readonly string[]
  activePaths?: readonly string[]
  activeChain?: readonly string[]
  effectiveCwd?: string
  strict?: boolean
}>

export type ReviewInstruction = Readonly<{
  root: string
  rootId: Id
  rootIncarnation?: Id
  path: string
  relativeDirectory: string
  fileName: string
  digest: Hash
  text: string
  bytes: number
  source: 'top-level' | 'nested'
  triggers: readonly string[]
}>

export type ReviewInstructionSnapshot = Readonly<{
  instructions: readonly ReviewInstruction[]
  totalBytes: number
  outcomes: readonly InstructionOutcome[]
  roots: readonly Readonly<{ root: string; rootId: Id; rootIncarnation?: Id }>[]
  scopeIncarnation: Id
}>

export type ContextFeature = Readonly<{
  systemPromptContext(input?: ContextSessionSelector & TopologyContextInput): Promise<Result<TopologyContextContribution>>
  renderSystemPromptContext(input?: ContextSessionSelector & TopologyContextInput): Promise<Result<TopologyContextContribution>>
  publishSystemPromptContext(input?: ContextSessionSelector & TopologyContextInput): Promise<Result<TopologyContextContribution>>
  publishedSystemPromptContext(sessionIdOrInput?: string | Readonly<{ sessionId?: string; origin?: OriginRef }>): TopologyContextContribution | undefined
  prepareStep(input?: PrepareStepInput): Promise<Result<PreparedStep>>
  reviewSnapshot(input: ReviewSnapshotInput): Promise<Result<ReviewInstructionSnapshot>>
  snapshot(input: ReviewSnapshotInput): Promise<Result<ReviewInstructionSnapshot>>
  recordToolEvent(event: ContextToolEvent): Result<ToolEventOutcome>
  recordToolCall(call: ContextToolCallInput): Result<ToolEventOutcome>
  recordToolResult(result: ContextToolResultInput): Result<ToolEventOutcome>
  recordOpsActivity(items: OpsActivityItem | readonly OpsActivityItem[], input?: ContextSessionSelector): Result<Readonly<{ outcomes: readonly OpsActivityOutcome[]; warnings: readonly OpsActivityWarning[] }>>
  incompleteOpsWarnings(input?: string | ContextSessionSelector): readonly OpsActivityWarning[]
  opsActivityStatus(input?: string | ContextSessionSelector): Readonly<{ incomplete: boolean; warnings: readonly OpsActivityWarning[] }>
  listKnownRoots(input?: string | ContextSessionSelector): readonly KnownRootProvenance[]
  knownRoots(input?: string | ContextSessionSelector): readonly KnownRootProvenance[]
  resumeSession(input?: string | ContextSessionSelector): Result<Readonly<{ reset: true; sessionId: string }>>
  dispose(): void
}>

type DeliveredRecord = Readonly<{
  key: string
  root: string
  rootId: Id
  rootIncarnation?: Id
  relativeDirectory: string
  fileName: string
  path: string
  canonicalPath: string
  digest: Hash
  bytes: number
  source: 'top-level' | 'nested'
}>

type TouchedRecord = Readonly<{ path: string; cwd?: string }>
type PendingToolCall = Readonly<{ callId: string; tool: string; args?: unknown; arguments?: string; path?: string; filePath?: string; cwd?: string }>
type ActiveRoot = Readonly<{ root: string; rootId: Id; rootIncarnation?: Id; firstSeen: number }>

type InstructionSessionState = {
  sessionId: string
  token?: object
  delivered: Map<string, DeliveredRecord>
  touched: Map<string, TouchedRecord>
  pendingCalls: Map<string, PendingToolCall>
  activeRoots: Map<string, ActiveRoot>
  withdrawn: Map<string, { root: string; rootId: Id; rootIncarnation?: Id }>
  provenance: Map<string, KnownRootProvenance>
  opsWarnings: Map<string, OpsActivityWarning>
  emittedWarnings: Set<string>
  opsStatusIncomplete: boolean
  lastTopology?: TopologyContextContribution
  sequence: number
}

const MAX_PENDING_CALLS = 128
const MAX_TOUCHED_PATHS = 64
const MAX_OPS_WARNINGS = 64

function newState(sessionId: string): InstructionSessionState {
  return {
    sessionId,
    delivered: new Map(),
    touched: new Map(),
    pendingCalls: new Map(),
    activeRoots: new Map(),
    withdrawn: new Map(),
    provenance: new Map(),
    opsWarnings: new Map(),
    emittedWarnings: new Set(),
    opsStatusIncomplete: false,
    sequence: 0,
  }
}

function rootIdentityKey(root: string, rootId: Id, rootIncarnation: Id | undefined, platform: Platform): string {
  return `${pathKey(root, platform)}\u0000${rootId}\u0000${rootIncarnation ?? ''}`
}

function deliveredKey(root: string, rootId: Id, rootIncarnation: Id | undefined, relativeDirectory: string, fileName: string, platform: Platform): string {
  return `${pathKey(root, platform)}\u0000${rootId}\u0000${rootIncarnation ?? ''}\u0000${relativeDirectory}\u0000${fileName}`
}

function normalizeCandidates(input: readonly string[] | undefined, fallback: readonly string[]): readonly string[] {
  const source = input ?? fallback
  const seen = new Set<string>()
  const result: string[] = []
  for (const name of source) {
    if (typeof name !== 'string' || name.length === 0 || name === '.' || name === '..') continue
    if (name.includes('/') || name.includes('\\') || name.includes('\u0000')) continue
    if (seen.has(name)) continue
    seen.add(name)
    result.push(name)
  }
  return result
}

function providerRequest(origin: OriginRef, operation: string): FeatureAdmissionRequest {
  return { origin, operation, kind: 'read' }
}

function normalizeNullableError(error: unknown): boolean {
  return error !== undefined && error !== null
}

function parseToolFailureFlags(input: Readonly<{ success?: boolean; isError?: boolean; failed?: boolean; error?: unknown }>): boolean {
  if (input.failed === true) return true
  if (input.success === false) return true
  if (input.isError === true) return true
  if (normalizeNullableError(input.error)) return true
  return false
}

/** Older hosts record tool failure on the first tool-result content block. */
function messageContentFailed(message: Readonly<Record<string, unknown>> | undefined): boolean {
  const content = message?.['content']
  if (!Array.isArray(content)) return false
  const first: unknown = content[0]
  return isRecord(first) && first['isError'] === true
}

function sessionSelectorFromInput(
  input: Readonly<{ origin?: OriginRef; sessionId?: string; session?: object }> | undefined,
  options: ContextFeatureOptions,
): Readonly<{ origin: OriginRef; sessionId: string; sessionToken?: object }> | undefined {
  return selectSessionInput(input, { ...(options.origin === undefined ? {} : { origin: options.origin }), ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }) })
}

function stateInputKey(input: Readonly<{ origin?: OriginRef; sessionId?: string; session?: object }> | undefined, options: ContextFeatureOptions): Readonly<{ sessionId: string; token?: object }> | undefined {
  const sessionId = input?.sessionId ?? options.sessionId ?? input?.origin?.session ?? options.origin?.session
  if (sessionId === undefined) return undefined
  if (input?.session === undefined) return { sessionId }
  return { sessionId, token: input.session }
}

// The asynchronous root probe is kept separate from scope projection: a root
// that is still listed but missing/redirected is treated as withdrawn.
async function probeAvailableRoots(
  scope: FeatureScope,
  fs: ContextFsPort,
  budget: Budget,
  nowMonoMs: () => number,
): Promise<Result<readonly Readonly<{ root: FeatureScopeRoot; canonicalRoot: string; usable: boolean; reason: string }>[]>> {
  const checked = checkBudgetNow(budget, nowMonoMs)
  if (!checked.ok) return checked
  const registeredById = new Map<string, string>()
  for (const row of scope.registered) registeredById.set(String(row.id), row.state)
  const result: Array<Readonly<{ root: FeatureScopeRoot; canonicalRoot: string; usable: boolean; reason: string }>> = []
  for (const root of scope.roots) {
    const registeredState = registeredById.get(String(root.id))
    if (registeredState !== undefined && registeredState !== 'available') {
      result.push({ root, canonicalRoot: root.path, usable: false, reason: `root-${registeredState}` })
      continue
    }
    const canonical = await fs.canonicalize(root.path)
    if (!canonical.ok) {
      result.push({ root, canonicalRoot: root.path, usable: false, reason: `root-${canonical.error.code}` })
      continue
    }
    if (!samePath(canonical.value, root.path, scope.platform)) {
      result.push({ root, canonicalRoot: root.path, usable: false, reason: 'root-redirected' })
      continue
    }
    const stat = await fs.stat(canonical.value)
    if (!stat.ok || stat.value.kind !== 'directory') {
      result.push({ root, canonicalRoot: root.path, usable: false, reason: stat.ok ? 'root-not-directory' : `root-${stat.error.code}` })
      continue
    }
    result.push({ root, canonicalRoot: canonical.value, usable: true, reason: 'available' })
  }
  return ok(result)
}

interface DirectoryCandidateScan {
  readonly deliveries: readonly {
    root: FeatureScopeRoot
    canonicalRoot: string
    relativeDirectory: string
    fileName: string
    path: string
    canonicalPath: string
    digest: Hash
    content: string
    bytes: number
    source: 'top-level' | 'nested'
    stat: ContextPathStat
  }[]
  readonly outcomes: readonly InstructionOutcome[]
  readonly present: ReadonlySet<string>
}

async function scanDirectory(input: Readonly<{
  fs: ContextFsPort
  scope: FeatureScope
  root: FeatureScopeRoot
  canonicalRoot: string
  directory: string
  names: readonly string[]
  exclusions: InstructionPathExclusions
  maxSourceBytes: number
  budget: Budget
  nowMonoMs: () => number
  logger?: ContextLogger
  seenCanonical: Set<string>
}>): Promise<Result<DirectoryCandidateScan>> {
  const { fs, scope, root, canonicalRoot, directory, names, exclusions, maxSourceBytes, budget, nowMonoMs, logger } = input
  const timestamp = () => nowMonoMs()
  const relativeDirectory = relativePathOf(root.path, directory, scope.platform) ?? ''
  const relDir = relativeDirectory === '' ? '.' : relativeDirectory
  const deliveries: Array<DirectoryCandidateScan['deliveries'][number]> = []
  const outcomes: InstructionOutcome[] = []
  const present = new Set<string>()
  for (const fileName of names) {
    const checked = checkBudgetNow(budget, timestamp)
    if (!checked.ok) return checked
    const candidatePath = joinPath(directory, fileName, scope.platform)
    if (isExcludedInstructionPath(candidatePath, exclusions)) {
      outcomes.push({ kind: 'excluded', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, reason: 'excluded-path' })
      continue
    }
    const canonical = await fs.canonicalize(candidatePath)
    if (!canonical.ok) {
      if (canonical.error.code === 'not-found' || canonical.error.code === 'ENOENT' || canonical.error.code === 'ENOTDIR') continue
      outcomes.push({ kind: 'unreadable', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, reason: canonical.error.code })
      continue
    }
    const canonicalPath = canonical.value
    if (!withinRoot(canonicalRoot, canonicalPath, scope.platform)) {
      emitLog(logger, { feature: 'instructions', code: 'path-escaped', message: `instruction candidate ${candidatePath} resolves outside its additional root`, path: candidatePath, root: root.path })
      outcomes.push({ kind: 'excluded', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, reason: 'canonical-outside-root' })
      continue
    }
    if (isExcludedInstructionPath(canonicalPath, exclusions)) {
      outcomes.push({ kind: 'excluded', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, reason: 'excluded-provenance' })
      continue
    }
    const canonicalKey = `${pathKey(root.path, scope.platform)}\u0000${pathKey(canonicalPath, scope.platform)}`
    if (input.seenCanonical.has(canonicalKey)) continue
    const stat = await fs.stat(canonicalPath)
    if (!stat.ok) {
      if (stat.error.code === 'not-found' || stat.error.code === 'ENOENT' || stat.error.code === 'ENOTDIR') continue
      outcomes.push({ kind: 'unreadable', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, reason: stat.error.code })
      continue
    }
    if (stat.value.kind !== 'file') {
      outcomes.push({ kind: 'excluded', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, reason: 'not-a-file' })
      continue
    }
    present.add(fileName)
    input.seenCanonical.add(canonicalKey)
    if (stat.value.size !== undefined && stat.value.size > maxSourceBytes) {
      outcomes.push({ kind: 'source-too-large', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, bytes: stat.value.size })
      emitLog(logger, { feature: 'instructions', code: 'source-too-large', message: `instruction file ${candidatePath} exceeds the source byte cap`, path: candidatePath, root: root.path })
      continue
    }
    const text = await fs.readText(canonicalPath, { maxBytes: maxSourceBytes })
    if (!text.ok) {
      if (text.error.code === 'not-found' || text.error.code === 'ENOENT') continue
      if (text.error.code === 'source-too-large' || text.error.code === 'too-large' || text.error.code === 'budget-exceeded') {
        outcomes.push({ kind: 'source-too-large', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName })
        continue
      }
      outcomes.push({ kind: 'unreadable', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, reason: text.error.code })
      continue
    }
    const bytes = utf8ByteLength(text.value)
    if (bytes > maxSourceBytes) {
      outcomes.push({ kind: 'source-too-large', root: root.path, path: candidatePath, relativeDirectory: relDir, fileName, bytes })
      continue
    }
    const checkedAfter = checkBudgetNow(budget, timestamp)
    if (!checkedAfter.ok) return checkedAfter
    deliveries.push({
      root,
      canonicalRoot,
      relativeDirectory: relDir,
      fileName,
      path: candidatePath,
      canonicalPath,
      digest: digestText(text.value),
      content: text.value,
      bytes,
      source: relDir === '.' ? 'top-level' : 'nested',
      stat: stat.value,
    })
  }
  return ok({ deliveries, outcomes, present })
}

interface PreparePlan {
  readonly scope: FeatureScope
  readonly messages: readonly ContextInstructionMessage[]
  readonly outcomes: readonly InstructionOutcome[]
  readonly deliveries: readonly InstructionDelivery[]
  readonly revocations: readonly InstructionRevocation[]
  readonly withdrawals: readonly InstructionWithdrawal[]
  readonly warnings: readonly OpsActivityWarning[]
  readonly newRecords: readonly DeliveredRecord[]
  readonly removedDeliveryKeys: readonly string[]
  readonly droppedDeliveryKeys: readonly string[]
  readonly activeRoots: readonly ActiveRoot[]
  readonly removedActiveRoots: readonly string[]
  readonly withdrawnSet: readonly Readonly<{ key: string; value: { root: string; rootId: Id; rootIncarnation?: Id } }>[]
  readonly withdrawnDelete: readonly string[]
  readonly provenanceUpdates: readonly KnownRootProvenance[]
  readonly evaluatedTouches: readonly string[]
  readonly clearTouches: boolean
  readonly emittedWarningIds: readonly string[]
}

function provenanceFromState(state: InstructionSessionState): readonly KnownRootProvenance[] {
  return [...state.provenance.values()].sort((left, right) => left.firstSeen - right.firstSeen || compareStrings(left.root, right.root))
}

function warningMessage(id: string): string {
  return `${OPS_ACTIVITY_INCOMPLETE_CODE}: OPS activity ${id} has incomplete live evidence; its historical activity was not used as instruction evidence.`
}

function knownRootProvenance(root: string, rootId: Id, rootIncarnation: Id | undefined, active: boolean, firstSeen: number, delivered: readonly DeliveredRecord[]): KnownRootProvenance {
  return {
    root,
    rootId,
    ...(rootIncarnation === undefined ? {} : { rootIncarnation }),
    active,
    firstSeen,
    deliveredFiles: delivered
      .filter(entry => samePath(entry.root, root, 'linux') || entry.root === root)
      .map(entry => ({
        path: entry.path,
        digest: entry.digest,
        relativeDirectory: entry.relativeDirectory,
        fileName: entry.fileName,
        source: entry.source,
      })),
  }
}

export function createContextFeature(options: ContextFeatureOptions): ContextFeature {
  const states = new Map<string, InstructionSessionState>()
  const nowMono = options.nowMonoMs ?? defaultNowMono
  const configuredMaxBytes = options.maxInstructionBytes ?? options.instructionMaxBytes ?? options.maxBytes ?? DEFAULT_INSTRUCTION_MAX_BYTES
  const currentMaxBytes = (): number => {
    const value = typeof configuredMaxBytes === 'function' ? configuredMaxBytes() : configuredMaxBytes
    return Number.isInteger(value) && value >= 0 && value <= 1_048_576 ? value : DEFAULT_INSTRUCTION_MAX_BYTES
  }
  const maxSourceBytes = options.maxSourceBytes ?? options.instructionSourceBytes ?? DEFAULT_INSTRUCTION_SOURCE_BYTES
  const excludedPaths = [...(options.excludedPaths ?? []), ...(options.excludedInstructionPaths ?? [])]
  const names = normalizeCandidates(options.instructionFileCandidates, DEFAULT_INSTRUCTION_FILE_CANDIDATES)
  const localNames = normalizeCandidates(options.localInstructionFileCandidates, DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES)
  const allNames = [...names, ...localNames.filter(name => !names.includes(name))]
  let disposed = false

  const budgetFor = (input: Readonly<{ budget?: Budget; signal?: AbortSignal }> | undefined): Budget =>
    resolveBudget(input, {
      ...(options.budget === undefined ? {} : { budget: options.budget }),
      nowMonoMs: nowMono,
      ...(options.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.defaultTimeoutMs }),
    })

  const stateForKey = (selection: Readonly<{ sessionId: string; token?: object }>): InstructionSessionState => {
    let state = states.get(selection.sessionId)
    if (state !== undefined && selection.token !== undefined && state.token !== undefined && state.token !== selection.token) {
      state = undefined
    }
    if (state === undefined) {
      state = newState(selection.sessionId)
      if (selection.token !== undefined) state.token = selection.token
      states.set(selection.sessionId, state)
      return state
    }
    if (state.token === undefined && selection.token !== undefined) state.token = selection.token
    return state
  }

  const optionsExclusions = (scope: FeatureScope): InstructionPathExclusions => ({
    primaryRoot: scope.primaryRoot,
    ...(options.dshHome === undefined ? {} : { dshHome: options.dshHome }),
    ...(excludedPaths.length === 0 ? {} : { excludedPaths }),
    platform: scope.platform,
  })

  async function systemPromptContext(input: ContextSessionSelector & TopologyContextInput = {}): Promise<Result<TopologyContextContribution>> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    const selection = sessionSelectorFromInput(input, options)
    const origin = input.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return fail('origin-required', 'systemPromptContext requires a Session origin')
    const budget = budgetFor(input)
    const result = await options.gate.run(providerRequest(origin, 'context.systemPrompt.context'), budget, async (context: FeatureGateContext) => {
      const contribution = buildTopologyContribution({ ...input, scope: context.scope })
      const checked = checkBudgetNow(budget, nowMono)
      if (!checked.ok) return checked
      const selectionKey = selectSessionInput(input, { origin, ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }) })
      if (selectionKey !== undefined) {
        const state = stateForKey(selectionKey)
        state.lastTopology = contribution
      }
      return ok(contribution)
    })
    if (!result.ok) return result
    if (isSignalAborted(input.signal)) return fail('cancelled', 'the topology request was cancelled')
    return result
  }

  function publishedSystemPromptContext(input?: string | Readonly<{ sessionId?: string; origin?: OriginRef }>): TopologyContextContribution | undefined {
    if (input === undefined) {
      if (options.sessionId !== undefined) return states.get(options.sessionId)?.lastTopology
      if (options.origin !== undefined) return states.get(options.origin.session)?.lastTopology
      return undefined
    }
    if (typeof input === 'string') return states.get(input)?.lastTopology
    const sessionId = input.sessionId ?? input.origin?.session ?? options.sessionId ?? options.origin?.session
    return sessionId === undefined ? undefined : states.get(sessionId)?.lastTopology
  }

  async function planPreparation(
    state: InstructionSessionState,
    scope: FeatureScope,
    budget: Budget,
  ): Promise<Result<PreparePlan>> {
    const checkedStart = checkBudgetNow(budget, nowMono)
    if (!checkedStart.ok) return checkedStart
    const platform = scope.platform
    const exclusions = optionsExclusions(scope)
    const probed = await probeAvailableRoots(scope, options.fs, budget, nowMono)
    if (!probed.ok) return probed
    const usable = probed.value.filter(entry => entry.usable)
    const usableByKey = new Map<string, Readonly<{ root: FeatureScopeRoot; canonicalRoot: string }>>()
    for (const entry of usable) usableByKey.set(pathKey(entry.root.path, platform), { root: entry.root, canonicalRoot: entry.canonicalRoot })
    const unavailableReasons = new Map<string, string>()
    for (const entry of probed.value) if (!entry.usable) unavailableReasons.set(pathKey(entry.root.path, platform), entry.reason)

    const messages: ContextInstructionMessage[] = []
    const outcomes: InstructionOutcome[] = []
    const deliveriesOut: InstructionDelivery[] = []
    const revocations: InstructionRevocation[] = []
    const withdrawals: InstructionWithdrawal[] = []
    const newRecords: DeliveredRecord[] = []
    const removedDeliveryKeys = new Set<string>()
    const droppedDeliveryKeys = new Set<string>()
    const activeRootsUpdates = new Map<string, ActiveRoot>()
    const removedActiveRoots = new Set<string>()
    const withdrawnSet: Array<Readonly<{ key: string; value: { root: string; rootId: Id; rootIncarnation?: Id } }>> = []
    const withdrawnDelete: string[] = []
    const provenanceMap = new Map(state.provenance)
    const seenCanonical = new Set<string>()
    const retryTouches: boolean = false
    let anyBudgetRejected = false

    // Root identity changes or disappearance: drop stale incarnation frames and
    // withdraw roots that are no longer available to this scope.
    const currentDeliveredByRoot = new Map<string, DeliveredRecord[]>()
    for (const [key, entry] of state.delivered) {
      const k = pathKey(entry.root, platform)
      const list = currentDeliveredByRoot.get(k) ?? []
      list.push(entry)
      currentDeliveredByRoot.set(k, list)
      const current = usableByKey.get(k)
      if (current !== undefined && (current.root.id !== entry.rootId || current.root.incarnation !== entry.rootIncarnation)) {
        droppedDeliveryKeys.add(key)
      }
    }
    const knownRootsBeingWithdrawn = new Map<string, Readonly<{ root: string; rootId: Id; rootIncarnation?: Id }>>()
    for (const record of state.activeRoots.values()) {
      const k = pathKey(record.root, platform)
      const current = usableByKey.get(k)
      if (current === undefined || current.root.id !== record.rootId || current.root.incarnation !== record.rootIncarnation) {
        if (current !== undefined) {
          removedActiveRoots.add(pathKey(record.root, platform))
          continue
        }
        knownRootsBeingWithdrawn.set(k, {
          root: record.root,
          rootId: record.rootId,
          ...(record.rootIncarnation === undefined ? {} : { rootIncarnation: record.rootIncarnation }),
        })
      }
    }
    for (const entry of state.delivered.values()) {
      const k = pathKey(entry.root, platform)
      if (usableByKey.get(k) === undefined) {
        const existing = knownRootsBeingWithdrawn.get(k)
        if (existing === undefined) {
          knownRootsBeingWithdrawn.set(k, {
            root: entry.root,
            rootId: entry.rootId,
            ...(entry.rootIncarnation === undefined ? {} : { rootIncarnation: entry.rootIncarnation }),
          })
        }
        removedDeliveryKeys.add(entry.key)
      }
    }
    for (const [k, known] of knownRootsBeingWithdrawn) {
      const identityKey = rootIdentityKey(known.root, known.rootId, known.rootIncarnation, platform)
      let alreadyWithdrawn = state.withdrawn.has(identityKey)
      for (const deliveryKey of currentDeliveredByRoot.get(k) ?? []) removedDeliveryKeys.add(deliveryKey.key)
      if (!alreadyWithdrawn) {
        const reason = unavailableReasons.get(k) ?? 'removed'
        revocations.push({ root: known.root, rootId: known.rootId, ...(known.rootIncarnation === undefined ? {} : { rootIncarnation: known.rootIncarnation }), reason })
        messages.push(createInstructionMessage({
          content: `The directory ${known.root} is no longer an additional root of this session's workspace. Any instructions previously supplied for it in this conversation no longer apply, and it is no longer writable here.`,
          plugin: CONTEXT_PLUGIN_SOURCE,
          path: known.root,
          kind: 'revocation',
          root: known.root,
        }))
        withdrawnSet.push({
          key: identityKey,
          value: { root: known.root, rootId: known.rootId, ...(known.rootIncarnation === undefined ? {} : { rootIncarnation: known.rootIncarnation }) },
        })
        alreadyWithdrawn = true
      }
      void alreadyWithdrawn
      removedActiveRoots.add(k)
      const previous = provenanceMap.get(k)
      if (previous !== undefined) provenanceMap.set(k, { ...previous, active: false })
    }

    // Any previously withdrawn identity that is usable again is cleared so a
    // later removal withdraws it anew; its delivered record is fresh anyway.
    for (const [identityKey, value] of state.withdrawn) {
      const current = usableByKey.get(pathKey(value.root, platform))
      if (current !== undefined && current.root.id === value.rootId && current.root.incarnation === value.rootIncarnation) {
        withdrawnDelete.push(identityKey)
      }
    }

    // Prepare outgoing warnings for incomplete OPS evidence.
    const warnings: OpsActivityWarning[] = []
    const emittedWarningIds: string[] = []
    for (const warning of [...state.opsWarnings.values()].sort((left, right) => compareStrings(left.activityId, right.activityId))) {
      if (state.emittedWarnings.has(warning.activityId)) continue
      warnings.push(warning)
      emittedWarningIds.push(warning.activityId)
      messages.push(createInstructionMessage({
        content: warning.message,
        plugin: CONTEXT_PLUGIN_SOURCE,
        path: warning.paths?.[0] ?? '',
        kind: 'warning',
        activityId: warning.activityId,
        warningCode: warning.code,
      }))
    }

    // Build directories worth examining per usable root: top-level, delivered
    // directories, touched parent chains and every ancestor up to the root.
    const resolvedTouches = [...state.touched.values()].map(entry => {
      const base = entry.cwd ?? scope.effectiveCwd ?? scope.primaryRoot
      const absolute = isAbsolutePath(entry.path, platform) ? resolvePath(platform === 'win32' ? 'C:\\' : '/', entry.path, platform) : resolvePath(base, entry.path, platform)
      return { key: `${entry.path}\u0000${entry.cwd ?? ''}`, absolute }
    })
    const evaluatedTouches = [...state.touched.keys()]
    const touchedKeysToClear = new Set<string>()
    let remaining = currentMaxBytes()

    for (const root of scope.roots) {
      const rootK = pathKey(root.path, platform)
      const usableEntry = usableByKey.get(rootK)
      if (usableEntry === undefined) continue
      const checkedRoot = checkBudgetNow(budget, nowMono)
      if (!checkedRoot.ok) return checkedRoot
      const canonicalRoot = usableEntry.canonicalRoot
      interface ExaminedDir { readonly directory: string; readonly reason: string }
      const dirs = new Map<string, ExaminedDir>()
      const addDir = (directory: string, reason: string): void => {
        if (!withinRoot(root.path, directory, platform)) return
        const key = pathKey(directory, platform)
        const existing = dirs.get(key)
        if (existing === undefined) dirs.set(key, { directory, reason })
      }
      addDir(root.path, 'top-level')
      const currentDelivered = [...state.delivered.values()].filter(entry => entry.rootId === root.id && entry.rootIncarnation === root.incarnation && samePath(entry.root, root.path, platform) && !droppedDeliveryKeys.has(entry.key))
      for (const entry of currentDelivered) addDir(dirnamePath(entry.path, platform), entry.source === 'top-level' ? 'top-level' : 'delivered')
      for (const touch of resolvedTouches) {
        if (!withinRoot(root.path, touch.absolute, platform)) continue
        if (isExcludedInstructionPath(touch.absolute, exclusions)) continue
        const parent = safeParentDirectory(touch.absolute, platform)
        for (const ancestor of ancestorsUpTo(root.path, parent, platform)) addDir(ancestor, 'touched')
        touchedKeysToClear.add(touch.key)
      }
      const orderedDirs = [...dirs.values()].sort((left, right) => pathDepth(left.directory, platform) - pathDepth(right.directory, platform) || compareStrings(left.directory, right.directory))
      for (const examined of orderedDirs) {
        const scan = await scanDirectory({
          fs: options.fs,
          scope,
          root,
          canonicalRoot,
          directory: examined.directory,
          names: allNames,
          exclusions,
          maxSourceBytes,
          budget,
          nowMonoMs: nowMono,
          ...(options.logger === undefined ? {} : { logger: options.logger }),
          seenCanonical,
        })
        if (!scan.ok) return scan
        outcomes.push(...scan.value.outcomes)
        for (const outcome of scan.value.outcomes) {
          if (outcome.kind === 'budget-rejected' || outcome.kind === 'source-too-large') anyBudgetRejected ||= outcome.kind === 'budget-rejected'
        }
        const relativeDirectory = relativePathOf(root.path, examined.directory, platform) ?? ''
        const relDir = relativeDirectory === '' ? '.' : relativeDirectory
        for (const candidate of scan.value.deliveries) {
          const key = deliveredKey(root.path, root.id, root.incarnation, candidate.relativeDirectory, candidate.fileName, platform)
          const previous = state.delivered.get(key)
          if (previous !== undefined && previous.digest === candidate.digest && !droppedDeliveryKeys.has(key)) {
            continue
          }
          const content = `Instructions for additional workspace root ${root.path} (${candidate.path}):\n\n${candidate.content}`
          const messageBytes = utf8ByteLength(content)
          if (messageBytes > remaining) {
            outcomes.push({
              kind: 'budget-rejected',
              root: root.path,
              path: candidate.path,
              relativeDirectory: candidate.relativeDirectory,
              fileName: candidate.fileName,
              bytes: messageBytes,
              remaining,
            })
            anyBudgetRejected = true
            emitLog(options.logger, { feature: 'instructions', code: 'budget-rejected', message: `instruction file ${candidate.path} exceeds the remaining shared byte budget`, path: candidate.path, root: root.path, outcome: 'budget-rejected' })
            continue
          }
          remaining -= messageBytes
          const record: DeliveredRecord = {
            key,
            root: root.path,
            rootId: root.id,
            ...(root.incarnation === undefined ? {} : { rootIncarnation: root.incarnation }),
            relativeDirectory: candidate.relativeDirectory,
            fileName: candidate.fileName,
            path: candidate.path,
            canonicalPath: candidate.canonicalPath,
            digest: candidate.digest,
            bytes: candidate.bytes,
            source: candidate.source,
          }
          const message = createInstructionMessage({
            content,
            plugin: CONTEXT_PLUGIN_SOURCE,
            path: candidate.path,
            kind: 'instruction',
            root: root.path,
            digest: candidate.digest,
          })
          newRecords.push(record)
          deliveriesOut.push({
            root: root.path,
            path: candidate.path,
            relativeDirectory: candidate.relativeDirectory,
            fileName: candidate.fileName,
            digest: candidate.digest,
            bytes: candidate.bytes,
            message,
          })
          messages.push(message)
          outcomes.push({
            kind: 'delivered',
            root: root.path,
            path: candidate.path,
            relativeDirectory: candidate.relativeDirectory,
            fileName: candidate.fileName,
            digest: candidate.digest,
            bytes: candidate.bytes,
          })
        }
        void relDir
      }

      // Explicit withdrawal for a previously delivered file that vanished from
      // its directory. Probe errors do not withdraw; disappearance does.
      const deliveredForRoot = currentDelivered
      for (const entry of deliveredForRoot) {
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        const canonical = await options.fs.canonicalize(entry.path)
        let gone = false
        if (!canonical.ok) {
          if (canonical.error.code === 'not-found' || canonical.error.code === 'ENOENT' || canonical.error.code === 'ENOTDIR') gone = true
        } else if (!withinRoot(canonicalRoot, canonical.value, platform) || isExcludedInstructionPath(canonical.value, exclusions)) {
          gone = true
        } else {
          const stat = await options.fs.stat(canonical.value)
          if (!stat.ok) {
            if (stat.error.code === 'not-found' || stat.error.code === 'ENOENT' || stat.error.code === 'ENOTDIR') gone = true
          } else if (stat.value.kind !== 'file') {
            gone = true
          }
        }
        if (!gone) continue
        const replaced = newRecords.some(record => record.key === entry.key)
        if (replaced) continue
        removedDeliveryKeys.add(entry.key)
        withdrawals.push({ root: entry.root, path: entry.path, digest: entry.digest })
        messages.push(createInstructionMessage({
          content: `The instruction file ${entry.path} is no longer present in the additional workspace root ${entry.root}, so the instructions it supplied earlier no longer apply.`,
          plugin: CONTEXT_PLUGIN_SOURCE,
          path: entry.path,
          kind: 'withdrawal',
          root: entry.root,
          digest: entry.digest,
        }))
      }

      const firstSeen = state.activeRoots.get(rootK)?.firstSeen ?? (state.sequence + activeRootsUpdates.size + 1)
      const active: ActiveRoot = {
        root: root.path,
        rootId: root.id,
        ...(root.incarnation === undefined ? {} : { rootIncarnation: root.incarnation }),
        firstSeen,
      }
      if (state.activeRoots.get(rootK)?.rootId !== root.id || state.activeRoots.get(rootK)?.rootIncarnation !== root.incarnation) {
        activeRootsUpdates.set(rootK, active)
      } else {
        activeRootsUpdates.set(rootK, active)
      }
      const previousProvenance = provenanceMap.get(rootK)
      const deliveredNowMap = new Map<string, DeliveredRecord>()
      for (const entry of state.delivered.values()) {
        if (removedDeliveryKeys.has(entry.key) || droppedDeliveryKeys.has(entry.key)) continue
        if (entry.rootId === root.id && entry.rootIncarnation === root.incarnation && samePath(entry.root, root.path, platform)) deliveredNowMap.set(entry.key, entry)
      }
      for (const entry of newRecords) {
        if (entry.rootId === root.id && entry.rootIncarnation === root.incarnation && samePath(entry.root, root.path, platform)) deliveredNowMap.set(entry.key, entry)
      }
      const deliveredNow = [...deliveredNowMap.values()]
      provenanceMap.set(rootK, knownRootProvenance(
        root.path, root.id, root.incarnation, true,
        previousProvenance?.firstSeen ?? firstSeen,
        deliveredNow,
      ))
    }

    const clearTouches = !retryTouches && !anyBudgetRejected
    const evaluated = clearTouches ? evaluatedTouches : []
    const activeRoots = [...activeRootsUpdates.values()]
    const result: PreparePlan = {
      scope,
      messages,
      outcomes,
      deliveries: deliveriesOut,
      revocations,
      withdrawals,
      warnings,
      newRecords,
      removedDeliveryKeys: [...removedDeliveryKeys],
      droppedDeliveryKeys: [...droppedDeliveryKeys],
      activeRoots,
      removedActiveRoots: [...removedActiveRoots],
      withdrawnSet,
      withdrawnDelete,
      provenanceUpdates: [...provenanceMap.values()],
      evaluatedTouches: evaluated,
      clearTouches,
      emittedWarningIds,
    }
    void touchedKeysToClear
    return ok(result)
  }

  async function prepareStep(input: PrepareStepInput = {}): Promise<Result<PreparedStep>> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    const selection = sessionSelectorFromInput(input, options)
    const origin = input.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return fail('origin-required', 'prepareStep requires a Session origin')
    const sessionId = input.sessionId ?? selection?.sessionId ?? options.sessionId ?? origin.session
    const stateSelection = stateInputKey(input, options) ?? { sessionId }
    const state = stateForKey(stateSelection)
    const budget = budgetFor(input)

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (disposed) return fail('cancelled', 'the context feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
      const planned = await options.gate.run(providerRequest(origin, 'context.instructions.prepare'), budget, async (context: FeatureGateContext) => {
        return await planPreparation(state, context.scope, budget)
      })
      if (!planned.ok) return planned
      const plan = planned.value
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
      type PrepareCommit = Readonly<{ committed: false; stale: true; scope: FeatureScope }> | PreparedStep
      const delivered = await options.gate.run<PrepareCommit>(providerRequest(origin, 'context.instructions.deliver'), budget, async (context: FeatureGateContext): Promise<Result<PrepareCommit>> => {
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        if (!sameScopeIdentity(plan.scope, context.scope)) {
          return ok({ committed: false as const, stale: true as const, scope: context.scope })
        }
        if (disposed || isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
        // Commit is the single point that mutates process-local delivery state.
        for (const key of plan.removedDeliveryKeys) state.delivered.delete(key)
        for (const key of plan.droppedDeliveryKeys) state.delivered.delete(key)
        for (const record of plan.newRecords) state.delivered.set(record.key, record)
        for (const entry of plan.withdrawnSet) state.withdrawn.set(entry.key, entry.value)
        for (const identityKey of plan.withdrawnDelete) state.withdrawn.delete(identityKey)
        for (const key of plan.removedActiveRoots) state.activeRoots.delete(key)
        for (const active of plan.activeRoots) state.activeRoots.set(pathKey(active.root, context.scope.platform), active)
        state.provenance.clear()
        for (const provenance of plan.provenanceUpdates) state.provenance.set(pathKey(provenance.root, context.scope.platform), provenance)
        for (const warningId of plan.emittedWarningIds) state.emittedWarnings.add(warningId)
        if (plan.clearTouches) {
          for (const key of plan.evaluatedTouches) state.touched.delete(key)
        }
        state.sequence += 1
        const known = provenanceFromState(state)
        const result: PreparedStep = {
          sessionId,
          messages: plan.messages,
          outcomes: plan.outcomes,
          deliveries: plan.deliveries,
          revocations: plan.revocations,
          withdrawals: plan.withdrawals,
          warnings: plan.warnings,
          knownRoots: known,
          scopeIncarnation: context.scope.incarnation,
          revision: context.scope.revision,
          staleDropped: false,
        }
        return ok(result)
      })
      if (!delivered.ok) return delivered
      if ('committed' in delivered.value && delivered.value.committed === false) continue
      return ok(delivered.value as PreparedStep)
    }
    return fail('context-stale', 'the workspace scope changed while preparing the instruction step')
  }

  async function reviewSnapshot(input: ReviewSnapshotInput): Promise<Result<ReviewInstructionSnapshot>> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    const selection = sessionSelectorFromInput(input, options)
    const origin = input.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return fail('origin-required', 'reviewSnapshot requires a Session origin')
    const budget = budgetFor(input)
    const strict = input.strict === true
    const maxBytes = currentMaxBytes()
    let admittedScope: FeatureScope | undefined
    const planned = await options.gate.run(providerRequest(origin, 'context.reviewSnapshot'), budget, async (context: FeatureGateContext) => {
      const scope = context.scope
      admittedScope = scope
      const platform = scope.platform
      const exclusions = optionsExclusions(scope)
      const probed = await probeAvailableRoots(scope, options.fs, budget, nowMono)
      if (!probed.ok) return probed
      const usable = probed.value.filter(entry => entry.usable)
      if (strict) {
        const bad = probed.value.find(entry => !entry.usable)
        if (bad !== undefined) return fail('review-probe-failed', `review snapshot could not prove root ${bad.root.path}: ${bad.reason}`)
      }
      const cwd = input.effectiveCwd ?? scope.effectiveCwd ?? scope.primaryRoot
      const triggerPaths = [
        ...(input.targetPaths ?? []),
        ...(input.paths ?? []),
        ...(typeof input.target === 'string' ? [input.target] : input.target ?? []),
      ]
      const activePaths = [...(input.activePaths ?? []), ...(input.activeChain ?? [])]
      const instructions: ReviewInstruction[] = []
      const outcomes: InstructionOutcome[] = []
      const roots: Array<Readonly<{ root: string; rootId: Id; rootIncarnation?: Id }>> = []
      let totalBytes = 0
      let remaining = maxBytes
      const seenCanonical = new Set<string>()
      for (const entry of usable) {
        const root = entry.root
        roots.push({ root: root.path, rootId: root.id, ...(root.incarnation === undefined ? {} : { rootIncarnation: root.incarnation }) })
        const dirs = new Map<string, Readonly<{ directory: string; triggers: Set<string> }>>()
        const addDir = (directory: string, trigger: string): void => {
          if (!withinRoot(root.path, directory, platform)) return
          const key = pathKey(directory, platform)
          const existing = dirs.get(key)
          if (existing === undefined) dirs.set(key, { directory, triggers: new Set([trigger]) })
          else existing.triggers.add(trigger)
        }
        addDir(root.path, 'top-level')
        if (withinRoot(root.path, cwd, platform)) {
          for (const ancestor of ancestorsUpTo(root.path, cwd, platform)) addDir(ancestor, 'effective-cwd')
        }
        for (const candidate of [...triggerPaths, ...activePaths]) {
          const resolved = resolvePath(cwd, candidate, platform)
          if (!withinRoot(root.path, resolved, platform)) continue
          const trigger = triggerPaths.includes(candidate) ? 'target' : 'active'
          addDir(dirnamePath(resolved, platform), trigger)
          if (isExcludedInstructionPath(resolved, exclusions)) continue
          const stat = await options.fs.stat(resolved)
          if (stat.ok && stat.value.kind === 'directory') addDir(resolved, trigger)
          else if (!stat.ok && strict && stat.error.code !== 'not-found' && stat.error.code !== 'ENOENT') {
            return fail('review-probe-failed', `review snapshot could not probe ${resolved}: ${stat.error.code}`)
          }
        }
        const ordered = [...dirs.values()].sort((left, right) => pathDepth(left.directory, platform) - pathDepth(right.directory, platform) || compareStrings(left.directory, right.directory))
        for (const dir of ordered) {
          const scan = await scanDirectory({
            fs: options.fs,
            scope,
            root,
            canonicalRoot: entry.canonicalRoot,
            directory: dir.directory,
            names: allNames,
            exclusions,
            maxSourceBytes,
            budget,
            nowMonoMs: nowMono,
            ...(options.logger === undefined ? {} : { logger: options.logger }),
            seenCanonical,
          })
          if (!scan.ok) {
            if (scan.error.code === 'cancelled' || scan.error.code === 'timeout') return scan
            if (strict) return fail('review-probe-failed', scan.error.message)
            continue
          }
          outcomes.push(...scan.value.outcomes)
          if (strict) {
            const unreadable = scan.value.outcomes.find(outcome => outcome.kind === 'unreadable')
            if (unreadable !== undefined) return fail('review-probe-failed', `review snapshot could not probe ${unreadable.path}: ${unreadable.reason}`)
            const tooLarge = scan.value.outcomes.find(outcome => outcome.kind === 'source-too-large')
            if (tooLarge !== undefined) return fail('review-budget-exceeded', `review snapshot source exceeds the configured source budget: ${tooLarge.path}`)
          }
          for (const candidate of scan.value.deliveries) {
            const bytes = utf8ByteLength(candidate.content)
            if (bytes > remaining) {
              outcomes.push({
                kind: 'budget-rejected',
                root: root.path,
                path: candidate.path,
                relativeDirectory: candidate.relativeDirectory,
                fileName: candidate.fileName,
                bytes,
                remaining,
              })
              if (strict) return fail('review-budget-exceeded', `review snapshot exceeds the shared instruction byte budget at ${candidate.path}`)
              continue
            }
            remaining -= bytes
            totalBytes += bytes
            instructions.push({
              root: root.path,
              rootId: root.id,
              ...(root.incarnation === undefined ? {} : { rootIncarnation: root.incarnation }),
              path: candidate.path,
              relativeDirectory: candidate.relativeDirectory,
              fileName: candidate.fileName,
              digest: candidate.digest,
              text: candidate.content,
              bytes,
              source: candidate.source,
              triggers: [...dir.triggers].sort(compareStrings),
            })
          }
        }
      }
      if (strict && totalBytes > maxBytes) return fail('review-budget-exceeded', 'review snapshot exceeds the shared instruction byte budget')
      return ok({ instructions, totalBytes, outcomes, roots, scopeIncarnation: scope.incarnation })
    })
    if (!planned.ok) return planned
    const initialScope = admittedScope
    if (initialScope === undefined) return fail('context-stale', 'the workspace scope changed while scanning review instructions')
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    return await options.gate.run(providerRequest(origin, 'context.reviewSnapshot.deliver'), budget, async (context: FeatureGateContext) => {
      if (disposed) return fail('cancelled', 'the context feature is disposed')
      if (!sameScopeIdentity(initialScope, context.scope)) {
        return fail('context-stale', 'the workspace scope changed while scanning review instructions')
      }
      return ok(planned.value)
    })
  }

  function resolveStateForActivity(input: Readonly<{ sessionId?: string; origin?: OriginRef; session?: object }> | undefined): InstructionSessionState | undefined {
    const selection = stateInputKey(input, options)
    if (selection === undefined) return undefined
    return stateForKey(selection)
  }

  function recordToolCall(call: ContextToolCallInput): Result<ToolEventOutcome> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    const state = resolveStateForActivity(call)
    if (state === undefined) return fail('origin-required', 'recordToolCall requires a Session origin or sessionId')
    if (typeof call.callId !== 'string' || call.callId.length === 0 || typeof call.tool !== 'string') {
      return ok({ accepted: false, phase: 'call', touched: false, reason: 'invalid-call' })
    }
    if (state.pendingCalls.size >= MAX_PENDING_CALLS) {
      const oldest = state.pendingCalls.keys().next()
      if (!oldest.done) state.pendingCalls.delete(oldest.value)
    }
    state.pendingCalls.set(call.callId, {
      callId: call.callId,
      tool: call.tool,
      ...(call.args === undefined ? {} : { args: call.args }),
      ...(call.arguments === undefined ? {} : { arguments: call.arguments }),
      ...(call.path === undefined ? {} : { path: call.path }),
      ...(call.filePath === undefined ? {} : { filePath: call.filePath }),
      ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
    })
    return ok({ accepted: true, phase: 'call', touched: false })
  }

  function addTouched(state: InstructionSessionState, path: string, cwd: string | undefined): void {
    const key = pathKey(path, /^[A-Za-z]:[\\/]/u.test(path) ? 'win32' : 'linux')
    if (state.touched.has(key)) return
    if (state.touched.size >= MAX_TOUCHED_PATHS) return
    state.touched.set(key, { path, ...(cwd === undefined ? {} : { cwd }) })
  }

  function recordToolResult(result: ContextToolResultInput): Result<ToolEventOutcome> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    const state = resolveStateForActivity(result)
    if (state === undefined) return fail('origin-required', 'recordToolResult requires a Session origin or sessionId')
    if (typeof result.callId !== 'string' || result.callId.length === 0) {
      return ok({ accepted: false, phase: 'result', touched: false, reason: 'invalid-call' })
    }
    const pending = state.pendingCalls.get(result.callId)
    state.pendingCalls.delete(result.callId)
    const failed = parseToolFailureFlags(result)
    if (failed) return ok({ accepted: true, phase: 'result', touched: false, reason: 'failed' })
    const tool = result.tool ?? pending?.tool
    if (tool === undefined || !toolTouchesFile(tool)) {
      return ok({ accepted: true, phase: 'result', touched: false, reason: 'tool-not-whitelisted' })
    }
    const path = result.path ?? result.filePath ?? pending?.path ?? pending?.filePath
      ?? touchedPathOfToolCall(tool, pending?.args ?? pending?.arguments ?? result.args ?? result.arguments)
    if (path === undefined) return ok({ accepted: true, phase: 'result', touched: false, reason: 'no-path' })
    const cwd = result.cwd ?? pending?.cwd
    addTouched(state, path, cwd)
    return ok({ accepted: true, phase: 'result', touched: true, path })
  }

  function recordToolEvent(event: ContextToolEvent): Result<ToolEventOutcome> {
    let normalized: ContextToolEvent = event
    if (isRecord(event.data) && (event.type === 'tool/call' || event.type === 'tool/result')) {
      const data = event.data
      if (event.type === 'tool/call') {
        const callId = typeof data['callId'] === 'string' ? data['callId'] : event.callId
        const tool = typeof data['name'] === 'string' ? data['name'] : event.tool
        const args = data['arguments'] ?? event.args
        normalized = {
          ...event,
          ...(callId === undefined ? {} : { callId }),
          ...(tool === undefined ? {} : { tool }),
          ...(args === undefined ? {} : { args }),
        }
      } else {
        const message = isRecord(data['message']) ? data['message'] : undefined
        const source = message !== undefined && isRecord(message['source']) ? message['source'] : undefined
        const callId = typeof data['callId'] === 'string'
          ? data['callId']
          : typeof source?.['callId'] === 'string' ? source['callId'] : event.callId
        const tool = typeof data['tool'] === 'string' ? data['tool'] : typeof data['name'] === 'string' ? data['name'] : event.tool
        const pathValue = typeof data['path'] === 'string' ? data['path'] : typeof data['filePath'] === 'string' ? data['filePath'] : undefined
        const argsValue = data['arguments'] ?? data['args']
        const isError = (data['error'] !== undefined && data['error'] !== null)
          || message?.['isError'] === true || messageContentFailed(message)
          || data['isError'] === true || data['failed'] === true
        normalized = {
          ...event,
          ...(callId === undefined ? {} : { callId }),
          ...(tool === undefined ? {} : { tool }),
          ...(pathValue === undefined ? {} : { path: pathValue }),
          ...(argsValue === undefined ? {} : { args: argsValue }),
          isError,
          error: data['error'] ?? event.error,
        }
      }
    }
    const isResult = normalized.phase === 'result' || normalized.type === 'tool/result'
      || normalized.success !== undefined || normalized.failed !== undefined || normalized.isError !== undefined || normalized.error !== undefined
    if (!isResult) {
      if (normalized.callId === undefined || normalized.tool === undefined) {
        const tool = normalized.tool ?? normalized.name
        if (tool === undefined) return ok({ accepted: false, phase: 'call', touched: false, reason: 'invalid-event' })
      }
      return recordToolCall({
        callId: normalized.callId ?? '',
        tool: normalized.tool ?? normalized.name ?? '',
        ...(normalized.args === undefined ? {} : { args: normalized.args }),
        ...(typeof normalized.arguments === 'string' ? { arguments: normalized.arguments } : normalized.arguments === undefined ? {} : { args: normalized.arguments }),
        ...(normalized.path === undefined ? {} : { path: normalized.path }),
        ...(normalized.filePath === undefined ? {} : { filePath: normalized.filePath }),
        ...(normalized.cwd === undefined ? {} : { cwd: normalized.cwd }),
        ...(normalized.sessionId === undefined ? {} : { sessionId: normalized.sessionId }),
        ...(normalized.origin === undefined ? {} : { origin: normalized.origin }),
        ...(normalized.session === undefined ? {} : { session: normalized.session }),
      })
    }
    const directTool = normalized.tool ?? normalized.name
    if ((normalized.callId === undefined || normalized.callId.length === 0) && directTool !== undefined) {
      const directPath = normalized.path ?? normalized.filePath
        ?? touchedPathOfToolCall(directTool, normalized.args ?? normalized.arguments)
      if (directPath === undefined) return ok({ accepted: false, phase: 'result', touched: false, reason: 'no-path' })
      const failed = parseToolFailureFlags(normalized)
      if (failed) return ok({ accepted: true, phase: 'result', touched: false, reason: 'failed' })
      if (!toolTouchesFile(directTool)) return ok({ accepted: true, phase: 'result', touched: false, reason: 'tool-not-whitelisted' })
      const state = resolveStateForActivity(normalized)
      if (state === undefined) return fail('origin-required', 'recordToolEvent requires a Session origin or sessionId')
      addTouched(state, directPath, normalized.cwd)
      return ok({ accepted: true, phase: 'result', touched: true, path: directPath })
    }
    if (normalized.callId === undefined || normalized.callId.length === 0) {
      return ok({ accepted: false, phase: 'result', touched: false, reason: 'invalid-event' })
    }
    return recordToolResult({
      callId: normalized.callId,
      ...(normalized.success === undefined ? {} : { success: normalized.success }),
      ...(normalized.isError === undefined ? {} : { isError: normalized.isError }),
      ...(normalized.failed === undefined ? {} : { failed: normalized.failed }),
      ...(normalized.error === undefined ? {} : { error: normalized.error }),
      ...(directTool === undefined ? {} : { tool: directTool }),
      ...(normalized.args === undefined ? {} : { args: normalized.args }),
      ...(normalized.arguments === undefined ? {} : { arguments: typeof normalized.arguments === 'string' ? normalized.arguments : JSON.stringify(normalized.arguments) }),
      ...(normalized.path === undefined ? {} : { path: normalized.path }),
      ...(normalized.filePath === undefined ? {} : { filePath: normalized.filePath }),
      ...(normalized.cwd === undefined ? {} : { cwd: normalized.cwd }),
      ...(normalized.sessionId === undefined ? {} : { sessionId: normalized.sessionId }),
      ...(normalized.origin === undefined ? {} : { origin: normalized.origin }),
      ...(normalized.session === undefined ? {} : { session: normalized.session }),
    })
  }

  function recordOpsActivity(
    items: OpsActivityItem | readonly OpsActivityItem[],
    input?: string | ContextSessionSelector,
  ): Result<Readonly<{ outcomes: readonly OpsActivityOutcome[]; warnings: readonly OpsActivityWarning[] }>> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    const list = Array.isArray(items) ? items : [items as OpsActivityItem]
    const selectorInput: ContextSessionSelector | undefined = typeof input === 'string' ? { sessionId: input } : input
    const outcomes: OpsActivityOutcome[] = []
    const warningsOut: OpsActivityWarning[] = []
    for (const item of list) {
      const rawItem: unknown = item
      if (!isRecord(rawItem) || typeof rawItem['id'] !== 'string' || rawItem['id'].length === 0) return fail('invalid-ops-activity', 'OPS activity requires a non-empty id')
      const selection = item.origin !== undefined || item.sessionId !== undefined || item.session !== undefined
        ? {
            ...(item.origin === undefined ? {} : { origin: item.origin }),
            ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
            ...(item.session === undefined ? {} : { session: item.session }),
          }
        : selectorInput
      const state = resolveStateForActivity(selection)
      if (state === undefined) return fail('origin-required', 'recordOpsActivity requires a Session origin or sessionId')
      if (item.live !== true) {
        outcomes.push({ id: item.id, outcome: 'excluded' })
        continue
      }
      const rawMeta = item as unknown
      const meta = isRecord(rawMeta) ? rawMeta : {}
      const fingerprintOk = item.fingerprintOk !== false && item.fingerprintFailed !== true
        && !(typeof item.fingerprint === 'boolean' && item.fingerprint === false)
        && !(isRecord(item.fingerprint) && item.fingerprint['ok'] === false)
      const snapshotOk = item.snapshotOk !== false && item.snapshotFailed !== true
        && !(typeof item.snapshot === 'boolean' && item.snapshot === false)
        && !(isRecord(item.snapshot) && item.snapshot['ok'] === false)
      const incomplete = item.complete !== true || item.failed === true || !fingerprintOk || !snapshotOk
        || item.activityIncomplete === true || meta['failed'] === true
      if (incomplete) {
        const paths = [...collectOpsPaths(item)]
        const warning: OpsActivityWarning = {
          code: OPS_ACTIVITY_INCOMPLETE_CODE,
          activityId: item.id,
          message: warningMessage(item.id),
          ...(paths.length === 0 ? {} : { paths }),
        }
        if (state.opsWarnings.size >= MAX_OPS_WARNINGS && !state.opsWarnings.has(item.id)) {
          const oldest = state.opsWarnings.keys().next()
          if (!oldest.done) state.opsWarnings.delete(oldest.value)
        }
        state.opsWarnings.set(item.id, warning)
        state.opsStatusIncomplete = true
        warningsOut.push(warning)
        outcomes.push({ id: item.id, outcome: 'incomplete', warning })
        continue
      }
      const paths = collectOpsPaths(item)
      for (const path of paths) addTouched(state, path, item.cwd)
      outcomes.push({ id: item.id, outcome: 'touched', ...(paths.length === 0 ? {} : { paths }) })
    }
    return ok({ outcomes, warnings: warningsOut })
  }

  function collectOpsPaths(item: OpsActivityItem): readonly string[] {
    const result: string[] = []
    const seen = new Set<string>()
    const add = (value: string): void => {
      const trimmed = value.trim()
      if (trimmed.length === 0 || seen.has(trimmed)) return
      seen.add(trimmed)
      result.push(trimmed)
    }
    for (const path of [...(item.paths ?? []), ...(item.files ?? []), ...(item.touched ?? [])]) add(path)
    for (const target of item.targets ?? []) {
      if (typeof target === 'string') add(target)
      else {
        const value = target.path ?? target.filePath ?? target.absolutePath ?? target.target
        if (value !== undefined) add(value)
        if (target.cwd !== undefined) add(target.cwd)
      }
    }
    return result
  }

  function incompleteOpsWarnings(input?: string | ContextSessionSelector): readonly OpsActivityWarning[] {
    const selector = typeof input === 'string' ? { sessionId: input } : input
    const selection = typeof input === 'string'
      ? { sessionId: input }
      : stateInputKey(selector, options)
    if (selection === undefined) return []
    const state = states.get(selection.sessionId)
    if (state === undefined) return []
    return [...state.opsWarnings.values()].sort((left, right) => compareStrings(left.activityId, right.activityId))
  }

  function opsActivityStatus(input?: string | ContextSessionSelector): Readonly<{ incomplete: boolean; warnings: readonly OpsActivityWarning[] }> {
    const warnings = incompleteOpsWarnings(input)
    return { incomplete: warnings.length > 0, warnings }
  }

  function listKnownRoots(input?: string | ContextSessionSelector): readonly KnownRootProvenance[] {
    const selection = typeof input === 'string' ? { sessionId: input } : stateInputKey(input, options)
    if (selection === undefined) return []
    const state = states.get(selection.sessionId)
    return state === undefined ? [] : provenanceFromState(state)
  }

  function resumeSession(input?: string | ContextSessionSelector): Result<Readonly<{ reset: true; sessionId: string }>> {
    const selection = typeof input === 'string' ? { sessionId: input } : stateInputKey(input, options)
    if (selection === undefined) return fail('origin-required', 'resumeSession requires a Session identity')
    states.delete(selection.sessionId)
    return ok({ reset: true, sessionId: selection.sessionId })
  }

  function dispose(): void {
    disposed = true
    states.clear()
  }

  return {
    systemPromptContext,
    renderSystemPromptContext: systemPromptContext,
    publishSystemPromptContext: systemPromptContext,
    publishedSystemPromptContext,
    prepareStep,
    reviewSnapshot,
    snapshot: reviewSnapshot,
    recordToolEvent,
    recordToolCall,
    recordToolResult,
    recordOpsActivity,
    incompleteOpsWarnings,
    opsActivityStatus,
    listKnownRoots,
    knownRoots: listKnownRoots,
    resumeSession,
    dispose,
  }
}

export { renderTopologyContext }
