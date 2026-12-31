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
  sessionKeyOf,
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

type Diagnostic = { readonly binding: LspBinding; readonly order: number }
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
  const successful = new Map<string, Diagnostic>()
  const tentative = new Set<Diagnostic>()
  const unpublished = new Set<Diagnostic>()
  let sequence = 0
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

  // Capture identities before awaiting a projection. A delayed callback
  // cannot revoke a replacement published while that read was pending.
  function observed(session: string): Diagnostic[] {
    return [...successful.values(), ...tentative, ...unpublished].filter(row => row.binding.sessionKey.startsWith(session + '\u0000'))
  }

  function purgeBindings(scope: FeatureScope, sessionKey: string, known: readonly Diagnostic[]): void {
    for (const row of known) {
      const { binding } = row
      if (binding.sessionKey !== sessionKey || scope.authority !== 'available' ||
        binding.scopeIncarnation !== scope.incarnation || !bindingStillCurrent(binding, scope)) forget(row)
    }
  }

  function bindingStillCurrent(binding: LspBinding, scope: FeatureScope): boolean {
    if (binding.kind === 'primary') return samePath(binding.workspaceRoot, scope.primaryRoot, scope.platform)
    const root = scope.roots.find(entry => entry.id === binding.rootId && samePath(entry.path, binding.rootPath, scope.platform))
    return root !== undefined && root.incarnation === binding.rootIncarnation && registeredAvailable(scope, root.id)
      && samePath(root.path, binding.workspaceRoot, scope.platform)
  }

  function deliveryCurrent(initial: FeatureScope, current: FeatureScope, binding: LspBinding): boolean {
    return current.authority === 'available' && binding.scopeIncarnation === current.incarnation &&
      initial.revision === current.revision && initial.effectiveCwd === current.effectiveCwd &&
      initial.mode === current.mode && initial.sessionMode === current.sessionMode &&
      sameScopeIdentity(initial, current) && bindingStillCurrent(binding, current)
  }

  interface ComputeRouteInput {
    readonly input: LspRouteInput
    readonly scope: FeatureScope
    readonly sessionKey: string
    readonly origin: OriginRef
    readonly budget: Budget
  }

  async function computeRoute({ input, scope, sessionKey, origin, budget }: ComputeRouteInput): Promise<Result<{ route: LspWorkspaceRoute; binding: LspBinding; lexicalAbsolute: string }>> {
    const checked = available(input, budget)
    if (!checked.ok) return checked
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
    const canonicalFileBudget = available(input, budget)
    if (!canonicalFileBudget.ok) return canonicalFileBudget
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
    const canonicalPrimaryBudget = available(input, budget)
    if (!canonicalPrimaryBudget.ok) return canonicalPrimaryBudget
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
      const canonicalRootBudget = available(input, budget)
      if (!canonicalRootBudget.ok) return canonicalRootBudget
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
    return ok({ route, binding, lexicalAbsolute })
  }

  function keyOf(binding: LspBinding) {
    return routeKey(binding.sessionKey, binding.kind, binding.rootId)
  }

  function remember(binding: LspBinding, order: number): void {
    const key = keyOf(binding)
    const previous = successful.get(key)
    if (!previous || previous.order < order) successful.set(key, { binding, order })
  }

  function forget(row: Diagnostic): void {
    unpublished.delete(row)
    tentative.delete(row)
    const key = keyOf(row.binding)
    if (successful.get(key) === row) successful.delete(key)
  }

  // A refusal before the callback (or after a successful callback) can
  // withdraw an entire observation. Never remove a concurrent replacement.
  async function admitRoute<T>(request: FeatureAdmissionRequest, budget: Budget,
    body: (context: FeatureGateContext) => Promise<Result<T>>): Promise<Result<T>> {
    const key = sessionKeyOf(request.origin)
    const known = observed(request.origin.session)
    let refusedByBody = false
    const result = await options.gate.run(request, budget, async context => {
      purgeBindings(context.scope, key, known)
      const candidate = await body(context)
      refusedByBody = !candidate.ok
      return candidate
    })
    if (!result.ok && !refusedByBody && result.error.code !== 'timeout' && result.error.code !== 'cancelled') {
      for (const row of known) if (row.binding.sessionKey === key && successful.get(keyOf(row.binding)) === row) forget(row)
    }
    return result
  }

  function selectOrigin(input: LspRouteInput): Readonly<{ origin: OriginRef; sessionKey: string; sessionId: string }> | undefined {
    const selection = selectSessionInput(input, { ...(options.origin === undefined ? {} : { origin: options.origin }), ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }) })
    const origin = input.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return undefined
    const sessionId = input.sessionId ?? selection?.sessionId ?? options.sessionId ?? origin.session
    return { origin, sessionId, sessionKey: sessionKeyOf(origin) }
  }

  function available(input: LspRouteInput, budget: Budget) {
    if (disposed || isSignalAborted(input.signal)) return fail<never>('cancelled', 'the LSP request was cancelled')
    return checkBudgetNow(budget, nowMono)
  }

  async function route(input: LspRouteInput): Promise<Result<LspWorkspaceRoute>> {
    if (disposed) return fail('cancelled', 'the LSP router is disposed')
    const order = ++sequence
    const budget = budgetFor(input)
    if (!await configAvailable()) {
      return fail(LSP_ROUTE_ERROR_CODES.configMissing, 'no LSP configuration is available for this workspace')
    }
    const selected = selectOrigin(input)
    if (selected === undefined) return fail('origin-required', 'LSP routing requires a Session origin')
    const configured = available(input, budget)
    if (!configured.ok) return configured
    const admitted = await admitRoute(requestOf(selected.origin, 'lsp.route'), budget, async ({ scope }) => {
      const computed = await computeRoute({ input, scope, sessionKey: selected.sessionKey, origin: selected.origin, budget })
      if (!computed.ok) return computed
      return ok({ ...computed.value, scope })
    })
    if (!admitted.ok) return admitted
    const ready = available(input, budget)
    if (!ready.ok) return ready
    const { scope, binding, route } = admitted.value
    // Managed routing has no generic probe. Re-enter the same read after
    // path resolution and accept only the original candidate.
    const row = { binding, order }
    unpublished.add(row)
    try {
      const known = observed(selected.origin.session)
      const checked = await options.gate.run(requestOf(selected.origin, 'lsp.route'), budget, async current => {
        purgeBindings(current.scope, selected.sessionKey, known)
        return ok(deliveryCurrent(scope, current.scope, binding))
      })
      const remaining = available(input, budget)
      if (!remaining.ok) return remaining
      if (!checked.ok) return checked
      if (!checked.value || !unpublished.has(row)) return fail(LSP_ROUTE_ERROR_CODES.stale, 'the LSP route changed')
      remember(binding, order)
      return ok(route)
    } finally { unpublished.delete(row) }
  }

  async function query(input: LspRouteInput): Promise<Result<LspQueryOutcome>> {
    if (disposed) return fail('cancelled', 'the LSP router is disposed')
    const order = ++sequence
    const budget = budgetFor(input)
    if (!await configAvailable()) {
      return fail(LSP_ROUTE_ERROR_CODES.configMissing, 'no LSP configuration is available for this workspace')
    }
    const enabled = available(input, budget)
    if (!enabled.ok) return enabled
    if (!await providerAvailable() || options.query === undefined) {
      return fail(LSP_ROUTE_ERROR_CODES.providerAbsent, 'no LSP query provider is available')
    }
    const selected = selectOrigin(input)
    if (selected === undefined) return fail('origin-required', 'LSP query requires a Session origin')
    const configured = available(input, budget)
    if (!configured.ok) return configured
    const lifecycle: PendingQuery = { controller: new AbortController() }
    let diagnostic: Diagnostic | undefined
    pending.add(lifecycle)
    const merged = mergeSignals([budget.signal, input.signal, lifecycle.controller.signal])
    try {
      const initialRows = observed(selected.origin.session)
      const admitted = await options.gate.run(requestOf(selected.origin, 'lsp.query'), budget, async (context: FeatureGateContext) => {
        purgeBindings(context.scope, selected.sessionKey, initialRows)
        const computed = await computeRoute({ input, scope: context.scope, sessionKey: selected.sessionKey, origin: selected.origin, budget })
        if (!computed.ok) return computed
        const ready = available(input, budget)
        if (!ready.ok) return ready
        // Keep dispatch in the original query frame. The observation may
        // veto it, never authorize a new target or publish a pending route.
        const candidateRow = { binding: computed.value.binding, order }
        diagnostic = candidateRow
        unpublished.add(candidateRow)
        const known = observed(selected.origin.session)
        const current = await options.gate.probe(selected.origin)
        if (current.ok) purgeBindings(current.value, selected.sessionKey, known)
        const remaining = available(input, budget)
        if (!remaining.ok) return remaining
        if (!current.ok) return current
        if (!unpublished.delete(candidateRow) || !deliveryCurrent(context.scope, current.value, candidateRow.binding)) {
          return fail(LSP_ROUTE_ERROR_CODES.stale, 'the LSP workspace changed before dispatch')
        }
        if (options.query === undefined) {
          return fail(LSP_ROUTE_ERROR_CODES.providerAbsent, 'no LSP query provider is available')
        }
        // The visible mapping is a diagnostic, not the per-query receipt.
        // Another file in the same workspace can be in flight concurrently.
        const { binding, route, lexicalAbsolute } = computed.value
        tentative.add(candidateRow)
        let rawResult: unknown
        try {
          rawResult = await options.query(route.request, merged.signal, route)
        } catch (error) {
          if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
          return fail('lsp-query-failed', errorMessage(error))
        }
        if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
        if (isResultLike(rawResult)) {
          if (!rawResult.ok) return fail(rawResult.error.code, rawResult.error.message)
          return ok({ scope: context.scope, route, binding, lexicalAbsolute, request: route.request, result: rawResult.value })
        }
        return ok({ scope: context.scope, route, binding, lexicalAbsolute, request: route.request, result: rawResult })
      })
      if (!admitted.ok) return admitted
      const deliveryRows = observed(selected.origin.session)
      const delivered = await options.gate.run(requestOf(selected.origin, 'lsp.query.deliver'), budget, async (context: FeatureGateContext) => {
        purgeBindings(context.scope, selected.sessionKey, deliveryRows)
        if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        if (!deliveryCurrent(admitted.value.scope, context.scope, admitted.value.binding)) {
          return fail(LSP_ROUTE_ERROR_CODES.stale, 'the LSP result was dropped because the workspace scope changed')
        }
        const routeValue = admitted.value.route
        const { binding, lexicalAbsolute } = admitted.value
        // A symlink may change workspaces without a membership revision.
        // Re-resolve the original spelling, not just the provider's target.
        const file = await canon(lexicalAbsolute)
        const resolved = available(input, budget)
        if (!resolved.ok) return resolved
        const root = await canon(binding.rootPath)
        if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
        const remaining = checkBudgetNow(budget, nowMono)
        if (!remaining.ok) return remaining
        if (!root || !samePath(binding.rootPath, root, context.scope.platform) ||
          !file || !samePath(binding.absolutePath, file, context.scope.platform)) {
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
      if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
      // Delivery admission precedes asynchronous path resolution. A final
      // observation can veto that admission, never grant or refresh it.
      const beforeProbe = checkBudgetNow(budget, nowMono)
      if (!beforeProbe.ok) return beforeProbe
      const finalRows = observed(selected.origin.session)
      const current = await options.gate.probe(selected.origin)
      if (current.ok) purgeBindings(current.value, selected.sessionKey, finalRows)
      if (disposed || merged.signal.aborted) return fail('cancelled', 'the LSP query was cancelled')
      const remaining = checkBudgetNow(budget, nowMono)
      if (!remaining.ok) return remaining
      if (!current.ok) return current
      if (!diagnostic || !tentative.has(diagnostic) || !deliveryCurrent(admitted.value.scope, current.value, admitted.value.binding)) {
        return fail(LSP_ROUTE_ERROR_CODES.stale, 'the LSP workspace changed during delivery')
      }
      remember(admitted.value.binding, order)
      return ok(delivered.value)
    } finally {
      if (diagnostic) forget(diagnostic)
      pending.delete(lifecycle)
      merged.dispose()
    }
  }

  function bindings(input?: string | Readonly<{ sessionId?: string; origin?: OriginRef }>): readonly LspBinding[] {
    const sessionId = typeof input === 'string' ? input : input?.sessionId ?? input?.origin?.session
    // A pending query is visible only when there is no successful mapping.
    const visible = new Map(successful)
    for (const row of tentative) {
      const key = keyOf(row.binding)
      if (!visible.has(key)) visible.set(key, row)
    }
    const result = [...visible.values()].map(row => row.binding)
    if (typeof input === 'object' && input.origin) {
      if (sessionId !== input.origin.session) return []
      const key = sessionKeyOf(input.origin)
      return result.filter(binding => binding.sessionKey === key)
    }
    if (sessionId === undefined) return result
    return result.filter(binding => binding.sessionKey.startsWith(`${sessionId}\u0000`))
  }

  function dispose(): void {
    disposed = true
    successful.clear()
    unpublished.clear()
    tentative.clear()
    for (const entry of pending) entry.controller.abort()
    pending.clear()
  }

  return { route, query, bindings, dispose }
}
