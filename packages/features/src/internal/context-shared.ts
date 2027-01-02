/**
 * Pure helpers shared by the S6-5B context, instructions, skills and LSP
 * features. No I/O, no host packages, no process state: everything here is a
 * deterministic function of its arguments and the injected ports.
 */

import type { Access, EffectiveAccess, Hash, Id, Mode, Platform, SessionMode, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { isAbsolutePath } from '@dsh-plugin-multi-root-workspace/domain'
import type { Budget, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  digestText,
  isRecord,
  utf8ByteLength,
  withinRoot,
  type FeatureMessage,
  type FeatureScope,
  type FeatureScopeRoot,
} from './contracts.ts'

export type { Access, Budget, EffectiveAccess, Hash, Id, Mode, OriginRef, Platform, Result, SessionMode, U64 }
export { fail, ok, digestText, isRecord, utf8ByteLength, withinRoot, isAbsolutePath }
export type { FeatureMessage, FeatureScope, FeatureScopeRoot }

/** Plugin attribution carried by every model-visible message this feature emits. */
export const CONTEXT_PLUGIN_SOURCE = '@dsh-electron/dsh-plugin-multi-root-workspace'

/** Shared UTF-8 byte budget for all additional-root instruction files (default 64 KiB). */
export const DEFAULT_INSTRUCTION_MAX_BYTES = 65536

/** Largest individual instruction source accepted (default 32 KiB). */
export const DEFAULT_INSTRUCTION_SOURCE_BYTES = 32768

/** Default ordered same-directory instruction candidates. */
export const DEFAULT_INSTRUCTION_FILE_CANDIDATES = Object.freeze(['AGENTS.md', 'CLAUDE.md'])
/** Default ordered same-directory local-overlay candidates. */
export const DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES = Object.freeze(['AGENTS.local.md', 'CLAUDE.local.md'])

export const DEFAULT_TOPOLOGY_CONTEXT_NAME = 'multi-root:scope' as const

/** Fixed note emitted when the registry authority is unavailable under a writable mode. */
export const REGISTRY_UNAVAILABLE_NOTE = 'The DSH multi-root registry is not available in this process, '
  + 'so writes are temporarily limited to the primary root; shared platform temp directories are not writable. '
  + 'Explicit deny boundaries still take precedence.'

/** Fixed note describing what a one-shot escalation can and cannot lift. */
export const ESCALATION_OVERRIDE_NOTE = ' An approved one-shot danger-full-access escalation '
  + 'lifts the read-only-root and per-tool refusals for that call only.'

export const SKILLS_PROVIDER = 'multi-root-workspace'

export const LSP_ROUTE_ERROR_CODES = Object.freeze({
  workspaceUnproven: 'lsp-workspace-unproven',
  configMissing: 'lsp-config-missing',
  providerAbsent: 'lsp-provider-absent',
  stale: 'lsp-stale-result',
  cancelled: 'cancelled',
  WORKSPACE_UNPROVEN: 'lsp-workspace-unproven',
  CONFIG_MISSING: 'lsp-config-missing',
  PROVIDER_ABSENT: 'lsp-provider-absent',
  STALE: 'lsp-stale-result',
  CANCELLED: 'cancelled',
  'workspace-unproven': 'lsp-workspace-unproven',
  'config-missing': 'lsp-config-missing',
  'provider-absent': 'lsp-provider-absent',
} as const)

export const SKILLS_ERROR_CODES = Object.freeze({
  unknown: 'unknown-skill',
} as const)

/** File system port consumed by the universal feature layer. */
export type ContextPathKind = 'file' | 'directory' | 'symlink' | 'other'

export type ContextPathStat = Readonly<{
  kind: ContextPathKind
  size?: number
  stamp?: string
}>

export type ContextDirEntry = Readonly<{
  name: string
  kind: ContextPathKind
}>

export type ContextFsPort = Readonly<{
  canonicalize(path: string): Promise<Result<string>>
  stat(path: string): Promise<Result<ContextPathStat>>
  readDir(path: string): Promise<Result<readonly ContextDirEntry[]>>
  readText(path: string, options?: Readonly<{ maxBytes?: number }>): Promise<Result<string>>
  /** Optional bounded head read used to parse skill metadata without loading bodies. */
  readHead?(path: string, maxBytes: number): Promise<Result<string>>
}>

export type ContextLogEvent = Readonly<{
  feature: 'topology' | 'instructions' | 'skills' | 'lsp'
  code: string
  message: string
  path?: string
  root?: string
  outcome?: string
  activityId?: string
}>

export type ContextLogger = Readonly<{
  log?(event: ContextLogEvent): void
  info?(message: string, data?: unknown): void
  warn?(message: string, data?: unknown): void
}>

export function emitLog(logger: ContextLogger | undefined, event: ContextLogEvent): void {
  if (logger === undefined) return
  logger.log?.(event)
  if (event.code.endsWith('error') || event.code === 'budget-rejected' || event.code === 'source-too-large' || event.code === 'ops-activity-incomplete') {
    logger.warn?.(`multi-root ${event.feature}: ${event.message}`, event)
  } else {
    logger.info?.(`multi-root ${event.feature}: ${event.message}`, event)
  }
}

/** One candidate instruction file discovered in an additional root. */
export type InstructionCandidate = Readonly<{
  root: string
  rootId: Id
  rootIncarnation?: Id
  relativeDirectory: string
  fileName: string
  path: string
  digest: Hash
  content: string
  bytes: number
  source: 'top-level' | 'nested'
}>

export type ContextInstructionKind = 'instruction' | 'revocation' | 'withdrawal' | 'warning'

/** Model-visible user message produced by the context/instruction feature. */
export type ContextInstructionMessage = Readonly<{
  role: 'user'
  form: 'instructions'
  plugin: string
  content: string
  source: { path: string }
  kind: ContextInstructionKind
  root?: string
  digest?: Hash
  activityId?: string
  warningCode?: string
}>

export type CreateInstructionMessageInput = Readonly<{
  text?: string
  content?: string
  plugin?: string
  path?: string
  sourcePath?: string
  source?: { path?: string } | string
  kind?: ContextInstructionKind
  root?: string
  digest?: Hash
  activityId?: string
  warningCode?: string
}>

/** Build one user-role instructions message with an absolute source path. */
export function createInstructionMessage(input: string | CreateInstructionMessageInput, sourcePath?: string): ContextInstructionMessage {
  if (typeof input === 'string') {
    const path = sourcePath ?? ''
    return {
      role: 'user',
      form: 'instructions',
      plugin: CONTEXT_PLUGIN_SOURCE,
      content: input,
      source: { path },
      kind: 'instruction',
    }
  }
  const content = input.text ?? input.content ?? ''
  const path = input.path
    ?? input.sourcePath
    ?? (typeof input.source === 'string' ? input.source : input.source?.path)
    ?? ''
  const kind = input.kind ?? 'instruction'
  return {
    role: 'user',
    form: 'instructions',
    plugin: input.plugin ?? CONTEXT_PLUGIN_SOURCE,
    content,
    source: { path },
    kind,
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.digest === undefined ? {} : { digest: input.digest }),
    ...(input.activityId === undefined ? {} : { activityId: input.activityId }),
    ...(input.warningCode === undefined ? {} : { warningCode: input.warningCode }),
  }
}

// ---------------------------------------------------------------------------
// Pure path helpers with explicit platform spelling rules.
// ---------------------------------------------------------------------------

export type PathStyle = '/' | '\\'

type ParsedPath = Readonly<{
  absolute: boolean
  drive: string
  separator: PathStyle
  components: readonly string[]
}>

function separatorOf(path: string, platform: Platform): PathStyle {
  if (platform !== 'win32') return '/'
  return path.includes('\\') ? '\\' : '/'
}

export function parsePath(path: string, platform: Platform): ParsedPath {
  if (platform === 'win32') {
    const driveMatch = /^([A-Za-z]:)[\\/]/.exec(path)
    if (driveMatch !== null) {
      const separator = separatorOf(path, platform)
      const rest = path.slice(driveMatch[0].length)
      const components = rest.split(/[\\/]+/u).filter(component => component.length > 0)
      return { absolute: true, drive: driveMatch[1]!, separator, components }
    }
  }
  if (path.startsWith('/')) {
    const separator = platform === 'win32' && path.includes('\\') ? '\\' : '/'
    const components = path.split(/[\\/]+/u).filter(component => component.length > 0)
    return { absolute: true, drive: '', separator, components }
  }
  const separator = separatorOf(path, platform)
  const components = path.split(/[\\/]+/u).filter(component => component.length > 0)
  return { absolute: false, drive: '', separator, components }
}

function formatPath(parsed: ParsedPath): string {
  if (parsed.drive !== '') {
    if (parsed.components.length === 0) return `${parsed.drive}${parsed.separator}`
    return `${parsed.drive}${parsed.separator}${parsed.components.join(parsed.separator)}`
  }
  if (parsed.absolute) return `/${parsed.components.join(parsed.separator)}`
  return parsed.components.join(parsed.separator)
}

export function normalizeAbsolutePath(path: string, platform: Platform): string {
  const parsed = parsePath(path, platform)
  const stack: string[] = []
  for (const component of parsed.components) {
    if (component === '.' || component === '') continue
    if (component === '..') {
      stack.pop()
      continue
    }
    stack.push(component)
  }
  return formatPath({ ...parsed, components: stack })
}

export function joinPath(base: string, relative: string, platform: Platform): string {
  if (isAbsolutePath(relative, platform)) return normalizeAbsolutePath(relative, platform)
  const baseParsed = parsePath(base, platform)
  const relParsed = parsePath(relative, platform)
  const stack = [...baseParsed.components]
  for (const component of relParsed.components) {
    if (component === '.' || component === '') continue
    if (component === '..') {
      if (stack.length > 0) stack.pop()
      continue
    }
    stack.push(component)
  }
  return formatPath({ ...baseParsed, components: stack })
}

export function resolvePath(base: string, path: string, platform: Platform): string {
  return isAbsolutePath(path, platform) ? normalizeAbsolutePath(path, platform) : joinPath(base, path, platform)
}

export function dirnamePath(path: string, platform: Platform): string {
  const parsed = parsePath(path, platform)
  if (parsed.components.length <= 1) return formatPath({ ...parsed, components: [] })
  return formatPath({ ...parsed, components: parsed.components.slice(0, -1) })
}

export function safeParentDirectory(path: string, platform: Platform): string {
  return dirnamePath(path, platform)
}

export function basenamePath(path: string, platform: Platform): string {
  const parsed = parsePath(path, platform)
  return parsed.components[parsed.components.length - 1] ?? ''
}

export function relativeComponents(root: string, target: string, platform: Platform): readonly string[] | undefined {
  const rootParsed = parsePath(root, platform)
  const targetParsed = parsePath(target, platform)
  if (rootParsed.absolute !== targetParsed.absolute) return undefined
  if (platform === 'win32' && rootParsed.drive.toLowerCase() !== targetParsed.drive.toLowerCase()) return undefined
  if (rootParsed.components.length > targetParsed.components.length) return undefined
  for (let index = 0; index < rootParsed.components.length; index += 1) {
    const left = rootParsed.components[index]!
    const right = targetParsed.components[index]!
    if (platform === 'win32' ? left.toLowerCase() !== right.toLowerCase() : left !== right) return undefined
  }
  return targetParsed.components.slice(rootParsed.components.length)
}

export function relativePathOf(root: string, target: string, platform: Platform): string | undefined {
  const components = relativeComponents(root, target, platform)
  if (components === undefined) return undefined
  const parsed = parsePath(target, platform)
  return components.join(parsed.separator)
}

export function pathKey(path: string, platform: Platform): string {
  const parsed = parsePath(path, platform)
  const drive = platform === 'win32' ? parsed.drive.toLowerCase() : parsed.drive
  const components = parsed.components.map(component => platform === 'win32' ? component.toLowerCase() : component)
  return `${parsed.absolute ? 'A' : 'R'}:${drive}:${components.join('/')}`
}

export function samePath(left: string, right: string, platform: Platform): boolean {
  return pathKey(left, platform) === pathKey(right, platform)
}

export function pathDepth(path: string, platform: Platform): number {
  return parsePath(path, platform).components.length
}

export function ancestorsUpTo(root: string, directory: string, platform: Platform): readonly string[] {
  if (!withinRoot(root, directory, platform)) return []
  const result: string[] = []
  let current = directory
  for (;;) {
    result.push(current)
    if (samePath(current, root, platform)) break
    const up = dirnamePath(current, platform)
    if (samePath(up, current, platform)) break
    current = up
  }
  return result
}

export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export type InstructionPathExclusions = Readonly<{
  primaryRoot: string
  dshHome?: string
  excludedPaths?: readonly string[]
  platform: Platform
}>

/** Whether an absolute candidate is excluded from additional-root instruction discovery. */
export function isExcludedInstructionPath(candidate: string, exclusions: InstructionPathExclusions): boolean {
  const { platform, primaryRoot } = exclusions
  if (withinRoot(primaryRoot, candidate, platform)) return true
  if (withinRoot(candidate, primaryRoot, platform)) return true
  if (exclusions.dshHome !== undefined && withinRoot(exclusions.dshHome, candidate, platform)) return true
  for (const excluded of exclusions.excludedPaths ?? []) {
    if (withinRoot(excluded, candidate, platform)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Budget, signals, and small validation helpers.
// ---------------------------------------------------------------------------

export const DEFAULT_FEATURE_TIMEOUT_MS = 5000

export type ContextBudgetOption = Budget | (() => Budget)

export type ContextBudgetOptions = Readonly<{
  budget?: ContextBudgetOption
  nowMonoMs?: () => number
  defaultTimeoutMs?: number
}>

export function resolveBudget(input: Readonly<{ budget?: Budget; signal?: AbortSignal }> | undefined, options: ContextBudgetOptions = {}): Budget {
  if (input?.budget !== undefined) return input.budget
  if (options.budget !== undefined) return typeof options.budget === 'function' ? options.budget() : options.budget
  const now = options.nowMonoMs ?? defaultNowMono
  return {
    signal: input?.signal ?? new AbortController().signal,
    deadlineMonoMs: now() + (options.defaultTimeoutMs ?? DEFAULT_FEATURE_TIMEOUT_MS),
  }
}

export function defaultNowMono(): number {
  const source = globalThis as unknown as { performance?: { now?: () => number } }
  return source.performance?.now?.() ?? Date.now()
}

export function checkBudgetNow(budget: Budget, nowMonoMs?: () => number): Result<true> {
  if (budget.signal.aborted) return fail('cancelled', 'the feature operation was cancelled')
  const now = nowMonoMs ?? defaultNowMono
  if (!(now() < budget.deadlineMonoMs)) return fail('timeout', 'the feature operation deadline elapsed')
  return ok(true)
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (isSignalAborted(signal)) throw new Error('cancelled')
}

export function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

export type MergedSignal = Readonly<{ signal: AbortSignal; dispose(): void }>

export function mergeSignals(signals: readonly (AbortSignal | undefined)[]): MergedSignal {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (active.length === 0) {
    return { signal: new AbortController().signal, dispose() {} }
  }
  if (active.length === 1) {
    return { signal: active[0]!, dispose() {} }
  }
  const controller = new AbortController()
  const listeners: Array<{ signal: AbortSignal; listener: () => void }> = []
  const abort = () => {
    if (!controller.signal.aborted) controller.abort()
  }
  for (const signal of active) {
    if (signal.aborted) {
      abort()
      break
    }
    signal.addEventListener('abort', abort, { once: true })
    listeners.push({ signal, listener: abort })
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const { signal, listener } of listeners) signal.removeEventListener('abort', listener)
    },
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function isSessionMode(value: unknown): value is SessionMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

export function rootAccess(root: FeatureScopeRoot): Access {
  return root.access
}

export function toolCapNames(toolAccess: Readonly<Record<string, 'read-only'>> | undefined): readonly string[] {
  if (toolAccess === undefined) return []
  return Object.keys(toolAccess).sort(compareStrings)
}

export function sessionKeyOf(origin: Readonly<{ session: string; epoch: string; hostRun: string }>): string {
  return `${origin.session}\u0000${origin.epoch}\u0000${origin.hostRun}`
}

export function selectSessionInput<T extends Readonly<{ sessionId?: string; origin?: OriginRef; session?: object }>>(
  input: T | undefined,
  options: Readonly<{ origin?: OriginRef; sessionId?: string }>,
): Readonly<{ origin: OriginRef; sessionId: string; sessionToken?: object }> | undefined {
  const origin = input?.origin ?? options.origin
  if (origin === undefined) return undefined
  const sessionId = input?.sessionId ?? options.sessionId ?? origin.session
  return {
    origin,
    sessionId,
    ...(input?.session === undefined ? {} : { sessionToken: input.session }),
  }
}

export function sameScopeIdentity(left: FeatureScope, right: FeatureScope): boolean {
  if (left.session !== right.session || left.sessionEpoch !== right.sessionEpoch || left.hostRun !== right.hostRun) return false
  if (left.incarnation !== right.incarnation) return false
  if (left.primaryRoot !== right.primaryRoot) return false
  return left.roots.length === right.roots.length
    && left.roots.every((root, index) => {
      const other = right.roots[index]
      return other !== undefined && root.id === other.id && root.path === other.path
        && root.access === other.access && root.incarnation === other.incarnation
    })
}

/**
 * Full projection equality for context delivery revalidation. Identity alone
 * misses an authority loss, a withheld member, a mode or revision change, or
 * a moved cwd that can all be published without changing the scope incarnation.
 */
export function sameContextScope(left: FeatureScope, right: FeatureScope): boolean {
  if (!sameScopeIdentity(left, right)) return false
  if (left.origin.session !== right.origin.session || left.origin.epoch !== right.origin.epoch ||
    left.origin.hostRun !== right.origin.hostRun) return false
  if (left.key.store !== right.key.store || left.key.primarySpelling !== right.key.primarySpelling) return false
  if (left.platform !== right.platform || left.authority !== right.authority ||
    left.revision !== right.revision || left.mode !== right.mode ||
    left.sessionMode !== right.sessionMode || left.effectiveCwd !== right.effectiveCwd) return false
  if (!left.roots.every((root, index) => {
    const other = right.roots[index]
    return other !== undefined && root.effective === other.effective && root.alias === other.alias &&
      root.aliasId === other.aliasId && root.skillsEnabled === other.skillsEnabled
  })) return false
  if (left.registered.length !== right.registered.length) return false
  return left.registered.every((row, index) => {
    const other = right.registered[index]
    return other !== undefined && row.id === other.id && row.path === other.path && row.state === other.state &&
      row.access === other.access && row.incarnation === other.incarnation
  })
}

export function sameRootIdentity(
  left: Readonly<{ id: Id; path: string; incarnation?: Id }>,
  right: Readonly<{ id: Id; path: string; incarnation?: Id }>,
): boolean {
  return left.id === right.id && left.path === right.path && left.incarnation === right.incarnation
}

// ---------------------------------------------------------------------------
// Skills invocation names and metadata.
// ---------------------------------------------------------------------------

const ALIAS_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

export function isValidAliasId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 48 && ALIAS_ID_PATTERN.test(value)
}

export function isValidSkillName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && SKILL_NAME_PATTERN.test(value)
}

export type ParsedSkillInvocation =
  | Readonly<{ kind: 'additional'; aliasId: string; skillName: string; name: string; invocation: string; native: false }>
  | Readonly<{ kind: 'primary'; skillName: string; name: string; invocation: string; native: true }>

export function skillInvocationName(aliasId: string, skillName: string): string {
  return `/${aliasId}:${skillName}`
}

export function parseSkillInvocation(raw: string): ParsedSkillInvocation | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const text = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed
  if (text.length === 0 || text.includes('/') || text.includes('\\')) return undefined
  if (text.includes(':')) {
    const parts = text.split(':')
    if (parts.length !== 2) return undefined
    const aliasId = parts[0]!
    const skillName = parts[1]!
    if (!isValidAliasId(aliasId) || !isValidSkillName(skillName)) return undefined
    return {
      kind: 'additional',
      aliasId,
      skillName,
      name: `${aliasId}:${skillName}`,
      invocation: `/${aliasId}:${skillName}`,
      native: false,
    }
  }
  if (!isValidSkillName(text)) return undefined
  return { kind: 'primary', skillName: text, name: text, invocation: `/${text}`, native: true }
}

export function internalSkillId(primary: string, rootId: string, name: string): string {
  return `mr-${digestText(`${primary}\u0000${rootId}`)}-${name}`
}

export type ParsedSkillMetadata = Readonly<{
  name: string
  description: string
  modelInvocable: boolean
  userInvocable: boolean
}>

export type SkillMetadataParse = Readonly<{ ok: true; metadata: ParsedSkillMetadata; body: string }> | Readonly<{ ok: false; reason: string }>

function unquoteSkillValue(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed.charAt(0)
    const last = trimmed.charAt(trimmed.length - 1)
    if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
      return trimmed.slice(1, -1).replace(/\\(["'\\])/gu, '$1')
    }
  }
  return trimmed
}

function parseSkillBoolean(value: string): boolean | undefined {
  const normalized = unquoteSkillValue(value).toLowerCase()
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  return undefined
}

/** Parse SKILL.md frontmatter safely; body is returned but never exposed by list. */
export function parseSkillMetadata(text: string): SkillMetadataParse {
  const lines = text.split(/\r?\n/u)
  if (lines.length === 0 || lines[0]!.trim() !== '---') return { ok: false, reason: 'missing-frontmatter' }
  let closeIndex = -1
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!.trim()
    if (line === '---' || line === '...') {
      closeIndex = index
      break
    }
  }
  if (closeIndex < 0) return { ok: false, reason: 'unterminated-frontmatter' }
  const fields = new Map<string, string>()
  for (let index = 1; index < closeIndex; index += 1) {
    const line = lines[index]!
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon <= 0) return { ok: false, reason: 'invalid-frontmatter-line' }
    const key = line.slice(0, colon).trim()
    if (key === '' || fields.has(key)) return { ok: false, reason: 'invalid-frontmatter-key' }
    fields.set(key, line.slice(colon + 1).trim())
  }
  const nameValue = fields.get('name')
  const descriptionValue = fields.get('description')
  if (nameValue === undefined || descriptionValue === undefined) return { ok: false, reason: 'missing-metadata' }
  const name = unquoteSkillValue(nameValue)
  const description = unquoteSkillValue(descriptionValue)
  if (!isValidSkillName(name)) return { ok: false, reason: 'invalid-name' }
  if (description.length === 0) return { ok: false, reason: 'invalid-description' }
  let modelInvocable = true
  const disableModel = fields.get('disable-model-invocation')
  if (disableModel !== undefined) {
    const parsed = parseSkillBoolean(disableModel)
    if (parsed === undefined) return { ok: false, reason: 'invalid-invocation-policy' }
    modelInvocable = !parsed
  }
  let userInvocable = true
  const userFlag = fields.get('user-invocable')
  if (userFlag !== undefined) {
    const parsed = parseSkillBoolean(userFlag)
    if (parsed === undefined) return { ok: false, reason: 'invalid-invocation-policy' }
    userInvocable = parsed
  }
  const body = lines.slice(closeIndex + 1).join('\n').replace(/^\n/u, '')
  return { ok: true, metadata: { name, description, modelInvocable, userInvocable }, body }
}

export function toolTouchesFile(tool: string): boolean {
  return tool === 'read' || tool === 'write' || tool === 'edit'
}

/** Extract the touched file path from a raw read/write/edit tool call. */
export function touchedPathOfToolCall(tool: string, args: unknown): string | undefined {
  if (!toolTouchesFile(tool)) return undefined
  let parsed: unknown = args
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args) as unknown
    } catch {
      return undefined
    }
  }
  if (!isRecord(parsed)) return undefined
  const candidate = parsed['file_path'] ?? parsed['filePath'] ?? parsed['path']
  if (typeof candidate !== 'string') return undefined
  const trimmed = candidate.trim()
  return trimmed.length === 0 ? undefined : trimmed
}
