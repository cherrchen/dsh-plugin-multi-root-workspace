/**
 * Additional-root LSP workspace routing. Routes canonical file paths to the
 * matching available additional root's workspace while keeping the primary
 * root's own cwd semantics. Every query is gated and revalidated before its
 * result is delivered; stale late results are dropped.
 */

import type {
  FeatureAdmissionRequest,
  FeatureGate,
  FeatureGateContext,
  FeatureScope,
} from './contracts.ts'
import type { Budget, Id, OriginRef, Platform, Result } from './context-shared.ts'
import {
  LSP_ROUTE_ERROR_CODES,
  checkBudgetNow,
  defaultNowMono,
  errorMessage,
  fail,
  isSignalAborted,
  isAbsolutePath,
  isRecord,
  mergeSignals,
  normalizeAbsolutePath,
  ok,
  parsePath,
  relativeComponents,
  relativePathOf,
  resolveBudget,
  resolvePath,
  samePath,
  sameScopeIdentity,
  selectSessionInput,
  withinRoot,
  type ContextFsPort,
} from './context-shared.ts'

export { LSP_ROUTE_ERROR_CODES }

export type LspCanonicalizePath = (path: string) => Promise<Result<string>> | Result<string>

export type LspRouteRequest = Readonly<{
  filePath: string
  origin?: OriginRef
  sessionId?: string
  session?: object
  workspaceRoot?: string
  cwd?: string
  signal?: AbortSignal
  budget?: Budget
}> & Readonly<Record<string, unknown>>

export type LspRoutedRequest = LspRouteRequest & Readonly<{
  absolutePath: string
  workspaceRoot: string
  primaryRoot: string
  relativePath: string
  relativeComponents: readonly string[]
  filePath: string
  originalFilePath: string
  originalWorkspaceRoot?: string
  cwd: string
}>

export type LspWorkspaceRoute = Readonly<{
  kind: 'primary' | 'additional'
  primaryRoot: string
  workspaceRoot: string
  absolutePath: string
  relativePath: string
  relativeComponents: readonly string[]
  cwd: string
  scopeIncarnation: Id
  sessionOrigin: string
  rootId?: Id
  rootIncarnation?: Id
  request: LspRoutedRequest
}>

export type LspQueryPort = (
  request: LspRoutedRequest,
  signal: AbortSignal,
  route: LspWorkspaceRoute,
) => Promise<Result<unknown> | unknown> | Result<unknown> | unknown

export type LspRouterOptions = Readonly<{
  gate: FeatureGate
  fs?: ContextFsPort
  canonicalizePath?: LspCanonicalizePath
  query?: LspQueryPort
  hasProvider?: () => boolean | Promise<boolean>
  /** Router LSP configuration; absent defaults to configured. `false`/`null`/empty servers mean missing. */
  config?: unknown
  lspConfig?: unknown
  configAvailable?: boolean
  hasConfig?: () => boolean | Promise<boolean>
  origin?: OriginRef
  sessionId?: string
  budget?: import('./context-shared.ts').ContextBudgetOption
  nowMonoMs?: () => number
  defaultTimeoutMs?: number
  platform?: Platform
}>

export type LspRouteInput = LspRouteRequest

export type LspQueryOutcome = Readonly<{
  route: LspWorkspaceRoute
  request: LspRoutedRequest
  result: unknown
  scopeIncarnation: Id
}>

export type LspBinding = Readonly<{
  sessionKey: string
  kind: 'primary' | 'additional'
  rootId?: Id
  rootPath: string
  rootIncarnation?: Id
  workspaceRoot: string
  scopeIncarnation: Id
  absolutePath: string
  relativePath: string
}>

export type LspRouter = Readonly<{
  route(input: LspRouteInput): Promise<Result<LspWorkspaceRoute>>
  query(input: LspRouteInput): Promise<Result<LspQueryOutcome>>
  bindings(input?: string | Readonly<{ sessionId?: string; origin?: OriginRef }>): readonly LspBinding[]
  dispose(): void
}>

type PendingQuery = { readonly controller: AbortController }

function requestOf(origin: OriginRef, operation: string): FeatureAdmissionRequest {
  return { origin, operation, kind: 'read' }
}

function isResultLike(value: unknown): value is Result<unknown> {
  if (!isRecord(value)) return false
  if (value['ok'] === true) return true
  if (value['ok'] === false && isRecord(value['error'])) {
    const error = value['error']
    return typeof error['code'] === 'string' && typeof error['message'] === 'string'
  }
  return false
}

function routeKey(sessionKey: string, kind: 'primary' | 'additional', rootId: Id | undefined): string {
  return `${sessionKey}\u0000${kind}\u0000${rootId === undefined ? '' : String(rootId)}`
}

/** Create a gated LSP workspace router. */
export function createLspRouter(options: LspRouterOptions): LspRouter {
  const nowMono = options.nowMonoMs ?? defaultNowMono
  const bindingsMap = new Map<string, LspBinding>()
  const pending = new Set<PendingQuery>()
  let disposed = false

  const budgetFor = (input: Readonly<{ budget?: Budget; signal?: AbortSignal }> | undefined): Budget =>
    resolveBudget(input, {
      ...(options.budget === undefined ? {} : { budget: options.budget }),
      nowMonoMs: nowMono,
      ...(options.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.defaultTimeoutMs }),
    })

  async function canon(path: string): Promise<string | undefined> {
    try {
      if (options.canonicalizePath !== undefined) {
        const result = await options.canonicalizePath(path)
        if (typeof result === 'string') return result
        return result.ok ? result.value : undefined
      }
      if (options.fs !== undefined) {
        const result = await options.fs.canonicalize(path)
        return result.ok ? result.value : undefined
      }
      return normalizeAbsolutePath(path, options.platform ?? 'linux')
    } catch {
      return undefined
    }
  }

  async function configAvailable(): Promise<boolean> {
    if (options.hasConfig !== undefined) {
      try {
        return (await options.hasConfig()) !== false
      } catch {
        return false
      }
    }
    if (options.configAvailable !== undefined) return options.configAvailable
    const value = options.config !== undefined ? options.config : options.lspConfig
    if (value === undefined) {
      // No explicit configuration seam was supplied; routing itself remains
      // available and only an explicitly missing config refuses a route.
      return true
    }
    if (value === false || value === null) return false
    if (isRecord(value)) {
      if (value['missing'] === true || value['enabled'] === false) return false
      if ('servers' in value) {
        const servers = value['servers']
        if (servers === undefined || servers === null) return false
        if (Array.isArray(servers) && servers.length === 0) return false
        if (isRecord(servers) && Object.keys(servers).length === 0) return false
      }
    }
    return true
  }

  async function providerAvailable(): Promise<boolean> {
    if (options.hasProvider !== undefined) {
      try {
        return (await options.hasProvider()) !== false
      } catch {
        return false
      }
    }
    return options.query !== undefined
  }

  function registeredAvailable(scope: FeatureScope, rootId: Id): boolean {
    const row = scope.registered.find(entry => entry.id === rootId)
    return row === undefined || row.state === 'available'
  }

  function purgeBindings(scope: FeatureScope, sessionKey?: string): void {
    for (const [key, binding] of bindingsMap) {
      if (sessionKey !== undefined && binding.sessionKey !== sessionKey) continue
      if (binding.kind === 'primary') {
        if (!samePath(binding.workspaceRoot, scope.primaryRoot, scope.platform)) bindingsMap.delete(key)
        continue
      }
      const root = scope.roots.find(entry => entry.id === binding.rootId && samePath(entry.path, binding.rootPath, scope.platform))
      if (root === undefined || root.incarnation !== binding.rootIncarnation || !registeredAvailable(scope, root.id)) {
        bindingsMap.delete(key)
      }
    }
  }

  function bindingStillCurrent(binding: LspBinding, scope: FeatureScope): boolean {
    if (binding.kind === 'primary') return samePath(binding.workspaceRoot, scope.primaryRoot, scope.platform)
    const root = scope.roots.find(entry => entry.id === binding.rootId && samePath(entry.path, binding.rootPath, scope.platform))
    return root !== undefined && root.incarnation === binding.rootIncarnation && registeredAvailable(scope, root.id)
      && samePath(root.path, binding.workspaceRoot, scope.platform)
  }

  interface ComputeRouteInput {
    readonly input: LspRouteInput
    readonly scope: FeatureScope
    readonly sessionKey: string
    readonly origin: OriginRef
    readonly budget: Budget
  }

  async function computeRoute({ input, scope, sessionKey, origin, budget }: ComputeRouteInput): Promise<Result<LspWorkspaceRoute>> {
    const checked = checkBudgetNow(budget, nowMono)
    if (!checked.ok) return checked
    purgeBindings(scope, sessionKey)
    if (typeof input.filePath !== 'string' || input.filePath.length === 0) {
      return fail(LSP_ROUTE_ERROR_CODES.workspaceUnproven, 'the LSP request has no file path to route')
    }
    const platform = options.platform ?? scope.platform
    const cwd = typeof input.cwd === 'string' && input.cwd.length > 0
      ? input.cwd
      : typeof input.workspaceRoot === 'string' && input.workspaceRoot.length > 0
        ? input.workspaceRoot
        : scope.effectiveCwd
    const filePath = input.filePath
    const lexicalAbsolute = isAbsolutePath(filePath, platform)
      ? normalizeAbsolutePath(filePath, platform)
      : resolvePath(cwd, filePath, platform)
    const canonicalFile = await canon(lexicalAbsolute)
    if (canonicalFile === undefined) {
      return fail(LSP_ROUTE_ERROR_CODES.workspaceUnproven, `cannot prove the workspace for ${filePath}`)
    }
    interface Match {
      readonly kind: 'primary' | 'additional'
      readonly workspaceRoot: string
      readonly boundaryRoot: string
      readonly specificity: number
      readonly rootId?: Id
      readonly rootIncarnation?: Id
    }
    const matches: Match[] = []
    const unprovenRootDirs: string[] = []
    const canonicalPrimary = await canon(scope.primaryRoot)
    if (canonicalPrimary === undefined) {
      if (withinRoot(scope.primaryRoot, lexicalAbsolute, platform) || withinRoot(scope.primaryRoot, canonicalFile, platform)) {
        unprovenRootDirs.push(scope.primaryRoot)
      }
    } else if (samePath(canonicalPrimary, scope.primaryRoot, platform)) {
      if (withinRoot(canonicalPrimary, canonicalFile, platform)) {
        matches.push({
          kind: 'primary',
          workspaceRoot: scope.primaryRoot,
          boundaryRoot: canonicalPrimary,
          specificity: parsePath(canonicalPrimary, platform).components.length,
        })
      }
    } else if (withinRoot(scope.primaryRoot, lexicalAbsolute, platform) || withinRoot(canonicalPrimary, canonicalFile, platform)) {
      unprovenRootDirs.push(scope.primaryRoot)
    }
    for (const root of scope.roots) {
      if (!registeredAvailable(scope, root.id)) continue
      const canonicalRoot = await canon(root.path)
      if (canonicalRoot === undefined || !samePath(canonicalRoot, root.path, platform)) {
        if (withinRoot(root.path, lexicalAbsolute, platform) || (canonicalRoot !== undefined && withinRoot(canonicalRoot, canonicalFile, platform))) {
          unprovenRootDirs.push(root.path)
        }
        continue
      }
      if (!withinRoot(canonicalRoot, canonicalFile, platform)) continue
      matches.push({
        kind: 'additional',
        workspaceRoot: root.path,
        boundaryRoot: canonicalRoot,
        specificity: parsePath(canonicalRoot, platform).components.length,
        rootId: root.id,
        ...(root.incarnation === undefined ? {} : { rootIncarnation: root.incarnation }),
      })
    }
    if (unprovenRootDirs.length > 0 && matches.length === 0) {
      return fail(LSP_ROUTE_ERROR_CODES.workspaceUnproven, `cannot prove the workspace root for ${filePath}`)
    }
    if (matches.length === 0) {
      return fail(LSP_ROUTE_ERROR_CODES.workspaceUnproven, `the file ${filePath} is outside every authorized workspace root`)
    }
    const sorted = [...matches].sort((left, right) => right.specificity - left.specificity || right.boundaryRoot.length - left.boundaryRoot.length)
    const top = sorted[0]!
    const second = sorted[1]
    if (second !== undefined && second.specificity === top.specificity) {
      return fail(LSP_ROUTE_ERROR_CODES.workspaceUnproven, `the workspace for ${filePath} is ambiguous`)
    }
    const relative = relativePathOf(top.boundaryRoot, canonicalFile, platform)
    if (relative === undefined) {
      return fail(LSP_ROUTE_ERROR_CODES.workspaceUnproven, `the file ${filePath} is not relative to its workspace root`)
    }
    const relativeParts = relativeComponents(top.boundaryRoot, canonicalFile, platform) ?? []
    const sanitized: Record<string, unknown> = {}
    const stripped = new Set(['remote', 'remoteAccess', 'remoteAuthorization', 'remoteGrant', 'remoteProfile', 'ssh', 'environment', 'binding', 'authorization', 'grant', 'token', 'credential', 'credentials'])
    for (const [key, value] of Object.entries(input)) {
      const lower = key.toLowerCase()
      if (stripped.has(key) || lower.includes('remote') || lower.includes('ssh') || lower.includes('auth') || lower.includes('credential')) continue
      sanitized[key] = value
    }
    const routed: LspRoutedRequest = {
      ...sanitized,
      filePath: canonicalFile,
      originalFilePath: input.filePath,
      absolutePath: canonicalFile,
      workspaceRoot: top.workspaceRoot,
      primaryRoot: scope.primaryRoot,
      relativePath: relative,
      relativeComponents: relativeParts,
      cwd,
      ...(input.workspaceRoot === undefined ? {} : { originalWorkspaceRoot: input.workspaceRoot }),
      origin,
    }
    const route: LspWorkspaceRoute = {
      kind: top.kind,
      primaryRoot: scope.primaryRoot,
      workspaceRoot: top.workspaceRoot,
      absolutePath: canonicalFile,
      relativePath: relative,
      relativeComponents: relativeParts,
      cwd,
      scopeIncarnation: scope.incarnation,
      sessionOrigin: scope.primaryRoot,
      ...(top.rootId === undefined ? {} : { rootId: top.rootId }),
      ...(top.rootIncarnation === undefined ? {} : { rootIncarnation: top.rootIncarnation }),
      request: routed,
    }
    if (disposed || isSignalAborted(input.signal) || budget.signal.aborted) {
      return fail('cancelled', 'the LSP route was cancelled')
    }
    const binding: LspBinding = {
      sessionKey,
      kind: top.kind,
      ...(top.rootId === undefined ? {} : { rootId: top.rootId }),
      rootPath: top.kind === 'primary' ? scope.primaryRoot : top.workspaceRoot,
      ...(top.rootIncarnation === undefined ? {} : { rootIncarnation: top.rootIncarnation }),
      workspaceRoot: top.workspaceRoot,
      scopeIncarnation: scope.incarnation,
      absolutePath: canonicalFile,
      relativePath: relative,
    }
    bindingsMap.set(routeKey(sessionKey, top.kind, top.rootId), binding)
    return ok(route)
  }

  function selectOrigin(input: LspRouteInput): Readonly<{ origin: OriginRef; sessionKey: string; sessionId: string }> | undefined {
    const selection = selectSessionInput(input, { ...(options.origin === undefined ? {} : { origin: options.origin }), ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }) })
    const origin = input.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return undefined
    const sessionId = input.sessionId ?? selection?.sessionId ?? options.sessionId ?? origin.session
    return { origin, sessionId, sessionKey: `${origin.session}\u0000${origin.epoch}\u0000${origin.hostRun}` }
  }

  async function route(input: LspRouteInput): Promise<Result<LspWorkspaceRoute>> {
    if (disposed) return fail('cancelled', 'the LSP router is disposed')
    if (!await configAvailable()) {
      return fail(LSP_ROUTE_ERROR_CODES.configMissing, 'no LSP configuration is available for this workspace')
    }
    const selected = selectOrigin(input)
    if (selected === undefined) return fail('origin-required', 'LSP routing requires a Session origin')
    if (isSignalAborted(input.signal)) return fail('cancelled', 'the LSP route request was cancelled')
    const budget = budgetFor(input)
    return await options.gate.run(requestOf(selected.origin, 'lsp.route'), budget, async (context: FeatureGateContext) => {
      if (disposed) return fail('cancelled', 'the LSP router is disposed')
      const computed = await computeRoute({ input, scope: context.scope, sessionKey: selected.sessionKey, origin: selected.origin, budget })
      if (!computed.ok) return computed
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the LSP route request was cancelled')
      return computed
    })
  }

  async function query(input: LspRouteInput): Promise<Result<LspQueryOutcome>> {
    if (disposed) return fail('cancelled', 'the LSP router is disposed')
    if (!await configAvailable()) {
      return fail(LSP_ROUTE_ERROR_CODES.configMissing, 'no LSP configuration is available for this workspace')
    }
    if (!await providerAvailable() || options.query === undefined) {
      return fail(LSP_ROUTE_ERROR_CODES.providerAbsent, 'no LSP query provider is available')
    }
    const selected = selectOrigin(input)
    if (selected === undefined) return fail('origin-required', 'LSP query requires a Session origin')
    if (isSignalAborted(input.signal)) return fail('cancelled', 'the LSP query was cancelled')
    const budget = budgetFor(input)
    const lifecycle: PendingQuery = { controller: new AbortController() }
    pending.add(lifecycle)
    const merged = mergeSignals([budget.signal, input.signal, lifecycle.controller.signal])
    try {
      const admitted = await options.gate.run(requestOf(selected.origin, 'lsp.query'), budget, async (context: FeatureGateContext) => {
        if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        const computed = await computeRoute({ input, scope: context.scope, sessionKey: selected.sessionKey, origin: selected.origin, budget })
        if (!computed.ok) return computed
        if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
        if (options.query === undefined) {
          return fail(LSP_ROUTE_ERROR_CODES.providerAbsent, 'no LSP query provider is available')
        }
        let rawResult: unknown
        try {
          rawResult = await options.query(computed.value.request, merged.signal, computed.value)
        } catch (error) {
          if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
          return fail('lsp-query-failed', errorMessage(error))
        }
        if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
        if (isResultLike(rawResult)) {
          if (!rawResult.ok) return fail(rawResult.error.code, rawResult.error.message)
          return ok({ scope: context.scope, route: computed.value, request: computed.value.request, result: rawResult.value })
        }
        return ok({ scope: context.scope, route: computed.value, request: computed.value.request, result: rawResult })
      })
      if (!admitted.ok) return admitted
      const delivered = await options.gate.run(requestOf(selected.origin, 'lsp.query.deliver'), budget, async (context: FeatureGateContext) => {
        if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        if (!sameScopeIdentity(admitted.value.scope, context.scope)) {
          purgeBindings(context.scope, selected.sessionKey)
          return fail(LSP_ROUTE_ERROR_CODES.stale, 'the LSP result was dropped because the workspace scope changed')
        }
        purgeBindings(context.scope, selected.sessionKey)
        const routeValue = admitted.value.route
        const binding = bindingsMap.get(routeKey(selected.sessionKey, routeValue.kind, routeValue.rootId))
        if (binding === undefined || !bindingStillCurrent(binding, context.scope)
          || binding.scopeIncarnation !== context.scope.incarnation
          || !samePath(binding.absolutePath, routeValue.absolutePath, context.scope.platform)) {
          bindingsMap.delete(routeKey(selected.sessionKey, routeValue.kind, routeValue.rootId))
          return fail(LSP_ROUTE_ERROR_CODES.stale, 'the LSP result was dropped because the workspace binding is no longer current')
        }
        return ok({
          route: routeValue,
          request: admitted.value.request,
          result: admitted.value.result,
          scopeIncarnation: context.scope.incarnation,
        })
      })
      if (!delivered.ok) return delivered
      return ok(delivered.value)
    } finally {
      pending.delete(lifecycle)
      merged.dispose()
    }
  }

  function bindings(input?: string | Readonly<{ sessionId?: string; origin?: OriginRef }>): readonly LspBinding[] {
    const sessionId = typeof input === 'string' ? input : input?.sessionId ?? input?.origin?.session
    const result = [...bindingsMap.values()]
    if (sessionId === undefined) return result
    return result.filter(binding => binding.sessionKey.startsWith(`${sessionId}\u0000`))
  }

  function dispose(): void {
    disposed = true
    bindingsMap.clear()
    for (const entry of pending) entry.controller.abort()
    pending.clear()
  }

  return { route, query, bindings, dispose }
}
