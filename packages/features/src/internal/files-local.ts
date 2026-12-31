/**
 * Local Files tree/browse engine.
 *
 * Every operation re-resolves the selected root and re-checks the withheld
 * boundary at call time for both the requested spelling and the canonical
 * target returned by the injected LocalFilesPort. I/O is wrapped in two
 * ordered FeatureGate admissions: one before I/O and one before delivery.
 * Watch frames are revalidated through a fresh admission before reaching the
 * caller, and root/session switches dispose old subscriptions and drop late
 * frames.
 */

import type { Budget, Denial, OriginRef, Relative, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { validateCanonicalPath } from '@dsh-plugin-multi-root-workspace/domain'
import {
  sameOrigin,
  withinRoot,
  type FeatureGateContext,
  type FeatureScope,
  type Platform,
  type Id,
} from './contracts.ts'
import {
  localOpenAddress,
  normalizeRootRef,
  parseFileRelativeComponents,
  rootRefKey,
  type RootRef,
} from './files-identity.ts'
import type { FilesRuntime } from './files-runtime.ts'
import { ensureSessionMatches, sameScopeIdentity } from './files-runtime.ts'
import { samePath } from './context-shared.ts'

export type LocalEntryKind = 'file' | 'directory' | 'symlink' | 'other'

export type LocalFileEntry = Readonly<{
  name: string
  type: LocalEntryKind
}>

export type LocalListing = Readonly<{
  entries: readonly LocalFileEntry[]
  truncated?: boolean
}>

export type LocalStat = Readonly<{
  kind: LocalEntryKind
  size?: number
  modifiedAt?: number
  absolutePath?: string
}>

export type LocalTextContent = Readonly<{
  text: string
  size?: number
}>

export type LocalByteContent = Readonly<{
  bytes: Uint8Array
  size?: number
}>

export type LocalSearchPortRequest = Readonly<{
  rootPath: string
  requestedRootPath: string
  query: string
  excludedPaths?: readonly string[]
  includeHidden?: boolean
  respectGitignore?: boolean
}>

export type LocalSearchMatch = Readonly<{
  path: string
  type: 'file' | 'directory'
}>

export type LocalSearchResult = Readonly<{
  matches: readonly LocalSearchMatch[]
  truncated: boolean
  incomplete: boolean
}>

export type LocalWatchFrame = Readonly<{
  kind: string
  relativePath?: string
  components?: readonly string[]
  timestamp?: number
  error?: string
}>

export type LocalWatchHandle = Readonly<{
  dispose(): void | Promise<void>
}>

export type LocalWatchResult = LocalWatchHandle | (() => void | Promise<void>) | Readonly<{ unsubscribe(): void | Promise<void> }>

export type LocalPathRequest = Readonly<{
  path: string
  rootPath: string
  requestedPath: string
  relative: readonly string[]
}>

export type LocalReadRequest = LocalPathRequest & Readonly<{
  maxBytes?: number
}>

export type LocalByteReadRequest = LocalPathRequest & Readonly<{
  offset?: number
  limit?: number
  length?: number
  maxBytes?: number
}>

export type LocalRelatedRequest = LocalPathRequest & Readonly<{
  basePath: string
  relativePath: string
}>

export type LocalWatchRequest = LocalPathRequest

/**
 * Injected local filesystem port. Features never touch Node builtins; the Host
 * supplies a real filesystem adapter. Methods are optional so a composition
 * can surface explicit capability denials instead of fabricating results.
 */
export interface LocalFilesPort {
  canonicalize?(path: string, budget: Budget): Promise<Result<string> | string>
  list?(input: LocalPathRequest, budget: Budget): Promise<Result<LocalListing> | LocalListing>
  stat?(input: LocalPathRequest, budget: Budget): Promise<Result<LocalStat> | LocalStat>
  read?(input: LocalReadRequest, budget: Budget): Promise<Result<LocalTextContent> | LocalTextContent>
  readBytes?(input: LocalByteReadRequest, budget: Budget): Promise<Result<LocalByteContent> | LocalByteContent>
  readAll?(input: LocalReadRequest, budget: Budget): Promise<Result<LocalTextContent> | LocalTextContent>
  readRelated?(input: LocalRelatedRequest, budget: Budget): Promise<Result<LocalTextContent> | LocalTextContent>
  search?(input: LocalSearchPortRequest, budget: Budget): Promise<Result<LocalSearchResult> | LocalSearchResult>
  watch?(
    input: LocalWatchRequest,
    listener: (frame: LocalWatchFrame) => void,
    budget: Budget,
  ): Promise<Result<LocalWatchResult> | LocalWatchResult>
  changes?(
    input: LocalWatchRequest,
    listener: (frame: LocalWatchFrame) => void,
    budget: Budget,
  ): Promise<Result<LocalWatchResult> | LocalWatchResult>
}

export type RemotePreviewDestination = 'sidebar' | 'float'

export type ViewerCandidatesPort = Readonly<{
  canOpen(input: string, destination?: RemotePreviewDestination): Promise<Result<boolean> | boolean>
  hasFloatController?(): boolean
}>

/**
 * One derived capability surface. Ports are capabilities, never parallel
 * booleans that can disagree with the mounted implementation: an absent port
 * is explicitly `capability-missing` so adapters omit its control instead of
 * fabricating a usable one.
 */
export type FilesCapabilityState = 'available' | 'capability-missing'

export type FilesCapabilityPorts = Readonly<{
  readonly local?: unknown
  readonly remote?: unknown
  readonly viewerCandidates?: unknown
  readonly preview?: unknown
  readonly menu?: unknown
  readonly search?: unknown
  readonly menuOnlyRows?: true | undefined
  /** Pre-registry local hosts keep files openable without a viewer registry. */
  readonly legacyOpenable?: true | undefined
}>

export type FilesCapabilitySurfaces = Readonly<{
  readonly local: FilesCapabilityState
  readonly remote: FilesCapabilityState
  readonly viewer: FilesCapabilityState
  readonly open: FilesCapabilityState
  readonly menu: FilesCapabilityState
  readonly search: FilesCapabilityState
  readonly menuOnlyRows: boolean
}>

const LOCAL_PORT_METHODS = [
  'list', 'stat', 'read', 'readBytes', 'readAll', 'readRelated', 'search', 'watch', 'changes', 'canonicalize',
] as const
const REMOTE_PORT_METHODS = [
  'list', 'read', 'search', 'downloadStart', 'downloadNext', 'downloadCancel', 'remotesList',
] as const

function isCapabilityRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasCallableMethod(value: unknown, name: string): boolean {
  return isCapabilityRecord(value) && typeof value[name] === 'function'
}

function hasViewerCandidates(value: unknown): boolean {
  return typeof value === 'function' || hasCallableMethod(value, 'canOpen')
}

/** Derive the open/menu/local/remote capability surfaces from injected ports. */
export function deriveFilesCapabilitySurfaces(ports: FilesCapabilityPorts = {}): FilesCapabilitySurfaces {
  const viewerAvailable = hasViewerCandidates(ports.viewerCandidates)
  const previewAvailable = hasCallableMethod(ports.preview, 'canOpen')
    && hasCallableMethod(ports.preview, 'open')
  const menuAvailable = typeof ports.menu === 'function' || hasCallableMethod(ports.menu, 'trigger')
  return {
    local: LOCAL_PORT_METHODS.some(name => hasCallableMethod(ports.local, name))
      ? 'available'
      : 'capability-missing',
    remote: REMOTE_PORT_METHODS.some(name => hasCallableMethod(ports.remote, name))
      ? 'available'
      : 'capability-missing',
    viewer: viewerAvailable ? 'available' : 'capability-missing',
    open: previewAvailable && (viewerAvailable || ports.legacyOpenable === true) ? 'available' : 'capability-missing',
    menu: menuAvailable ? 'available' : 'capability-missing',
    search: typeof ports.search === 'function' || hasCallableMethod(ports.search, 'search')
      ? 'available'
      : 'capability-missing',
    menuOnlyRows: menuAvailable && ports.menuOnlyRows === true,
  }
}

/** Whether a derived capability surface may be exposed. */
export function filesCapabilityAvailable(state: FilesCapabilityState): boolean {
  return state === 'available'
}

/**
 * The destinations a viewer candidates port can offer at all: sidebar needs
 * the port, float additionally needs the host's float controller. Live
 * per-resource checks still decide whether a row's destination is openable.
 */
export function filesViewerDestinations(
  viewerCandidates: unknown,
  hasFloatController = false,
): readonly RemotePreviewDestination[] {
  if (!hasViewerCandidates(viewerCandidates)) return []
  return hasFloatController ? ['sidebar', 'float'] : ['sidebar']
}

/**
 * Whether a provider preview port advertises a live destination for one
 * resource. An absent/refusing/throwing `canOpenIn` exposes no control.
 */
export function filesPreviewDestinationAvailable(
  preview: unknown,
  resource: unknown,
  destination: RemotePreviewDestination,
): boolean {
  if (!isCapabilityRecord(preview) || typeof preview.canOpenIn !== 'function') return false
  try {
    return (preview.canOpenIn as (resource: unknown, destination: RemotePreviewDestination) => boolean)(
      resource,
      destination,
    ) === true
  } catch {
    return false
  }
}

export type LocalRootInput = Readonly<{
  sessionId?: string
  session?: string
  origin?: OriginRef
  budget?: Budget
  signal?: AbortSignal
  timeoutMs?: number
  root?: RootRef
  rootRef?: RootRef
  paneId?: string
  tabId?: string
  components?: readonly string[]
  relativePath?: string | readonly string[]
  path?: string
  absolutePath?: string
  rowKind?: 'file' | 'directory'
}>

export type LocalReadInput = LocalRootInput & Readonly<{ maxBytes?: number }>

export type LocalReadBytesInput = LocalRootInput & Readonly<{
  offset?: number
  limit?: number
  length?: number
  maxBytes?: number
  baseFile?: string
}>

export type LocalRelatedInput = LocalRootInput & Readonly<{
  base?: string | readonly string[]
  basePath?: string
  baseComponents?: readonly string[]
  relatedPath?: string
}>

export type LocalSearchInput = LocalRootInput & Readonly<{
  query: string
  excludedPaths?: readonly string[]
  includeHidden?: boolean
  respectGitignore?: boolean
}>

export type LocalTreePaneInput = Readonly<{
  sessionId?: string
  session?: string
  origin?: OriginRef
  paneId?: string
  tabId?: string
  budget?: Budget
  signal?: AbortSignal
  timeoutMs?: number
}>

export type LocalSelectRootInput = LocalTreePaneInput & Readonly<{
  root?: RootRef
  rootRef?: RootRef
}>

export type LocalExpandInput = LocalTreePaneInput & Readonly<{
  root?: RootRef
  rootRef?: RootRef
  components?: readonly string[]
  relativePath?: string | readonly string[]
  path?: string
}>

export type LocalCollapseInput = LocalExpandInput

export type LocalWatchInput = LocalRootInput & Readonly<{
  onFrame?: (frame: LocalWatchFrame) => void
}>

export type LocalWatchSubscription = Readonly<{
  dispose(): Promise<void>
  unsubscribe(): Promise<void>
}>

export type LocalOpenTarget = Readonly<{
  address: string
  fileAddress: string
  target: Readonly<{ kind: 'file' | 'directory'; value: Readonly<{ sessionId: string; path: string }> }>
  menuTarget: Readonly<{ kind: 'file' | 'directory'; value: Readonly<{ sessionId: string; path: string }> }>
  canOpen: boolean
  sessionId: string
  path: string
}>

export type LocalTreeStateView = Readonly<{
  sessionId: string
  paneId: string
  tabId: string
  root: RootRef
  rootKey: string
  scopeIncarnation: string
  generation: number
  expanded: readonly string[]
  entries: Readonly<Record<string, readonly LocalFileEntry[]>>
}>

type LocalRootInfo = Readonly<{
  root: RootRef
  kind: 'primary' | 'additional'
  rootId?: string
  path: string
  incarnation?: string
  rootKey: string
  withheldPaths: readonly string[]
}>

type ResolvedLocalTarget = Readonly<{
  rootInfo: LocalRootInfo
  requestedPath: string
  canonicalRoot: string
  canonicalTarget: string
  relative: readonly string[]
}>

type PaneState = {
  readonly sessionId: string
  readonly paneId: string
  readonly tabId: string
  readonly root: RootRef
  readonly rootKey: string
  readonly scopeIncarnation: string
  readonly rootIncarnation: string | undefined
  readonly generation: number
  readonly lifetime: AbortController
  disposed: boolean
  readonly expanded: Set<string>
  readonly cache: Map<string, readonly LocalFileEntry[]>
  readonly watches: Set<{ readonly dispose: () => Promise<void> }>
}

type LocalOperationSpec<T> = Readonly<{
  operation: string
  kind: string
  allowRoot: boolean
  timeoutMs?: number
  run: (
    scope: FeatureScope,
    target: ResolvedLocalTarget,
    budget: Budget,
    port: LocalFilesPort,
    context: FeatureGateContext,
    input: LocalRootInput,
  ) => Promise<Result<T>>
}>

export type LocalFilesEngineDeps = Readonly<{
  runtime: FilesRuntime
  local: LocalFilesPort | undefined
  viewerCandidates?: ViewerCandidatesPort | undefined
}>

const DEFAULT_LOCAL_TIMEOUT_MS = 12_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalize a port answer that may be a Result or a bare value. */
function portResult<T>(value: unknown, fallbackCode = 'operation-failed'): Result<T> {
  if (isRecord(value) && typeof value.ok === 'boolean') {
    if (value.ok === true) {
      // The port contract gives `value` the generic T shape on success.
      return ok(value.value as T)
    }
    const error = value.error
    if (isRecord(error) && typeof error.code === 'string') {
      const denial: Denial = {
        code: error.code,
        message: typeof error.message === 'string' ? error.message : 'the local files operation was denied',
      }
      return { ok: false, error: denial }
    }
    return fail(fallbackCode, 'the local files operation was denied')
  }
  // The port contract gives a bare answer the generic T shape.
  return ok(value as T)
}

function joinRoot(rootPath: string, components: readonly string[], platform: Platform): string {
  if (components.length === 0) return rootPath
  const separator = platform === 'win32' ? '\\' : '/'
  const base = rootPath.endsWith('/') || (platform === 'win32' && rootPath.endsWith('\\'))
    ? rootPath.slice(0, -1)
    : rootPath
  return `${base}${separator}${components.join(separator)}`
}

function detectAbsolute(input: LocalRootInput, platform: Platform): string | undefined {
  if (typeof input.absolutePath === 'string') return input.absolutePath
  if (typeof input.path === 'string') {
    if (platform === 'win32' ? /^[A-Za-z]:[\\/]/u.test(input.path) : input.path.startsWith('/')) return input.path
  }
  return undefined
}

function relativeComponentsFromInput(input: LocalRootInput, allowRoot: boolean, platform: Platform): Result<readonly string[]> {
  if (input.components !== undefined) {
    const parsed = parseFileRelativeComponents(input.components)
    if (!parsed.ok) return parsed
    if (!allowRoot && parsed.value.length === 0) return fail('invalid-ref', 'a file path is required')
    return parsed
  }
  if (input.relativePath !== undefined) {
    const parsed = parseFileRelativeComponents(input.relativePath)
    if (!parsed.ok) return parsed
    if (!allowRoot && parsed.value.length === 0) return fail('invalid-ref', 'a file path is required')
    return parsed
  }
  if (typeof input.path === 'string') {
    if (platform === 'win32' ? /^[A-Za-z]:[\\/]/u.test(input.path) : input.path.startsWith('/')) return ok([])
    const parsed = parseFileRelativeComponents(input.path)
    if (!parsed.ok) return parsed
    if (!allowRoot && parsed.value.length === 0) return fail('invalid-ref', 'a file path is required')
    return parsed
  }
  if (!allowRoot) return fail('invalid-ref', 'a file path is required')
  return ok([])
}

function rootInputOf(input: LocalRootInput | undefined): unknown {
  return input?.root ?? input?.rootRef ?? 'primary'
}

function withheldCheck(withheldPaths: readonly string[], candidate: string, platform: Platform): boolean {
  return withheldPaths.some(withheld => withinRoot(withheld, candidate, platform))
}

function resolveRoot(scope: FeatureScope, rootInput: unknown): Result<LocalRootInfo> {
  const normalized = normalizeRootRef(rootInput)
  if (!normalized.ok) return normalized
  const root = normalized.value
  const withheldPaths: string[] = []
  for (const member of scope.registered) {
    if (member.state !== 'available') withheldPaths.push(member.path)
  }
  if (root === 'primary') {
    if (scope.primaryRoot.length === 0) return fail('session-unavailable', 'the session has no primary root')
    return ok({
      root,
      kind: 'primary',
      path: scope.primaryRoot,
      rootKey: rootRefKey(root),
      withheldPaths,
    })
  }
  if (root.kind === 'remote') {
    return fail('invalid-ref', 'remote roots cannot use the local files operations')
  }
  const available = scope.roots.find(member => member.id === root.rootId)
  if (available === undefined) {
    const registered = scope.registered.find(member => member.id === root.rootId)
    if (registered !== undefined && registered.state !== 'available') {
      return fail('path-withheld', 'the selected root is registered but withheld')
    }
    return fail('root-unavailable', 'the selected additional root is not available')
  }
  return ok({
    root,
    kind: 'additional',
    rootId: root.rootId,
    path: available.path,
    ...(available.incarnation === undefined ? {} : { incarnation: available.incarnation }),
    rootKey: rootRefKey(root),
    withheldPaths,
  })
}

function rootStillValid(scope: FeatureScope, previous: LocalRootInfo): Result<true> {
  if (previous.kind === 'primary') {
    if (scope.primaryRoot !== previous.path) return fail('root-unavailable', 'the primary root changed during the operation')
    return ok(true)
  }
  const current = scope.roots.find(member => member.id === previous.rootId)
  if (current === undefined) {
    const registered = scope.registered.find(member => member.id === previous.rootId)
    if (registered !== undefined && registered.state !== 'available') {
      return fail('path-withheld', 'the selected root was withheld during the operation')
    }
    return fail('root-unavailable', 'the selected root was removed during the operation')
  }
  if (current.path !== previous.path) return fail('root-unavailable', 'the selected root path changed during the operation')
  if ((current.incarnation ?? undefined) !== (previous.incarnation ?? undefined)) {
    return fail('root-unavailable', 'the selected root authorization incarnation changed during the operation')
  }
  return ok(true)
}

function admissionTargets(root: RootRef, components: readonly string[]): readonly Relative[] | undefined {
  if (root === 'primary') return undefined
  const rootId = root.rootId as Id
  return [{ member: rootId, components }]
}

function cancellationDenial(budget: Budget, runtime: FilesRuntime): Result<never> | undefined {
  if (runtime.disposed()) return fail('cancelled', 'the Files feature is disposed')
  if (budget.signal.aborted) return fail('cancelled', 'the operation was cancelled')
  if (!(runtime.nowMonoMs() < budget.deadlineMonoMs)) return fail('timeout', 'the operation deadline elapsed')
  return undefined
}

export class LocalFilesEngine {
  private readonly runtime: FilesRuntime
  private readonly local: LocalFilesPort | undefined
  private readonly viewerCandidates: ViewerCandidatesPort | undefined
  private readonly panes = new Map<string, PaneState>()
  private readonly allWatches = new Set<{ readonly dispose: () => Promise<void> }>()
  private generationSequence = 0

  constructor(deps: LocalFilesEngineDeps) {
    this.runtime = deps.runtime
    this.local = deps.local
    this.viewerCandidates = deps.viewerCandidates
  }

  private paneKey(input: LocalTreePaneInput): string {
    return `${input.paneId ?? ''}\0${input.tabId ?? ''}`
  }

  private async canonicalize(port: LocalFilesPort, path: string, budget: Budget): Promise<Result<string>> {
    if (typeof port.canonicalize !== 'function') {
      return fail('capability-missing', 'the local files port does not provide canonical path resolution')
    }
    try {
      const answer = await port.canonicalize(path, budget)
      return portResult<string>(answer, 'invalid-content')
    } catch {
      return fail('operation-failed', 'the local filesystem could not resolve the path')
    }
  }

  private async resolveTailTarget(
    scope: FeatureScope,
    base: ResolvedLocalTarget,
    tailString: string,
    port: LocalFilesPort,
    budget: Budget,
  ): Promise<Result<{ requestedPath: string; canonicalPath: string; relative: readonly string[] }>> {
    if (typeof tailString !== 'string' || tailString.length === 0 || tailString.includes('\0')) {
      return fail('invalid-ref', 'a related relative path is required')
    }
    const platform = scope.platform
    const normalizedTail = platform === 'win32' ? tailString.replace(/\\/gu, '/') : tailString
    if (normalizedTail.startsWith('/') || /^[A-Za-z]:\//u.test(normalizedTail)) {
      return fail('invalid-ref', 'a related path must be relative')
    }
    const baseDir = dirnameOf(base.canonicalTarget, platform)
    const relativeStack = base.relative.length > 0 ? [...base.relative.slice(0, -1)] : []
    const normalizedBase = platform === 'win32' ? baseDir.replace(/\\/gu, '/') : baseDir
    const drivePrefix = /^[A-Za-z]:\//u.test(normalizedBase)
      ? normalizedBase.slice(0, 3)
      : normalizedBase.startsWith('/') ? '/' : ''
    const stack = normalizedBase.slice(drivePrefix.length).split('/').filter(segment => segment.length > 0)
    for (const segment of normalizedTail.split('/')) {
      if (segment === '' || segment === '.') continue
      if (segment === '..') {
        if (stack.length === 0) {
          return fail('outside-root', 'the related path escapes the selected root')
        }
        stack.pop()
        if (relativeStack.length > 0) relativeStack.pop()
        continue
      }
      stack.push(segment)
      relativeStack.push(segment)
    }
    if (stack.length === 0 && relativeStack.length === 0 && normalizedBase === '/') {
      return fail('invalid-ref', 'a related file path is required')
    }
    const joined = platform === 'win32'
      ? (drivePrefix === '/' ? '/' : drivePrefix.replace(/\//gu, '\\')) + stack.join('\\')
      : `${drivePrefix}${stack.join('/')}`
    const requestedPath = joined
    const rootInfo = base.rootInfo
    if (withheldCheck(rootInfo.withheldPaths, requestedPath, platform)) {
      return fail('path-withheld', 'the related path sits in a registered-but-withheld root')
    }
    const canonical = await this.canonicalize(port, requestedPath, budget)
    if (!canonical.ok) return canonical
    if (withheldCheck(rootInfo.withheldPaths, canonical.value, platform)) {
      return fail('path-withheld', 'the resolved related path sits in a registered-but-withheld root')
    }
    if (!withinRoot(base.canonicalRoot, canonical.value, platform)) {
      return fail('outside-root', 'the related path escapes the selected root')
    }
    return ok({ requestedPath, canonicalPath: canonical.value, relative: relativeStack })
  }

  private async resolveTarget(
    scope: FeatureScope,
    input: LocalRootInput,
    allowRoot: boolean,
    budget: Budget,
  ): Promise<Result<ResolvedLocalTarget>> {
    const port = this.local
    if (port === undefined) return fail('capability-missing', 'the local files port is not mounted')
    const rootInfo = resolveRoot(scope, rootInputOf(input))
    if (!rootInfo.ok) return rootInfo
    const platform = scope.platform
    const absolute = detectAbsolute(input, platform)
    let requestedPath: string
    let relative: readonly string[] = []
    if (absolute !== undefined) {
      const valid = validateCanonicalPath(absolute, platform)
      if (!valid.ok) return fail('invalid-ref', valid.error.message)
      requestedPath = absolute
      if (!withinRoot(rootInfo.value.path, absolute, platform)) {
        if (withheldCheck(rootInfo.value.withheldPaths, absolute, platform)) {
          return fail('path-withheld', 'the requested path sits in a registered-but-withheld root')
        }
        return fail('outside-root', 'the requested path is outside the selected root')
      }
    } else {
      const components = relativeComponentsFromInput(input, allowRoot, platform)
      if (!components.ok) return components
      relative = components.value
      requestedPath = joinRoot(rootInfo.value.path, components.value, platform)
    }
    if (withheldCheck(rootInfo.value.withheldPaths, requestedPath, platform)) {
      return fail('path-withheld', 'the requested path sits in a registered-but-withheld root')
    }
    const rootCanonical = await this.canonicalize(port, rootInfo.value.path, budget)
    if (!rootCanonical.ok) {
      return fail('root-unavailable', 'the selected root could not be resolved')
    }
    // On an admitted read the recorded grant must still resolve to the same
    // canonical root; a replaced directory or symlink makes it unavailable.
    if ((scope.activeTool === 'files' || scope.activeTool === 'search') &&
      !samePath(rootCanonical.value, rootInfo.value.path, platform)) {
      return fail('root-unavailable', 'the admitted root changed')
    }
    const targetCanonical = await this.canonicalize(port, requestedPath, budget)
    if (!targetCanonical.ok) return targetCanonical
    if (withheldCheck(rootInfo.value.withheldPaths, targetCanonical.value, platform)) {
      return fail('path-withheld', 'the resolved path sits in a registered-but-withheld root')
    }
    if (!withinRoot(rootCanonical.value, targetCanonical.value, platform)) {
      return fail('outside-root', 'the resolved path escapes the selected root')
    }
    if (relative.length === 0 && rootInfo.value.path !== requestedPath) {
      // An absolute target below the root: derive its components for the port
      // and for node identity, without using a host path module.
      const prefix = rootInfo.value.path.endsWith('/') || (platform === 'win32' && rootInfo.value.path.endsWith('\\'))
        ? rootInfo.value.path
        : `${rootInfo.value.path}${platform === 'win32' ? '\\' : '/'}`
      if (requestedPath.startsWith(prefix)) {
        relative = requestedPath.slice(prefix.length).split(platform === 'win32' ? '\\' : '/').filter(part => part.length > 0)
      }
    }
    return ok({
      rootInfo: rootInfo.value,
      requestedPath,
      canonicalRoot: rootCanonical.value,
      canonicalTarget: targetCanonical.value,
      relative,
    })
  }

  private async runLocal<T>(input: LocalRootInput, spec: LocalOperationSpec<T>): Promise<Result<T>> {
    const runtime = this.runtime
    if (runtime.disposed()) return fail('cancelled', 'the Files feature is disposed')
    const origin = await runtime.originFor(input)
    if (!origin.ok) return origin
    const budget = runtime.budgetFor(input, spec.timeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS)
    const cancelled = cancellationDenial(budget, runtime)
    if (cancelled !== undefined) return cancelled
    const port = this.local
    if (port === undefined) return fail('capability-missing', 'the local files port is not mounted')
    const root = normalizeRootRef(rootInputOf(input))
    const componentsForAdmission = componentsForAdmissionOf(input)
    const targets = root.ok ? admissionTargets(root.value, componentsForAdmission) : undefined
    const request = runtime.admission(
      origin.value,
      `files.local.${spec.operation}`,
      input,
      spec.kind,
      targets,
    )
    const pre = await runtime.gate.run(request, budget, async context => {
      runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, input)
      if (!sessionCheck.ok) return sessionCheck
      const resolved = await this.resolveTarget(context.scope, input, spec.allowRoot, budget)
      if (!resolved.ok) return resolved
      const value = await spec.run(context.scope, resolved.value, budget, port, context, input)
      if (!value.ok) return value
      return ok({ value: value.value, scope: context.scope, root: resolved.value.rootInfo })
    })
    if (!pre.ok) return pre
    const post = await runtime.gate.run(request, budget, async context => {
      runtime.updateScope(context.scope)
      const afterCancel = cancellationDenial(budget, runtime)
      if (afterCancel !== undefined) return afterCancel
      if (!sameScopeIdentity(pre.value.scope, context.scope)) {
        return fail('session-stale', 'the authorization incarnation changed before delivery')
      }
      if (!sameOrigin(pre.value.scope.origin, context.scope.origin)) {
        return fail('session-stale', 'the Session origin changed before delivery')
      }
      const stillValid = rootStillValid(context.scope, pre.value.root)
      if (!stillValid.ok) return stillValid
      return ok(pre.value.value)
    })
    return post
  }

  async list(input: LocalRootInput): Promise<Result<LocalListing>> {
    if (this.local?.list === undefined) return fail('capability-missing', 'the local files port cannot list directories')
    return await this.runLocal(input, {
      operation: 'list',
      kind: 'list',
      allowRoot: true,
      run: async (_scope, target, budget, port) => {
        try {
          const answer = await port.list!({
            path: target.canonicalTarget,
            rootPath: target.canonicalRoot,
            requestedPath: target.requestedPath,
            relative: target.relative,
          }, budget)
          const result = portResult<LocalListing>(answer, 'invalid-listing')
          if (!result.ok) return result
          if (!isRecord(result.value) || !Array.isArray(result.value.entries)) {
            return fail('invalid-listing', 'the local files port returned an invalid listing')
          }
          const entries: LocalFileEntry[] = []
          for (const entry of result.value.entries) {
            if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name.length === 0
              || entry.name.includes('/') || entry.name.includes('\0')) {
              return fail('invalid-listing', 'the local files port returned an invalid entry')
            }
            if (entry.type !== 'file' && entry.type !== 'directory' && entry.type !== 'symlink' && entry.type !== 'other') {
              return fail('invalid-listing', 'the local files port returned an invalid entry type')
            }
            entries.push({ name: entry.name, type: entry.type })
          }
          return ok({
            entries,
            ...(typeof result.value.truncated === 'boolean' ? { truncated: result.value.truncated } : {}),
          })
        } catch {
          return fail('operation-failed', 'the local filesystem listing failed')
        }
      },
    })
  }

  async stat(input: LocalRootInput): Promise<Result<LocalStat>> {
    if (this.local?.stat === undefined) return fail('capability-missing', 'the local files port cannot stat files')
    return await this.runLocal(input, {
      operation: 'stat',
      kind: 'stat',
      allowRoot: false,
      run: async (_scope, target, budget, port) => {
        try {
          const answer = await port.stat!({
            path: target.canonicalTarget,
            rootPath: target.canonicalRoot,
            requestedPath: target.requestedPath,
            relative: target.relative,
          }, budget)
          return portResult<LocalStat>(answer, 'invalid-content')
        } catch {
          return fail('operation-failed', 'the local filesystem stat failed')
        }
      },
    })
  }

  async read(input: LocalReadInput): Promise<Result<LocalTextContent>> {
    if (this.local?.read === undefined) return fail('capability-missing', 'the local files port cannot read files')
    return await this.runLocal(input, {
      operation: 'read',
      kind: 'read',
      allowRoot: false,
      run: async (_scope, target, budget, port) => {
        try {
          const answer = await port.read!({
            path: target.canonicalTarget,
            rootPath: target.canonicalRoot,
            requestedPath: target.requestedPath,
            relative: target.relative,
            ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
          }, budget)
          return portResult<LocalTextContent>(answer, 'invalid-content')
        } catch {
          return fail('operation-failed', 'the local filesystem read failed')
        }
      },
    })
  }

  async readBytes(input: LocalReadBytesInput): Promise<Result<LocalByteContent>> {
    if (this.local?.readBytes === undefined) return fail('capability-missing', 'the local files port cannot read bytes')
    const rangeOptions = {
      ...(input.offset === undefined ? {} : { offset: input.offset }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.length === undefined ? {} : { length: input.length }),
      ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
    }
    if (typeof input.baseFile === 'string') {
      const common: LocalRootInput = {
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        ...(input.session === undefined ? {} : { session: input.session }),
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.budget === undefined ? {} : { budget: input.budget }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.root === undefined ? {} : { root: input.root }),
        ...(input.rootRef === undefined ? {} : { rootRef: input.rootRef }),
        ...(input.paneId === undefined ? {} : { paneId: input.paneId }),
        ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      }
      const baseInput: LocalRootInput = input.baseFile.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(input.baseFile)
        ? { ...common, absolutePath: input.baseFile }
        : { ...common, relativePath: input.baseFile }
      let tailString: string | undefined
      if (typeof input.relativePath === 'string') tailString = input.relativePath
      else if (Array.isArray(input.relativePath)) tailString = input.relativePath.join('/')
      else if (Array.isArray(input.components)) tailString = input.components.join('/')
      else if (typeof input.path === 'string') tailString = input.path
      if (tailString === undefined || tailString.length === 0) {
        return fail('invalid-ref', 'readBytes with baseFile requires a relative tail path')
      }
      return await this.runLocal(baseInput, {
        operation: 'readBytes',
        kind: 'read',
        allowRoot: false,
        run: async (scope, base, budget, port) => {
          if (this.local?.canonicalize === undefined) return fail('capability-missing', 'the local files port cannot resolve paths')
          const resolved = await this.resolveTailTarget(scope, base, tailString, port, budget)
          if (!resolved.ok) return resolved
          try {
            const answer = await port.readBytes!({
              path: resolved.value.canonicalPath,
              rootPath: base.canonicalRoot,
              requestedPath: resolved.value.requestedPath,
              relative: resolved.value.relative,
              ...rangeOptions,
            }, budget)
            const result = portResult<LocalByteContent>(answer, 'invalid-content')
            if (!result.ok) return result
            if (!isRecord(result.value) || !(result.value.bytes instanceof Uint8Array)) {
              return fail('invalid-content', 'the local files port returned invalid bytes')
            }
            return ok({
              bytes: result.value.bytes,
              ...(typeof result.value.size === 'number' ? { size: result.value.size } : {}),
            })
          } catch {
            return fail('operation-failed', 'the local filesystem byte read failed')
          }
        },
      })
    }
    return await this.runLocal(input, {
      operation: 'readBytes',
      kind: 'read',
      allowRoot: false,
      run: async (_scope, target, budget, port) => {
        try {
          const answer = await port.readBytes!({
            path: target.canonicalTarget,
            rootPath: target.canonicalRoot,
            requestedPath: target.requestedPath,
            relative: target.relative,
            ...rangeOptions,
          }, budget)
          const result = portResult<LocalByteContent>(answer, 'invalid-content')
          if (!result.ok) return result
          if (!isRecord(result.value) || !(result.value.bytes instanceof Uint8Array)) {
            return fail('invalid-content', 'the local files port returned invalid bytes')
          }
          return ok({
            bytes: result.value.bytes,
            ...(typeof result.value.size === 'number' ? { size: result.value.size } : {}),
          })
        } catch {
          return fail('operation-failed', 'the local filesystem byte read failed')
        }
      },
    })
  }

  async readAll(input: LocalRootInput): Promise<Result<LocalTextContent>> {
    if (this.local?.readAll === undefined) return fail('capability-missing', 'the local files port cannot read whole files')
    return await this.runLocal(input, {
      operation: 'readAll',
      kind: 'read',
      allowRoot: false,
      run: async (_scope, target, budget, port) => {
        try {
          const answer = await port.readAll!({
            path: target.canonicalTarget,
            rootPath: target.canonicalRoot,
            requestedPath: target.requestedPath,
            relative: target.relative,
          }, budget)
          return portResult<LocalTextContent>(answer, 'invalid-content')
        } catch {
          return fail('operation-failed', 'the local filesystem readAll failed')
        }
      },
    })
  }

  async readRelated(input: LocalRelatedInput): Promise<Result<LocalTextContent>> {
    if (this.local?.readRelated === undefined) return fail('capability-missing', 'the local files port cannot read related files')
    const common: LocalRootInput = {
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.session === undefined ? {} : { session: input.session }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.budget === undefined ? {} : { budget: input.budget }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.root === undefined ? {} : { root: input.root }),
      ...(input.rootRef === undefined ? {} : { rootRef: input.rootRef }),
      ...(input.paneId === undefined ? {} : { paneId: input.paneId }),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
    }
    let tailInput: string | readonly string[] | undefined = input.relatedPath
    let baseSource: string | readonly string[] | undefined
    if (tailInput !== undefined) {
      baseSource = input.basePath ?? input.base ?? input.baseComponents ?? input.path ?? input.components ?? input.relativePath
    } else {
      tailInput = input.relativePath
      baseSource = input.basePath ?? input.base ?? input.baseComponents ?? input.absolutePath ?? input.path ?? input.components
    }
    if (tailInput === undefined || baseSource === undefined) {
      return fail('invalid-ref', 'readRelated requires a base path and a relative related path')
    }
    const tailString = typeof tailInput === 'string' ? tailInput : tailInput.join('/')
    const baseInput: LocalRootInput = (() => {
      if (Array.isArray(baseSource)) return { ...common, components: baseSource }
      if (typeof baseSource !== 'string') return { ...common }
      if (baseSource.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(baseSource)) return { ...common, absolutePath: baseSource }
      return { ...common, relativePath: baseSource }
    })()
    if (baseInput.absolutePath === undefined && baseInput.relativePath === undefined && baseInput.components === undefined) {
      return fail('invalid-ref', 'readRelated requires a base path')
    }
    return await this.runLocal(baseInput, {
      operation: 'readRelated',
      kind: 'read',
      allowRoot: false,
      run: async (scope, base, budget, port) => {
        const resolved = await this.resolveTailTarget(scope, base, tailString, port, budget)
        if (!resolved.ok) return resolved
        try {
          const answer = await port.readRelated!({
            path: resolved.value.canonicalPath,
            rootPath: base.canonicalRoot,
            requestedPath: resolved.value.requestedPath,
            relative: resolved.value.relative,
            basePath: base.canonicalTarget,
            relativePath: scope.platform === 'win32' ? tailString.replace(/\\/gu, '/') : tailString,
          }, budget)
          return portResult<LocalTextContent>(answer, 'invalid-content')
        } catch {
          return fail('operation-failed', 'the local filesystem readRelated failed')
        }
      },
    })
  }

  async search(input: LocalSearchInput): Promise<Result<LocalSearchResult>> {
    if (this.local?.search === undefined) return fail('capability-missing', 'the local files port cannot search')
    if (typeof input.query !== 'string' || input.query.trim().length === 0) {
      return fail('invalid-ref', 'a nonempty search query is required')
    }
    const query = input.query.trim()
    return await this.runLocal(input, {
      operation: 'search',
      kind: 'search',
      allowRoot: true,
      run: async (scope, target, budget, port) => {
        if (scope.activeTool === 'search' &&
          target.rootInfo.withheldPaths.some(path => withinRoot(target.canonicalTarget, path, scope.platform))) {
          return fail('path-withheld', 'the search would cross a withheld boundary')
        }
        try {
          const answer = await port.search!({
            rootPath: target.canonicalTarget,
            requestedRootPath: target.requestedPath,
            query,
            ...(input.excludedPaths === undefined ? {} : { excludedPaths: input.excludedPaths }),
            ...(input.includeHidden === undefined ? {} : { includeHidden: input.includeHidden }),
            ...(input.respectGitignore === undefined ? {} : { respectGitignore: input.respectGitignore }),
          }, budget)
          const result = portResult<LocalSearchResult>(answer, 'invalid-search')
          if (!result.ok) return result
          if (!isRecord(result.value) || !Array.isArray(result.value.matches)
            || typeof result.value.truncated !== 'boolean' || typeof result.value.incomplete !== 'boolean') {
            return fail('invalid-search', 'the local files port returned an invalid search result')
          }
          const matches: LocalSearchMatch[] = []
          for (const match of result.value.matches) {
            if (!isRecord(match) || typeof match.path !== 'string' || match.path.length === 0
              || (match.type !== 'file' && match.type !== 'directory')) {
              return fail('invalid-search', 'the local files port returned an invalid search match')
            }
            matches.push({ path: match.path, type: match.type })
          }
          return ok({ matches, truncated: result.value.truncated, incomplete: result.value.incomplete })
        } catch {
          return fail('operation-failed', 'the local filesystem search failed')
        }
      },
    })
  }

  async openTarget(input: LocalRootInput): Promise<Result<LocalOpenTarget>> {
    const candidates = this.viewerCandidates
    const capabilities = deriveFilesCapabilitySurfaces({ viewerCandidates: candidates })
    if (candidates === undefined || !filesCapabilityAvailable(capabilities.viewer)) {
      return fail('capability-missing', 'the host has no Viewer candidates port')
    }
    return await this.runLocal(input, {
      operation: 'openTarget',
      kind: 'read',
      allowRoot: false,
      run: async (scope, target, _budget, _port, _context, rawInput) => {
        const sessionId = input.sessionId ?? input.session ?? scope.session
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          return fail('invalid-ref', 'a sessionId is required to build a local open target')
        }
        // The Host file address codec would turn POSIX name bytes into
        // separators. Keep the raw path available to non-Viewer operations.
        if (scope.platform !== 'win32' && target.canonicalTarget.includes('\\')) {
          return fail('capability-missing', 'the Viewer address cannot represent this local path')
        }
        const address = localOpenAddress({ sessionId, path: target.canonicalTarget })
        let verdict: Result<boolean>
        try {
          const answer = await candidates.canOpen(address)
          verdict = portResult<boolean>(answer, 'capability-missing')
        } catch {
          return fail('capability-missing', 'the Viewer candidates port failed')
        }
        if (!verdict.ok) return verdict
        const kind = rawInput.rowKind === 'directory' ? 'directory' : 'file'
        const value = { sessionId, path: target.canonicalTarget }
        const menuTarget = { kind, value } as const
        return ok({
          address,
          fileAddress: address,
          target: menuTarget,
          menuTarget,
          canOpen: verdict.value === true,
          sessionId,
          path: target.canonicalTarget,
        })
      },
    })
  }

  private normalizeWatchHandle(value: unknown): Result<{ dispose(): Promise<void> }> {
    if (typeof value === 'function') {
      return ok({ dispose: async () => { await (value as () => void | Promise<void>)() } })
    }
    if (isRecord(value)) {
      if (typeof value.dispose === 'function') {
        const dispose = value.dispose as () => void | Promise<void>
        return ok({ dispose: async () => { await dispose.call(value) } })
      }
      if (typeof value.unsubscribe === 'function') {
        const unsubscribe = value.unsubscribe as () => void | Promise<void>
        return ok({ dispose: async () => { await unsubscribe.call(value) } })
      }
    }
    return fail('capability-missing', 'the local files port returned an invalid watch handle')
  }

  async watch(input: LocalWatchInput, listener?: (frame: LocalWatchFrame) => void): Promise<Result<LocalWatchSubscription>> {
    const port = this.local
    if (port === undefined || (port.watch === undefined && port.changes === undefined)) {
      return fail('capability-missing', 'the local files port cannot watch paths')
    }
    const runtime = this.runtime
    const frameListener = listener ?? input.onFrame ?? (() => undefined)
    const origin = await runtime.originFor(input)
    if (!origin.ok) return origin
    const budget = runtime.budgetFor(input, DEFAULT_LOCAL_TIMEOUT_MS)
    const cancelled = cancellationDenial(budget, runtime)
    if (cancelled !== undefined) return cancelled
    const pane = input.paneId !== undefined || input.tabId !== undefined ? this.panes.get(this.paneKey(input)) : undefined
    const expectedGeneration = pane?.generation
    const expectedRootKey = pane?.rootKey
    let expectedScopeIncarnation = panesScopeIncarnation(pane)
    const root = normalizeRootRef(rootInputOf(input))
    const request = runtime.admission(
      origin.value,
      'files.local.watch',
      input,
      'list',
      root.ok ? admissionTargets(root.value, []) : undefined,
    )
    const active = { value: true }
    let handle: { dispose(): Promise<void> } | undefined
    const pre = await runtime.gate.run(request, budget, async context => {
      runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, input)
      if (!sessionCheck.ok) return sessionCheck
      const resolved = await this.resolveTarget(context.scope, input, true, budget)
      if (!resolved.ok) return resolved
      expectedScopeIncarnation = context.scope.incarnation
      const onFrame = (frame: LocalWatchFrame): void => {
        if (!active.value || runtime.disposed()) return
        const currentPane = pane === undefined ? undefined : this.panes.get(this.paneKey(input))
        if (pane !== undefined) {
          if (currentPane !== pane || currentPane.generation !== expectedGeneration
            || currentPane.rootKey !== expectedRootKey || currentPane.disposed) {
            active.value = false
            return
          }
        }
        const frameOrigin = origin.value
        const frameBudget = runtime.budgetFor(input.signal === undefined ? {} : { signal: input.signal }, DEFAULT_LOCAL_TIMEOUT_MS)
        void runtime.gate.run(
          runtime.admission(frameOrigin, 'files.local.watch.frame', input, 'list'),
          frameBudget,
          async frameContext => {
            runtime.updateScope(frameContext.scope)
            if (!active.value || runtime.disposed()) return fail('cancelled', 'the watch is disposed')
            if (!sameOrigin(frameOrigin, frameContext.scope.origin)) return fail('session-stale', 'the Session changed')
            if (expectedScopeIncarnation !== undefined && frameContext.scope.incarnation !== expectedScopeIncarnation) {
              return fail('root-unavailable', 'the authorization incarnation changed')
            }
            if (currentPane !== undefined && (currentPane.generation !== expectedGeneration
              || currentPane.rootKey !== expectedRootKey || currentPane.disposed)) {
              active.value = false
              return fail('session-stale', 'the selected root changed')
            }
            const rootValid = rootStillValid(frameContext.scope, resolved.value.rootInfo)
            if (!rootValid.ok) return rootValid
            frameListener(frame)
            return ok(true)
          },
        ).then(result => {
          if (!result.ok && result.error.code === 'session-stale') active.value = false
        }, () => undefined)
      }
      const method = port.watch ?? port.changes
      try {
        const answer = await method!.call(port, {
          path: resolved.value.canonicalTarget,
          rootPath: resolved.value.canonicalRoot,
          requestedPath: resolved.value.requestedPath,
          relative: resolved.value.relative,
        }, onFrame, budget)
        const raw = portResult<LocalWatchResult>(answer, 'capability-missing')
        if (!raw.ok) return raw
        const normalized = this.normalizeWatchHandle(raw.value)
        if (!normalized.ok) return normalized
        handle = normalized.value
        return ok({ handle: normalized.value, scope: context.scope, root: resolved.value.rootInfo })
      } catch {
        return fail('operation-failed', 'the local watch subscription failed')
      }
    })
    if (!pre.ok) {
      if (handle !== undefined) await handle.dispose().catch(() => undefined)
      return pre
    }
    const post = await runtime.gate.run(request, budget, async context => {
      runtime.updateScope(context.scope)
      if (!sameScopeIdentity(pre.value.scope, context.scope)) {
        return fail('session-stale', 'the authorization incarnation changed before delivery')
      }
      if (!rootStillValid(context.scope, pre.value.root).ok) {
        return fail('root-unavailable', 'the selected root changed before delivery')
      }
      return ok(true)
    })
    if (!post.ok) {
      active.value = false
      await pre.value.handle.dispose().catch(() => undefined)
      return post
    }
    const currentHandle = pre.value.handle
    const subscriptionObject: LocalWatchSubscription = {
      async dispose() {
        if (!active.value) return
        active.value = false
        if (pane !== undefined) pane.watches.delete(tracked)
        thisWatches.delete(tracked)
        await currentHandle.dispose().catch(() => undefined)
      },
      async unsubscribe() {
        await subscriptionObject.dispose()
      },
    }
    const tracked = { dispose: () => subscriptionObject.dispose() }
    const thisWatches = this.allWatches
    this.allWatches.add(tracked)
    if (pane !== undefined && pane === this.panes.get(this.paneKey(input)) && pane.generation === expectedGeneration) {
      pane.watches.add(tracked)
    }
    return ok(subscriptionObject)
  }

  async changes(input: LocalWatchInput, listener?: (frame: LocalWatchFrame) => void): Promise<Result<LocalWatchSubscription>> {
    return await this.watch(input, listener)
  }

  async selectRoot(input: LocalSelectRootInput): Promise<Result<LocalTreeStateView>> {
    const runtime = this.runtime
    if (runtime.disposed()) return fail('cancelled', 'the Files feature is disposed')
    const rootRaw = input.root ?? input.rootRef ?? 'primary'
    const root = normalizeRootRef(rootRaw)
    if (!root.ok) return root
    const origin = await runtime.originFor(input)
    if (!origin.ok) return origin
    const budget = runtime.budgetFor(input, DEFAULT_LOCAL_TIMEOUT_MS)
    const key = this.paneKey(input)
    const previous = this.panes.get(key)
    const request = runtime.admission(origin.value, 'files.tree.selectRoot', input, 'list', admissionTargets(root.value, []))
    const pre = await runtime.gate.run(request, budget, async context => {
      runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, input)
      if (!sessionCheck.ok) return sessionCheck
      if (root.value !== 'primary' && root.value.kind !== 'remote') {
        const resolvedRoot = resolveRoot(context.scope, root.value)
        if (!resolvedRoot.ok) return resolvedRoot
      }
      return ok({ scope: context.scope })
    })
    if (!pre.ok) return pre
    const sessionId = input.sessionId ?? input.session ?? pre.value.scope.session
    if (previous !== undefined) this.disposePane(previous)
    this.generationSequence += 1
    const scopeRoot = root.value !== 'primary' && root.value.kind === 'additional'
      ? pre.value.scope.roots.find(member => member.id === (root.value as Readonly<{ kind: 'additional'; rootId: string }>).rootId)
      : undefined
    const state: PaneState = {
      sessionId,
      paneId: input.paneId ?? '',
      tabId: input.tabId ?? '',
      root: root.value,
      rootKey: rootRefKey(root.value),
      scopeIncarnation: pre.value.scope.incarnation,
      rootIncarnation: scopeRoot?.incarnation,
      generation: this.generationSequence,
      lifetime: new AbortController(),
      disposed: false,
      expanded: new Set(),
      cache: new Map(),
      watches: new Set(),
    }
    this.panes.set(key, state)
    const post = await runtime.gate.run(request, budget, async context => {
      runtime.updateScope(context.scope)
      if (this.panes.get(key) !== state || state.disposed) return fail('session-stale', 'the root selection was superseded')
      if (context.scope.incarnation !== state.scopeIncarnation) {
        if (this.panes.get(key) === state) this.disposePane(state)
        return fail('session-stale', 'the authorization incarnation changed before delivery')
      }
      return ok(true)
    })
    if (!post.ok) {
      if (this.panes.get(key) === state) this.disposePane(state)
      return post
    }
    return ok(this.viewOf(state))
  }

  private disposePane(state: PaneState): void {
    if (state.disposed) return
    state.disposed = true
    state.lifetime.abort()
    for (const watch of [...state.watches]) void watch.dispose().catch(() => undefined)
    state.watches.clear()
    for (const [key, value] of [...this.panes.entries()]) {
      if (value === state) this.panes.delete(key)
    }
  }

  private viewOf(state: PaneState): LocalTreeStateView {
    const entries: Record<string, readonly LocalFileEntry[]> = {}
    for (const [key, value] of state.cache) entries[key] = value
    return {
      sessionId: state.sessionId,
      paneId: state.paneId,
      tabId: state.tabId,
      root: state.root,
      rootKey: state.rootKey,
      scopeIncarnation: state.scopeIncarnation,
      generation: state.generation,
      expanded: [...state.expanded],
      entries,
    }
  }

  async expand(input: LocalExpandInput): Promise<Result<LocalListing>> {
    const key = this.paneKey(input)
    const state = this.panes.get(key)
    if (state === undefined || state.disposed) return fail('session-stale', 'no selected root exists for this pane')
    if (input.sessionId !== undefined && input.sessionId !== state.sessionId) {
      return fail('session-stale', 'the pane belongs to another Session')
    }
    const requestedRoot = input.root ?? input.rootRef
    if (requestedRoot !== undefined) {
      const normalized = normalizeRootRef(requestedRoot)
      if (!normalized.ok) return normalized
      if (rootRefKey(normalized.value) !== state.rootKey) {
        return fail('session-stale', 'the pane selected another root')
      }
    }
    const generation = state.generation
    const rootKey = state.rootKey
    const relative = parseFileRelativeComponents(input.components ?? input.relativePath ?? input.path)
    if (!relative.ok) return relative
    const listingInput: LocalRootInput = {
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.budget === undefined ? {} : { budget: input.budget }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      root: state.root,
      components: relative.value,
      ...(input.paneId === undefined ? {} : { paneId: input.paneId }),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
    }
    if (this.local?.list === undefined) return fail('capability-missing', 'the local files port cannot list directories')
    const result = await this.runLocal(listingInput, {
      operation: 'expand',
      kind: 'list',
      allowRoot: true,
      run: async (_scope, target, budget, port) => {
        try {
          const answer = await port.list!({
            path: target.canonicalTarget,
            rootPath: target.canonicalRoot,
            requestedPath: target.requestedPath,
            relative: target.relative,
          }, budget)
          const parsed = portResult<LocalListing>(answer, 'invalid-listing')
          if (!parsed.ok) return parsed
          if (!isRecord(parsed.value) || !Array.isArray(parsed.value.entries)) {
            return fail('invalid-listing', 'the local files port returned an invalid listing')
          }
          const entries: LocalFileEntry[] = []
          for (const entry of parsed.value.entries) {
            if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name.length === 0
              || (entry.type !== 'file' && entry.type !== 'directory' && entry.type !== 'symlink' && entry.type !== 'other')) {
              return fail('invalid-listing', 'the local files port returned an invalid entry')
            }
            entries.push({ name: entry.name, type: entry.type })
          }
          return ok({
            entries,
            ...(typeof parsed.value.truncated === 'boolean' ? { truncated: parsed.value.truncated } : {}),
          })
        } catch {
          return fail('operation-failed', 'the local filesystem listing failed')
        }
      },
    })
    if (!result.ok) return result
    const current = this.panes.get(key)
    if (current !== state || state.disposed || state.generation !== generation || state.rootKey !== rootKey) {
      return fail('session-stale', 'the tree changed while the directory was loading; stale result dropped')
    }
    const relKey = relative.value.join('/')
    state.expanded.add(relKey)
    state.cache.set(relKey, result.value.entries)
    return result
  }

  async collapse(input: LocalCollapseInput): Promise<Result<LocalTreeStateView>> {
    const key = this.paneKey(input)
    const state = this.panes.get(key)
    if (state === undefined || state.disposed) return fail('session-stale', 'no selected root exists for this pane')
    if (input.sessionId !== undefined && input.sessionId !== state.sessionId) {
      return fail('session-stale', 'the pane belongs to another Session')
    }
    const relKey = (() => {
      if (input.components !== undefined || input.relativePath !== undefined || input.path !== undefined) {
        const parsed = parseFileRelativeComponents(input.components ?? input.relativePath ?? input.path)
        return parsed.ok ? parsed.value.join('/') : undefined
      }
      return undefined
    })()
    if (relKey === undefined) {
      state.expanded.clear()
      state.cache.clear()
    } else {
      state.expanded.delete(relKey)
      state.cache.delete(relKey)
    }
    return ok(this.viewOf(state))
  }

  treeState(input: LocalTreePaneInput): Result<LocalTreeStateView> {
    const state = this.panes.get(this.paneKey(input))
    if (state === undefined || state.disposed) return fail('session-stale', 'no selected root exists for this pane')
    if (input.sessionId !== undefined && input.sessionId !== state.sessionId) {
      return fail('session-stale', 'the pane belongs to another Session')
    }
    return ok(this.viewOf(state))
  }

  dispose(): void {
    for (const state of [...this.panes.values()]) this.disposePane(state)
    for (const watch of [...this.allWatches]) void watch.dispose().catch(() => undefined)
    this.allWatches.clear()
  }
}

function dirnameOf(path: string, platform: Platform): string {
  if (platform === 'win32') {
    const normalized = path.replace(/\\/gu, '/')
    if (/^[A-Za-z]:\/?$/u.test(normalized)) return path
    const index = Math.max(normalized.lastIndexOf('/'), path.lastIndexOf('\\'))
    if (index < 0) return path
    return path.slice(0, index)
  }
  if (path === '/') return '/'
  const index = path.lastIndexOf('/')
  if (index <= 0) return '/'
  return path.slice(0, index)
}

function panesScopeIncarnation(pane: PaneState | undefined): string | undefined {
  return pane?.scopeIncarnation
}

function componentsForAdmissionOf(input: LocalRootInput): readonly string[] {
  if (input.components !== undefined) {
    const parsed = parseFileRelativeComponents(input.components)
    return parsed.ok ? parsed.value : []
  }
  if (input.relativePath !== undefined) {
    const parsed = parseFileRelativeComponents(input.relativePath)
    return parsed.ok ? parsed.value : []
  }
  if (typeof input.path === 'string' && !input.path.startsWith('/')) {
    const parsed = parseFileRelativeComponents(input.path)
    return parsed.ok ? parsed.value : []
  }
  return []
}
