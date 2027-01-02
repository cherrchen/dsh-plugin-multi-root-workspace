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
  sameContextScope,
  samePath,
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

type TouchIdentity = Readonly<{ root: string; id: Id; incarnation: Id; absolute: string; platform: Platform }>
type TouchedRecord = Readonly<{ path: string; cwd?: string; identity?: TouchIdentity }>
type Receipt = () => (Omit<TouchIdentity, 'absolute'> & { components: readonly string[] }) | undefined
type Observation = { identity?: TouchIdentity; take?: Receipt; confirmed?: () => TouchIdentity | undefined }
type ActivityGate = FeatureGate & { observeActivity?(call: ContextToolCallInput): Receipt | undefined }

function sameTouch(identity: TouchIdentity, root: FeatureScopeRoot, platform: Platform): boolean {
  return identity.platform === platform && identity.id === root.id && identity.incarnation === root.incarnation &&
    samePath(identity.root, root.path, platform)
}

type PendingToolCall = Readonly<{ observation?: Observation; callId: string; tool: string; args?: unknown; arguments?: string; path?: string; filePath?: string; cwd?: string }>
type PendingGroup = { firstUse: boolean; single?: PendingToolCall; outstanding: number; sequences: Set<number> }
type ActiveRoot = Readonly<{ platform: Platform; root: string; rootId: Id; rootIncarnation?: Id; firstSeen: number }>

type InstructionSessionState = {
  sessionId: string
  token?: object
  lifetime?: string
  delivered: Map<string, DeliveredRecord>
  touched: Map<string, TouchedRecord>
  seenCalls: Set<string>
  pendingCalls: Map<string, PendingGroup>
  pendingOverflow?: boolean
  activeRoots: Map<string, ActiveRoot>
  withdrawn: Map<string, { root: string; rootId: Id; rootIncarnation?: Id }>
  provenance: Map<string, KnownRootProvenance>
  opsWarnings: Map<string, OpsActivityWarning>
  emittedWarnings: Set<string>
  opsStatusIncomplete: boolean
  lastTopology?: TopologyContextContribution
  lastTopologyOrder?: number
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
    seenCalls: new Set(),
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

type StateKey = Readonly<{ sessionId: string; token?: object; lifetime?: string }>

function stateInputKey(input: Readonly<{ origin?: OriginRef; sessionId?: string; session?: object }> | undefined, options: ContextFeatureOptions): StateKey | undefined {
  const sessionId = input?.sessionId ?? options.sessionId ?? input?.origin?.session ?? options.origin?.session
  if (sessionId === undefined) return undefined
  const origin = input?.origin ?? options.origin
  return { sessionId, ...(input?.session === undefined ? {} : { token: input.session }),
    ...(origin === undefined ? {} : { lifetime: JSON.stringify([origin.hostRun, origin.epoch]) }) }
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
  if (scope.authority !== 'available') {
    return ok(scope.roots.map(root => ({
      root, canonicalRoot: root.path, usable: false, reason: 'root-authority-unavailable',
    })))
  }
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

async function deliveredFileGone(input: Readonly<{
  fs: ContextFsPort
  entry: DeliveredRecord
  canonicalRoot: string
  platform: Platform
  exclusions: InstructionPathExclusions
  budget: Budget
  nowMonoMs: () => number
}>): Promise<Result<boolean>> {
  const checked = checkBudgetNow(input.budget, input.nowMonoMs)
  if (!checked.ok) return checked
  const canonical = await input.fs.canonicalize(input.entry.path)
  if (!canonical.ok) {
    const code = canonical.error.code
    return ok(code === 'not-found' || code === 'ENOENT' || code === 'ENOTDIR')
  }
  if (!withinRoot(input.canonicalRoot, canonical.value, input.platform) ||
    isExcludedInstructionPath(canonical.value, input.exclusions)) return ok(true)
  const stat = await input.fs.stat(canonical.value)
  if (!stat.ok) {
    const code = stat.error.code
    return ok(code === 'not-found' || code === 'ENOENT' || code === 'ENOTDIR')
  }
  return ok(stat.value.kind !== 'file')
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
  const resetGenerations = new Map<string, number>()
  let nextTopologyOrder = 0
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

  const matchesState = (selection: StateKey, state: InstructionSessionState) =>
    (selection.token === undefined || state.token === undefined || selection.token === state.token) &&
    (selection.lifetime === undefined || state.lifetime === undefined || selection.lifetime === state.lifetime)
  const resetGenerationOf = (sessionId: string): number => resetGenerations.get(sessionId) ?? 0
  const bumpResetGeneration = (sessionId: string): void => {
    resetGenerations.set(sessionId, resetGenerationOf(sessionId) + 1)
  }
  function releasePending(state: InstructionSessionState) {
    for (const pending of state.pendingCalls.values()) pending.single?.observation?.take?.()
    state.pendingCalls.clear()
  }
  const stateForKey = (selection: StateKey): InstructionSessionState => {
    let state = states.get(selection.sessionId)
    if (state !== undefined && !matchesState(selection, state)) {
      releasePending(state)
      bumpResetGeneration(selection.sessionId)
      state = undefined
    }
    if (state === undefined) {
      state = newState(selection.sessionId)
      states.set(selection.sessionId, state)
    }
    if (selection.lifetime !== undefined) state.lifetime = selection.lifetime
    if (state.token === undefined && selection.token !== undefined) state.token = selection.token
    return state
  }

  const optionsExclusions = (scope: FeatureScope): InstructionPathExclusions => ({
    primaryRoot: scope.primaryRoot,
    ...(options.dshHome === undefined ? {} : { dshHome: options.dshHome }),
    ...(excludedPaths.length === 0 ? {} : { excludedPaths }),
    platform: scope.platform,
  })

  function publishTopology(
    stateSelection: StateKey | undefined,
    initialState: InstructionSessionState | undefined,
    initialReset: number | undefined,
    order: number,
    contribution: TopologyContextContribution,
  ): Result<TopologyContextContribution> {
    if (stateSelection === undefined) return ok(contribution)
    const sessionId = stateSelection.sessionId
    if (initialReset !== undefined && resetGenerationOf(sessionId) !== initialReset) {
      return fail('context-stale', 'the session ledger was reset before the topology could be published')
    }
    const existing = states.get(sessionId)
    if (existing === undefined) {
      if (initialState !== undefined) {
        return fail('context-stale', 'the session ledger changed before the topology could be published')
      }
      const created = newState(sessionId)
      if (stateSelection.lifetime !== undefined) created.lifetime = stateSelection.lifetime
      if (stateSelection.token !== undefined) created.token = stateSelection.token
      created.lastTopologyOrder = order
      created.lastTopology = contribution
      states.set(sessionId, created)
      return ok(contribution)
    }
    if (initialState !== undefined && existing !== initialState) {
      return fail('context-stale', 'the session ledger was replaced before the topology could be published')
    }
    if (!matchesState(stateSelection, existing)) {
      // A trusted new lifecycle that observed the old ledger at request start
      // may replace it. A request that started before that ledger existed, or
      // observed a different ledger, is stale and must not replace it.
      if (initialState === undefined) {
        return fail('context-stale', 'the topology request no longer owns the session ledger')
      }
      releasePending(existing)
      bumpResetGeneration(sessionId)
      const created = newState(sessionId)
      if (stateSelection.lifetime !== undefined) created.lifetime = stateSelection.lifetime
      if (stateSelection.token !== undefined) created.token = stateSelection.token
      created.lastTopologyOrder = order
      created.lastTopology = contribution
      states.set(sessionId, created)
      return ok(contribution)
    }
    if (existing.lastTopologyOrder !== undefined && order < existing.lastTopologyOrder) {
      return fail('context-stale', 'a newer topology request already published for this session')
    }
    if (stateSelection.lifetime !== undefined) existing.lifetime = stateSelection.lifetime
    if (existing.token === undefined && stateSelection.token !== undefined) existing.token = stateSelection.token
    existing.lastTopologyOrder = order
    existing.lastTopology = contribution
    return ok(contribution)
  }

  async function systemPromptContext(input: ContextSessionSelector & TopologyContextInput = {}): Promise<Result<TopologyContextContribution>> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    if (isSignalAborted(input.signal)) return fail('cancelled', 'the topology request was cancelled')
    const selection = sessionSelectorFromInput(input, options)
    const origin = input.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return fail('origin-required', 'systemPromptContext requires a Session origin')
    const budget = budgetFor(input)
    const selectionKey = selectSessionInput(input, { origin, ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }) })
    const stateSelection = selectionKey === undefined ? undefined : (stateInputKey(input, options) ?? { sessionId: selectionKey.sessionId })
    const initialState = stateSelection === undefined ? undefined : states.get(stateSelection.sessionId)
    const initialReset = stateSelection === undefined ? undefined : resetGenerationOf(stateSelection.sessionId)
    const topologyOrder = ++nextTopologyOrder
    const result = await options.gate.run(providerRequest(origin, 'context.systemPrompt.context'), budget, async (context: FeatureGateContext) => {
      if (disposed) return fail('cancelled', 'the context feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the topology request was cancelled')
      const contribution = buildTopologyContribution({ ...input, scope: context.scope })
      const checked = checkBudgetNow(budget, nowMono)
      if (!checked.ok) return checked
      return ok(contribution)
    })
    if (!result.ok) return result
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    if (isSignalAborted(input.signal)) return fail('cancelled', 'the topology request was cancelled')
    const finalBudget = checkBudgetNow(budget, nowMono)
    if (!finalBudget.ok) return finalBudget
    return publishTopology(stateSelection, initialState, initialReset, topologyOrder, result.value)
  }

  function publishedSystemPromptContext(input?: string | Readonly<{ sessionId?: string; origin?: OriginRef }>): TopologyContextContribution | undefined {
    if (input === undefined) {
      if (options.sessionId !== undefined) return states.get(options.sessionId)?.lastTopology
      if (options.origin !== undefined) return states.get(options.origin.session)?.lastTopology
      return undefined
    }
    if (typeof input === 'string') return states.get(input)?.lastTopology
    const sessionId = input.sessionId ?? input.origin?.session ?? options.sessionId ?? options.origin?.session
    if (sessionId === undefined) return undefined
    const state = states.get(sessionId)
    return state && matchesState(stateInputKey(input, options) ?? { sessionId }, state) ? state.lastTopology : undefined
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
    for (const entry of state.delivered.values()) {
      const k = pathKey(entry.root, platform)
      const list = currentDeliveredByRoot.get(k) ?? []
      list.push(entry)
      currentDeliveredByRoot.set(k, list)
    }
    const knownRootsBeingWithdrawn = new Map<string, Readonly<{ root: string; rootId: Id; rootIncarnation?: Id }>>()
    for (const record of state.activeRoots.values()) {
      const k = pathKey(record.root, platform)
      const current = usableByKey.get(k)
      if (current === undefined || current.root.id !== record.rootId || current.root.incarnation !== record.rootIncarnation) {
        knownRootsBeingWithdrawn.set(k, {
          root: record.root,
          rootId: record.rootId,
          ...(record.rootIncarnation === undefined ? {} : { rootIncarnation: record.rootIncarnation }),
        })
      }
    }
    for (const entry of state.delivered.values()) {
      const k = pathKey(entry.root, platform)
      const current = usableByKey.get(k)
      if (!current || current.root.id !== entry.rootId || current.root.incarnation !== entry.rootIncarnation) {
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
      const oldDeliveries = currentDeliveredByRoot.get(k) ?? []
      for (const deliveryKey of oldDeliveries) removedDeliveryKeys.add(deliveryKey.key)
      const alreadyWithdrawn = state.withdrawn.has(identityKey)
      // Only real delivered content is revoked. A root that never supplied an
      // instruction file has nothing to retract, even when its grant turns over.
      if (!alreadyWithdrawn && oldDeliveries.length > 0) {
        const currentRoot = usableByKey.get(k)
        const replaced = currentRoot !== undefined
        const reason = replaced ? 'replaced' : unavailableReasons.get(k) ?? 'removed'
        const gonePaths: string[] = []
        // Probe old delivered files only under a current valid authorization for
        // this path. A lost, removed or redirected root is revoked from the
        // delivery ledger without touching the withdrawn path or claiming that
        // its files disappeared from disk.
        if (currentRoot !== undefined) {
          for (const entry of oldDeliveries) {
            const gone = await deliveredFileGone({
              fs: options.fs, entry, canonicalRoot: currentRoot.canonicalRoot, platform, exclusions, budget, nowMonoMs: nowMono,
            })
            if (!gone.ok) return gone
            if (!gone.value) continue
            gonePaths.push(entry.path)
            withdrawals.push({ root: entry.root, path: entry.path, digest: entry.digest })
          }
        }
        const goneText = gonePaths.length === 0
          ? ''
          : gonePaths.length === 1
            ? ` The instruction file ${gonePaths[0]} is no longer present, so the instructions it supplied earlier no longer apply.`
            : ` The instruction files ${gonePaths.join(', ')} are no longer present, so the instructions they supplied earlier no longer apply.`
        revocations.push({ root: known.root, rootId: known.rootId, ...(known.rootIncarnation === undefined ? {} : { rootIncarnation: known.rootIncarnation }), reason })
        messages.push(createInstructionMessage({
          content: replaced
            ? `The previous authorization for ${known.root} has ended. Disregard instructions supplied under that authorization.${goneText}`
            : `The directory ${known.root} is no longer an additional root of this session's workspace. Any instructions previously supplied for it in this conversation no longer apply, and it is no longer writable here.${goneText}`,
          plugin: CONTEXT_PLUGIN_SOURCE,
          path: known.root,
          kind: 'revocation',
          root: known.root,
        }))
        withdrawnSet.push({
          key: identityKey,
          value: { root: known.root, rootId: known.rootId, ...(known.rootIncarnation === undefined ? {} : { rootIncarnation: known.rootIncarnation }) },
        })
      }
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
      return { identity: entry.identity, key: `${entry.path}\u0000${entry.cwd ?? ''}`, absolute }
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
      const currentDelivered = [...state.delivered.values()].filter(entry => entry.rootId === root.id && entry.rootIncarnation === root.incarnation && samePath(entry.root, root.path, platform))
      for (const entry of currentDelivered) addDir(dirnamePath(entry.path, platform), entry.source === 'top-level' ? 'top-level' : 'delivered')
      for (const touch of resolvedTouches) {
        if (touch.identity && !sameTouch(touch.identity, root, platform)) continue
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
          if (previous !== undefined && previous.digest === candidate.digest) {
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
        const gone = await deliveredFileGone({
          fs: options.fs, entry, canonicalRoot, platform, exclusions, budget, nowMonoMs: nowMono,
        })
        if (!gone.ok) return gone
        if (!gone.value) continue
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
        platform,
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
        if (removedDeliveryKeys.has(entry.key)) continue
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
    const budget = budgetFor(input)
    const initialReset = resetGenerationOf(sessionId)
    const initialObserved = states.get(sessionId)
    let carriedState: InstructionSessionState | undefined
    let carriedReset: number | undefined

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (disposed) return fail('cancelled', 'the context feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
      if (carriedState !== undefined && (
        states.get(sessionId) !== carriedState
        || resetGenerationOf(sessionId) !== carriedReset
        || !matchesState(stateSelection, carriedState)
      )) {
        return fail('context-stale', 'the instruction ledger changed during preparation')
      }
      const planned = await options.gate.run(providerRequest(origin, 'context.instructions.prepare'), budget, async (context: FeatureGateContext) => {
        // An unadmitted selector must never replace another Session's ledger.
        if (disposed) return fail('cancelled', 'the context feature is disposed')
        if (isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
        let state: InstructionSessionState
        if (carriedState !== undefined) {
          if (states.get(sessionId) !== carriedState || resetGenerationOf(sessionId) !== carriedReset
            || !matchesState(stateSelection, carriedState)) {
            return fail('context-stale', 'the instruction ledger changed during preparation')
          }
          state = carriedState
        } else {
          const current = states.get(sessionId)
          const resetChanged = resetGenerationOf(sessionId) !== initialReset
          // A same-lifecycle topology may create the empty ledger while the
          // first prepare waits for admission. Adopt only that fresh,
          // undelivered ledger; replacements, resets and lifecycle changes stay stale.
          const emptyTopologyLedger = initialObserved === undefined && current !== undefined
            && !resetChanged && matchesState(stateSelection, current)
            && current.lastTopologyOrder !== undefined && current.sequence === 0
            && current.delivered.size === 0 && current.withdrawn.size === 0
            && current.activeRoots.size === 0 && current.provenance.size === 0
          if ((current !== initialObserved || resetChanged) && !emptyTopologyLedger) {
            return fail('context-stale', 'the instruction ledger changed during preparation')
          }
          state = stateForKey(stateSelection)
          carriedState = state
          carriedReset = resetGenerationOf(sessionId)
        }
        const sequence = state.sequence
        const plan = await planPreparation(state, context.scope, budget)
        if (!plan.ok) return plan
        if (disposed) return fail('cancelled', 'the context feature is disposed')
        if (isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
        return ok({ plan: plan.value, state, sequence })
      })
      if (!planned.ok) return planned
      const { plan, state, sequence } = planned.value
      if (disposed) return fail('cancelled', 'the context feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
      const plannedBudget = checkBudgetNow(budget, nowMono)
      if (!plannedBudget.ok) return plannedBudget
      type PrepareCommit = Readonly<{ committed: false; stale: true }> | Readonly<{ committed: true; scope: FeatureScope }>
      const delivered = await options.gate.run<PrepareCommit>(providerRequest(origin, 'context.instructions.deliver'), budget, async (context: FeatureGateContext): Promise<Result<PrepareCommit>> => {
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        if (disposed) return fail('cancelled', 'the context feature is disposed')
        if (isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
        if (states.get(sessionId) !== state || state.sequence !== sequence) {
          return fail('context-stale', 'the instruction ledger changed during preparation')
        }
        if (!sameContextScope(plan.scope, context.scope)) {
          return ok({ committed: false as const, stale: true as const })
        }
        return ok({ committed: true as const, scope: context.scope })
      })
      if (!delivered.ok) return delivered
      if (!delivered.value.committed) {
        if (states.get(sessionId) !== carriedState || resetGenerationOf(sessionId) !== carriedReset
          || carriedState === undefined || !matchesState(stateSelection, carriedState)) {
          return fail('context-stale', 'the instruction ledger changed during preparation')
        }
        continue
      }
      if (disposed) return fail('cancelled', 'the context feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the context prepare was cancelled')
      const finalBudget = checkBudgetNow(budget, nowMono)
      if (!finalBudget.ok) return finalBudget
      if (states.get(sessionId) !== state || state.sequence !== sequence) {
        return fail('context-stale', 'the instruction ledger changed during preparation')
      }
      // Commit only after the delivery admission returned success and every
      // final cancellation check passed. Unconfirmed effects stay invisible to
      // concurrent steps; a supervised handoff signal can still restore the
      // committed batch after return without rewinding later commits.
      const scope = delivered.value.scope
      const previous = { delivered: new Map(state.delivered), withdrawn: new Map(state.withdrawn),
        activeRoots: new Map(state.activeRoots), provenance: new Map(state.provenance),
        emittedWarnings: new Set(state.emittedWarnings) }
      const touched = new Map(state.touched)
      const committedSequence = state.sequence + 1
      const restore = () => {
        if (states.get(sessionId) !== state || state.sequence !== committedSequence) return
        Object.assign(state, previous)
        for (const [key, value] of touched) if (!state.touched.has(key)) state.touched.set(key, value)
        state.sequence++
      }
      for (const key of plan.removedDeliveryKeys) state.delivered.delete(key)
      for (const record of plan.newRecords) state.delivered.set(record.key, record)
      for (const entry of plan.withdrawnSet) state.withdrawn.set(entry.key, entry.value)
      for (const identityKey of plan.withdrawnDelete) state.withdrawn.delete(identityKey)
      for (const key of plan.removedActiveRoots) state.activeRoots.delete(key)
      for (const active of plan.activeRoots) state.activeRoots.set(pathKey(active.root, scope.platform), active)
      state.provenance.clear()
      for (const provenance of plan.provenanceUpdates) state.provenance.set(pathKey(provenance.root, scope.platform), provenance)
      for (const warningId of plan.emittedWarningIds) state.emittedWarnings.add(warningId)
      if (plan.clearTouches) {
        for (const key of plan.evaluatedTouches) state.touched.delete(key)
      }
      state.sequence += 1
      const handoff = input.signal
      if (handoff && handoff !== budget.signal && plan.messages.length) {
        handoff.addEventListener('abort', restore, { once: true })
      }
      const known = provenanceFromState(state)
      return ok({
        sessionId,
        messages: plan.messages,
        outcomes: plan.outcomes,
        deliveries: plan.deliveries,
        revocations: plan.revocations,
        withdrawals: plan.withdrawals,
        warnings: plan.warnings,
        knownRoots: known,
        scopeIncarnation: scope.incarnation,
        revision: scope.revision,
        staleDropped: false,
      } satisfies PreparedStep)
    }
    return fail('context-stale', 'the workspace scope changed while preparing the instruction step')
  }

  async function reviewSnapshot(input: ReviewSnapshotInput): Promise<Result<ReviewInstructionSnapshot>> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    if (isSignalAborted(input.signal)) return fail('cancelled', 'the review snapshot request was cancelled')
    const selection = sessionSelectorFromInput(input, options)
    const origin = input.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return fail('origin-required', 'reviewSnapshot requires a Session origin')
    const budget = budgetFor(input)
    const strict = input.strict === true
    const maxBytes = currentMaxBytes()
    let admittedScope: FeatureScope | undefined
    const planned = await options.gate.run(providerRequest(origin, 'context.reviewSnapshot'), budget, async (context: FeatureGateContext) => {
      if (disposed) return fail('cancelled', 'the context feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the review snapshot request was cancelled')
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
      // Include only this lifetime's successful activity. Pending reads
      // and superseded incarnations cannot establish an active directory.
      const selection = stateInputKey(input, options)
      const state = selection && states.get(selection.sessionId)
      if (strict && selection && state && matchesState(selection, state)) {
        if (state.opsStatusIncomplete) return fail('review-probe-failed', 'incomplete OPS activity')
      }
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
        const localActivity: string[] = []
        if (strict && selection && state && matchesState(selection, state) && root.incarnation !== undefined) {
          for (const { identity } of state.touched.values()) {
            if (identity && sameTouch(identity, root, platform)) localActivity.push(identity.absolute)
          }
          for (const record of state.delivered.values()) {
            if (record.rootId === root.id && record.rootIncarnation === root.incarnation &&
              samePath(record.root, root.path, platform)) localActivity.push(record.path)
          }
        }
        for (const candidate of [...triggerPaths, ...activePaths, ...localActivity]) {
          const resolved = resolvePath(cwd, candidate, platform)
          if (!withinRoot(root.path, resolved, platform)) continue
          const trigger = triggerPaths.includes(candidate) ? 'target' : 'active'
          for (const ancestor of ancestorsUpTo(root.path, dirnamePath(resolved, platform), platform)) {
            addDir(ancestor, trigger)
          }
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
    if (isSignalAborted(input.signal)) return fail('cancelled', 'the review snapshot request was cancelled')
    const plannedBudget = checkBudgetNow(budget, nowMono)
    if (!plannedBudget.ok) return plannedBudget
    const delivered = await options.gate.run(providerRequest(origin, 'context.reviewSnapshot.deliver'), budget, async (context: FeatureGateContext) => {
      const checked = checkBudgetNow(budget, nowMono)
      if (!checked.ok) return checked
      if (disposed) return fail('cancelled', 'the context feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the review snapshot request was cancelled')
      if (!sameContextScope(initialScope, context.scope)) {
        return fail('context-stale', 'the workspace scope changed while scanning review instructions')
      }
      return ok(planned.value)
    })
    if (!delivered.ok) return delivered
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    if (isSignalAborted(input.signal)) return fail('cancelled', 'the review snapshot request was cancelled')
    const finalBudget = checkBudgetNow(budget, nowMono)
    if (!finalBudget.ok) return finalBudget
    return delivered
  }

  function resolveStateForActivity(input: Readonly<{ sessionId?: string; origin?: OriginRef; session?: object }> | undefined): InstructionSessionState | undefined {
    const selection = stateInputKey(input, options)
    if (selection === undefined) return undefined
    return stateForKey(selection)
  }

  // A standalone gate may enter immediately. Capture a member only in
  // the original call stack. A later callback can never supply identity.
  function observeRead(origin: OriginRef, target: string, cwd: string | undefined, observation: Observation) {
    const budget = budgetFor(undefined)
    let open = true
    let confirmed = false
    try {
      void options.gate.run(providerRequest(origin, 'context.instructions.prepare'), budget, async ({ scope }) => {
        if (!open) return fail<never>('context-stale', 'the activity call has already returned')
        const absolute = resolvePath(cwd ?? scope.effectiveCwd ?? scope.primaryRoot, target, scope.platform)
        const matches = scope.roots.filter(root => withinRoot(root.path, absolute, scope.platform))
        const member = matches[0]
        if (scope.authority !== 'available' || matches.length !== 1 || !member?.incarnation ||
          scope.session !== origin.session || scope.sessionEpoch !== origin.epoch || scope.hostRun !== origin.hostRun) {
          delete observation.identity
          return fail<never>('context-stale', 'no unique activity member')
        }
        if (observation.identity?.id === member.id && observation.identity.incarnation === member.incarnation &&
          observation.identity.root === member.path) return ok(true)
        delete observation.identity
        const captured = { id: member.id, root: member.path, incarnation: member.incarnation, absolute, platform: scope.platform }
        observation.confirmed = () => confirmed ? captured : undefined
        return ok(true)
      }).then(result => { confirmed = result.ok && checkBudgetNow(budget, nowMono).ok }).catch(() => { confirmed = false })
    } catch { delete observation.identity } finally { open = false }
  }

  function recordToolCall(call: ContextToolCallInput, sequence: unknown = 'seq' in call ? call.seq : undefined): Result<ToolEventOutcome> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    const state = resolveStateForActivity(call)
    if (state === undefined) return fail('origin-required', 'recordToolCall requires a Session origin or sessionId')
    if (typeof call.callId !== 'string' || call.callId.length === 0 || typeof call.tool !== 'string') {
      return ok({ accepted: false, phase: 'call', touched: false, reason: 'invalid-call' })
    }
    const seq = typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : undefined
    const group = state.pendingCalls.get(call.callId)
    if (group) {
      // Dispatch has only the raw ID. Discard its receipt and never open a
      // replacement while any operation sharing that ID remains unresolved.
      group.single?.observation?.take?.()
      delete group.single
      group.outstanding++
      if (seq !== undefined && group.sequences.size < MAX_PENDING_CALLS) group.sequences.add(seq)
      return ok({ accepted: true, phase: 'call', touched: false, reason: 'ambiguous-call' })
    }
    // Evicting a live ID would make a later collision look like a first call.
    if (state.pendingOverflow || state.pendingCalls.size >= MAX_PENDING_CALLS) {
      state.pendingOverflow = true
      return ok({ accepted: false, phase: 'call', touched: false, reason: 'pending-limit' })
    }
    // Keep the first-use proof after a result (including failure). Never
    // evict IDs: once full, only an exact source can establish correlation.
    const firstUse = state.seenCalls.size < MAX_PENDING_CALLS && !state.seenCalls.has(call.callId)
    if (firstUse) state.seenCalls.add(call.callId)
    if (!firstUse && seq === undefined) {
      return ok({ accepted: false, phase: 'call', touched: false, reason: 'source-required' })
    }
    const observation: Observation = {}
    const target = call.path ?? call.filePath ?? touchedPathOfToolCall(call.tool, call.args ?? call.arguments)
    const origin = call.origin
    if (call.session && origin && target && toolTouchesFile(call.tool)) {
      if (call.tool === 'read') {
        // Legacy reads without an installed file frame can only name an
        // already observed member. Never look up a grant after this event.
        const known = [...state.activeRoots.values()].filter(row =>
          withinRoot(row.root, resolvePath(call.cwd ?? '', target, row.platform), row.platform))
        const prior = known[0]
        if (known.length === 1 && prior?.rootIncarnation !== undefined) {
          const platform = prior.platform
          const absolute = resolvePath(call.cwd ?? '', target, platform)
          observation.identity = { root: prior.root, id: prior.rootId, incarnation: prior.rootIncarnation, absolute, platform }
        }
        if (!(options.gate as ActivityGate).observeActivity) observeRead(origin, target, call.cwd, observation)
      } else {
        try {
          const take = (options.gate as ActivityGate).observeActivity?.(call)
          if (take) observation.take = take
        } catch { /* A malformed event cannot establish a dispatch receipt. */ }
      }
    }
    const single: PendingToolCall = {
      ...(call.session && origin ? { observation } : {}),
      callId: call.callId,
      tool: call.tool,
      ...(call.args === undefined ? {} : { args: call.args }),
      ...(call.arguments === undefined ? {} : { arguments: call.arguments }),
      ...(call.path === undefined ? {} : { path: call.path }),
      ...(call.filePath === undefined ? {} : { filePath: call.filePath }),
      ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
    }
    state.pendingCalls.set(call.callId, { firstUse, single, outstanding: 1, sequences: new Set(seq === undefined ? [] : [seq]) })
    return ok({ accepted: true, phase: 'call', touched: false })
  }

  function addTouched(state: InstructionSessionState, path: string, cwd: string | undefined, identity?: TouchIdentity): void {
    const key = pathKey(path, /^[A-Za-z]:[\\/]/u.test(path) ? 'win32' : 'linux')
    if (!state.touched.has(key) && state.touched.size >= MAX_TOUCHED_PATHS) return
    state.touched.set(key, { path, ...(identity ? { identity } : {}), ...(cwd === undefined ? {} : { cwd }) })
  }

  function recordToolResult(result: ContextToolResultInput, sources?: unknown): Result<ToolEventOutcome> {
    if (disposed) return fail('cancelled', 'the context feature is disposed')
    const state = resolveStateForActivity(result)
    if (state === undefined) return fail('origin-required', 'recordToolResult requires a Session origin or sessionId')
    if (typeof result.callId !== 'string' || result.callId.length === 0) {
      return ok({ accepted: false, phase: 'result', touched: false, reason: 'invalid-call' })
    }
    const group = state.pendingCalls.get(result.callId)
    const pending = group?.single
    if (!group && (state.seenCalls.has(result.callId) || state.seenCalls.size >= MAX_PENDING_CALLS)) {
      return ok({ accepted: false, phase: 'result', touched: false, reason: 'unmatched-source' })
    }
    if (group) {
      // A source sequence can veto a result, never establish membership.
      // An unsourced replay must not consume a later call's live receipt.
      const matched = sources === undefined ? !!pending && group.firstUse
        : Array.isArray(sources) && sources.length === 1 && group.sequences.delete(sources[0])
      if (!matched) {
        return ok({ accepted: false, phase: 'result', touched: false, reason: 'unmatched-source' })
      }
      if (--group.outstanding === 0) state.pendingCalls.delete(result.callId)
      if (!pending) return ok({ accepted: true, phase: 'result', touched: false, reason: 'ambiguous-call' })
    }
    const member = pending?.observation?.take?.()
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
    const identity = member ? { root: member.root, id: member.id, incarnation: member.incarnation,
      platform: member.platform, absolute: resolvePath(member.root, member.components.join('/'), member.platform) }
      : pending?.observation?.confirmed?.() ?? pending?.observation?.identity
    if (pending?.observation || (result.session && result.origin)) {
      if (!identity || pending?.tool !== tool || !samePath(identity.absolute, resolvePath(cwd ?? '', path, identity.platform), identity.platform)) {
        return ok({ accepted: true, phase: 'result', touched: false, reason: 'unproved-member' })
      }
    }
    addTouched(state, path, cwd, identity)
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
      }, 'seq' in event ? event.seq : undefined)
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
      if (normalized.session && normalized.origin) return ok({ accepted: true, phase: 'result', touched: false, reason: 'unproved-member' })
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
    }, 'sourceEventSeqs' in event ? event.sourceEventSeqs : undefined)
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
    if (state === undefined || !matchesState(selection, state)) return []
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
    return state === undefined || !matchesState(selection, state) ? [] : provenanceFromState(state)
  }

  function resumeSession(input?: string | ContextSessionSelector): Result<Readonly<{ reset: true; sessionId: string }>> {
    const selection = typeof input === 'string' ? { sessionId: input } : stateInputKey(input, options)
    if (selection === undefined) return fail('origin-required', 'resumeSession requires a Session identity')
    const existing = states.get(selection.sessionId)
    if (existing && matchesState(selection, existing)) {
      releasePending(existing)
      states.delete(selection.sessionId)
      bumpResetGeneration(selection.sessionId)
    } else if (existing === undefined) {
      bumpResetGeneration(selection.sessionId)
    }
    return ok({ reset: true, sessionId: selection.sessionId })
  }

  function dispose(): void {
    disposed = true
    for (const state of states.values()) releasePending(state)
    states.clear()
    resetGenerations.clear()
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
