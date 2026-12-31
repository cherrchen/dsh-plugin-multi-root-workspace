/** Add root routing at the public LSP query seam; upstream owns servers and disposal. */
import type { Context } from '@deepseek-ai/cordis'
import type { LspQueryResult, LspService } from '@deepseek-ai/dsh-lsp'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { performance } from 'node:perf_hooks'
import { AsyncLocalStorage } from 'node:async_hooks'
import { effectiveAccess } from '@dsh-plugin-multi-root-workspace/domain'
import { aroundTool } from './compat/tool-context.ts'
import type {} from './compat.ts'
import type {} from './providers.ts'
import type {} from './registry.ts'
import type {} from './scope.ts'
import { installedAuthority } from './production/installed-authority.ts'
import { wrapMethod } from './method-wrapper.ts'
import {
  createRootFeatureGate,
  resolveRootLiveSession,
  rootOriginOf,
  rootSessionEpoch,
} from './production/root-gate.ts'
import { productionIdentity, productionPlatform } from './production/identity.ts'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  fail,
  ok,
  type Budget,
  type Denial,
  type OriginRef,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  LSP_ROUTE_ERROR_CODES,
  createLspRouter,
  type LspRouter,
  type LspRoutedRequest,
  type LspWorkspaceRoute,
} from '@dsh-plugin-multi-root-workspace/features/context'

// `multiRootProviders` is the provider-conflict gate: a foreign `ctx.fs` must
// not carry an additional-root read this row issued.
export const inject = ['multiRootCompat', 'multiRootProviders', 'multiRootScope']

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failureError(error: Denial): Error & { code: string } {
  const failure = new Error(error.message) as Error & { code: string }
  failure.code = error.code
  return failure
}

function packageOrigin(scope: Context, session: Session | undefined): OriginRef | undefined {
  if (session === undefined) return undefined
  const registry = scope.get('multiRootRegistry')
  if (registry === undefined || typeof registry.withOperation !== 'function' || !registry.available) {
    return undefined
  }
  const id = typeof session.id === 'string' && session.id.length > 0 ? session.id : undefined
  if (id === undefined) return undefined
  const origin = rootOriginOf(scope, id)
  if (!origin.ok) return undefined
  if (!resolveRootLiveSession(scope, origin.value).ok) return undefined
  return origin.value
}

/**
 * The Router gate contract, extracted from the accepted package entry so this
 * compatibility adapter cannot drift from the package's structural vocabulary.
 */
type LspGate = Parameters<typeof createLspRouter>[0]['gate']
type LspGateContext = Parameters<Parameters<LspGate['run']>[2]>[0]
type LspFeatureScope = LspGateContext['scope']
type LspFeatureScopeRoot = LspFeatureScope['roots'][number]
type LspFeatureRegisteredRoot = LspFeatureScope['registered'][number]

interface ScopeSnapshotLike {
  readonly primaryRoot: string
  readonly additionalRoots: readonly string[]
  readonly roots: readonly { readonly id: string; readonly path: string; readonly access: LspFeatureScopeRoot['access']; readonly alias?: string }[]
  readonly writableRoots: readonly string[]
  readonly deniedRoots: readonly string[]
  readonly authority: 'available' | 'unavailable'
  readonly protectedHome?: string
}

interface RootStatusLike {
  readonly id: string
  readonly path: string
  readonly state: LspFeatureRegisteredRoot['state']
  readonly access: LspFeatureScopeRoot['access']
  readonly detail?: string
  readonly invalidReason?: string
}

interface GateSnapshot {
  readonly snapshot: ScopeSnapshotLike
  readonly statuses: readonly RootStatusLike[]
  readonly revision: string
}

function featureScopeRoots(snapshot: ScopeSnapshotLike): LspFeatureScopeRoot[] {
  return snapshot.roots.map(root => ({
    id: root.id as unknown as LspFeatureScopeRoot['id'],
    path: root.path,
    access: root.access,
    effective: effectiveAccess(root.access, 'native', 'workspace-write'),
    ...(root.alias === undefined ? {} : { alias: root.alias }),
  }))
}

function featureRegisteredRoots(statuses: readonly RootStatusLike[], snapshot: ScopeSnapshotLike): LspFeatureRegisteredRoot[] {
  if (statuses.length === 0) {
    return snapshot.roots.map(root => ({
      id: root.id as unknown as LspFeatureRegisteredRoot['id'],
      path: root.path,
      state: 'available' as const,
      access: root.access,
    }))
  }
  return statuses.map(status => ({
    id: status.id as unknown as LspFeatureRegisteredRoot['id'],
    path: status.path,
    state: status.state,
    access: status.access,
    ...(status.detail === undefined && status.invalidReason === undefined
      ? {}
      : { reason: status.detail ?? status.invalidReason! }),
  }))
}

function scopeIncarnation(input: {
  readonly origin: OriginRef
  readonly primaryRoot: string
  readonly snapshot: ScopeSnapshotLike
  readonly roots: readonly LspFeatureScopeRoot[]
  readonly registered: readonly LspFeatureRegisteredRoot[]
  readonly revision: string
}): LspFeatureScope['incarnation'] {
  return sha256Hex(canonicalJson({
    domain: 'multi-root-lsp-root-scope.v1',
    origin: { session: input.origin.session, epoch: input.origin.epoch, hostRun: input.origin.hostRun },
    primaryRoot: input.primaryRoot,
    authority: input.snapshot.authority,
    revision: input.revision,
    roots: input.roots.map(root => [root.id, root.path, root.access, root.effective]),
    registered: input.registered.map(root => [root.id, root.path, root.state, root.access ?? null]),
  })) as unknown as LspFeatureScope['incarnation']
}

function featureScopeOf(input: {
  readonly scope: Context
  readonly origin: OriginRef
  readonly primary: string
  readonly snapshot: ScopeSnapshotLike
  readonly statuses: readonly RootStatusLike[]
  readonly revision: string
}): LspFeatureScope {
  const roots = featureScopeRoots(input.snapshot)
  const registered = featureRegisteredRoots(input.statuses, input.snapshot)
  const primaryRoot = input.snapshot.primaryRoot
  return {
    origin: input.origin,
    session: input.origin.session,
    sessionEpoch: input.origin.epoch,
    hostRun: input.origin.hostRun,
    key: { store: productionIdentity(input.scope).store, primarySpelling: input.primary },
    primaryRoot,
    effectiveCwd: primaryRoot,
    platform: productionPlatform(),
    mode: 'native',
    sessionMode: 'workspace-write',
    authority: input.snapshot.authority,
    revision: input.revision as unknown as LspFeatureScope['revision'],
    incarnation: scopeIncarnation({
      origin: input.origin,
      primaryRoot,
      snapshot: input.snapshot,
      roots,
      registered,
      revision: input.revision,
    }),
    roots,
    registered,
    writableRoots: [...input.snapshot.writableRoots],
    deniedRoots: [...input.snapshot.deniedRoots],
    ...(input.snapshot.protectedHome === undefined ? {} : { protectedHome: input.snapshot.protectedHome }),
  }
}

function authorityUnavailable(message: string): Result<never> {
  return fail('authority-unavailable', message)
}

/**
 * Root-scope-backed gate for compositions without a live Session/Registry
 * admission path (direct test compositions, compact Hosts). It still reads the
 * one root Scope/Registry authority: when a shared Registry is mounted the
 * operation runs inside `withOperation`, and an unavailable authority is a
 * denial rather than an ambient primary/additional widening.
 */
function createRootScopeLspGate(scope: Context, primary: string): LspGate {
  const policy: SandboxExecutionPolicy = { workspaceRoot: primary, mode: 'read-only' }
  const readSnapshot = async (): Promise<Result<GateSnapshot>> => {
    const scopeService = scope.get('multiRootScope')
    if (scopeService === undefined || typeof scopeService.snapshot !== 'function') {
      return authorityUnavailable('the multi-root scope service is unavailable')
    }
    const registry = scope.get('multiRootRegistry')
    if (registry !== undefined && registry.shared === true && typeof registry.withOperation === 'function') {
      try {
        return await registry.withOperation(policy, 'lsp', async (operation): Promise<Result<GateSnapshot>> => {
          if (operation.scope.authority !== 'available') {
            return authorityUnavailable('the multi-root registry authority is unavailable for feature admission')
          }
          const statuses = typeof registry.list === 'function'
            ? registry.list(primary) as readonly RootStatusLike[]
            : []
          return ok({
            snapshot: operation.scope as unknown as ScopeSnapshotLike,
            statuses,
            revision: String(operation.identity.revision),
          })
        })
      } catch (error) {
        return authorityUnavailable(`the multi-root registry authority is unavailable: ${errorMessage(error)}`)
      }
    }
    if (registry !== undefined && registry.available === false) {
      return authorityUnavailable('the multi-root registry authority is unavailable for feature admission')
    }
    try {
      const snapshot = scopeService.snapshot(policy) as unknown as ScopeSnapshotLike
      if (snapshot.authority !== 'available') {
        return authorityUnavailable('the multi-root scope authority is unavailable for feature admission')
      }
      const statuses = registry !== undefined && typeof registry.list === 'function'
        ? registry.list(primary) as readonly RootStatusLike[]
        : []
      return ok({ snapshot, statuses, revision: '0' })
    } catch (error) {
      return authorityUnavailable(`the multi-root scope could not be resolved: ${errorMessage(error)}`)
    }
  }
  const build = (origin: OriginRef, data: GateSnapshot): LspFeatureScope => featureScopeOf({
    scope,
    origin,
    primary,
    snapshot: data.snapshot,
    statuses: data.statuses,
    revision: data.revision,
  })
  return {
    async run<T>(
      request: Parameters<LspGate['run']>[0],
      budget: Budget,
      body: (context: LspGateContext) => Promise<Result<T>>,
    ): Promise<Result<T>> {
      if (budget.signal.aborted) return fail('cancelled', 'the feature operation was cancelled')
      if (!(performance.now() < budget.deadlineMonoMs)) return fail('timeout', 'the feature operation deadline elapsed')
      const snapshot = await readSnapshot()
      if (!snapshot.ok) return snapshot
      if (budget.signal.aborted) return fail('cancelled', 'the feature operation was cancelled')
      return await body({
        origin: request.origin,
        admission: {} as LspGateContext['admission'],
        scope: build(request.origin, snapshot.value),
      })
    },
    async probe(origin: OriginRef): Promise<Result<LspFeatureScope>> {
      const snapshot = await readSnapshot()
      if (!snapshot.ok) return snapshot
      return ok(build(origin, snapshot.value))
    },
  }
}

function fallbackOrigin(scope: Context, session: Session | undefined, primary: string): OriginRef {
  const id = typeof session?.id === 'string' && session.id.length > 0 ? session.id : `lsp:${primary}`
  return {
    session: id as unknown as OriginRef['session'],
    epoch: (session === undefined ? undefined : rootSessionEpoch(session)) || id as unknown as OriginRef['epoch'],
    hostRun: productionIdentity(scope).hostRun,
  }
}

function resolveLspOrigin(scope: Context, session: Session | undefined, primary: string): { readonly origin: OriginRef; readonly strict: boolean } {
  if (session !== undefined && typeof session.id === 'string' && session.id.length > 0) {
    const store = scope.get('sessions' as never) as { get?(id: string): Session | undefined } | undefined
    if (store?.get && store.get(session.id) !== session) {
      throw Object.assign(new Error('the LSP caller belongs to a stale session'), { code: 'session-stale' })
    }
  }
  const strict = packageOrigin(scope, session)
  if (strict !== undefined) return { origin: strict, strict: true }
  const id = typeof session?.id === 'string' && session.id.length > 0 ? session.id : undefined
  if (id !== undefined) {
    const live = rootOriginOf(scope, id)
    if (live.ok) return { origin: live.value, strict: false }
  }
  return { origin: fallbackOrigin(scope, session, primary), strict: false }
}

export function apply(ctx: Context): void {
  // The new native LSP tool supplies effective cwd, with no session field on
  // query. Carry identity across dispatch, never infer it by searching cwd maps.
  const callers = new AsyncLocalStorage<Session>()
  aroundTool(ctx, (exec, next) => exec.agent === undefined
    ? next() : callers.run(exec.agent.session, next))
  ctx.inject(['lsp', 'fs'], scope => {
    const service = scope.get('lsp') as LspService
    scope.effect(() => {
      const active = new Set<LspRouter>()
      const restore = wrapMethod(service, 'query', original => async function(this: LspService, request, signal) {
        const session = callers.getStore()
        const primary = session === undefined ? request.workspaceRoot
          : session.header.cwd ?? scope.get('sandboxPolicy')?.resolve({ session }).workspaceRoot
        if (primary === undefined) throw new Error('multi-root workspace: LSP caller has no session origin or deployment policy')
        if (signal?.aborted) signal.throwIfAborted()
        // Even a pooled stdio provider can start or restart its child on
        // query. An installed route must not fall back to the compact gate.
        if (installedAuthority(scope)?.launch.supervisedEntry) {
          throw failureError({ code: 'admission-required', message: 'LSP provider execution requires separate admission' })
        }
        const { operation, filePath, workspaceRoot: cwd } = request
        const position = { line: request.position.line, character: request.position.character }
        const resolvedOrigin = resolveLspOrigin(scope, session, primary)
        const origin = resolvedOrigin.origin
        const queryState: { failed: boolean; error: unknown } = { failed: false, error: undefined }
        const router = createLspRouter({
          gate: resolvedOrigin.strict ? createRootFeatureGate(scope) : createRootScopeLspGate(scope, primary),
          canonicalizePath: async path => {
            if (signal?.aborted) return fail('cancelled', 'the LSP query was cancelled')
            try {
              const target = await scope.fs.resolve(path, signal === undefined ? {} : { signal })
              return ok(scope.fs.processPath(target))
            } catch (error) {
              return fail(LSP_ROUTE_ERROR_CODES.workspaceUnproven, errorMessage(error))
            }
          },
          query: async (routed: LspRoutedRequest, querySignal: AbortSignal, route: LspWorkspaceRoute) => {
            const workspaceRoot = route.kind === 'primary' ? primary : route.workspaceRoot
            if (installedAuthority(scope)?.launch.supervisedEntry) {
              return fail('admission-required', 'the LSP Host changed during routing')
            }
            // Only the public DSH query fields cross into the provider.
            const upstream = {
              operation, position,
              workspaceRoot,
              filePath: session === undefined && route.kind === 'primary' ? filePath : route.absolutePath,
            }
            try {
              return await original.call(this, upstream, querySignal)
            } catch (error) {
              queryState.failed = true
              queryState.error = error
              throw error
            }
          },
          defaultTimeoutMs: Number.POSITIVE_INFINITY,
        })
        active.add(router)
        try {
          const outcome = await router.query({
            filePath, workspaceRoot: cwd, cwd,
            origin,
            sessionId: origin.session,
            ...(signal === undefined ? {} : { signal }),
          })
          if (!outcome.ok) {
            if (signal?.aborted) signal.throwIfAborted()
            if (queryState.failed && (outcome.error.code === 'lsp-query-failed' || outcome.error.code === LSP_ROUTE_ERROR_CODES.cancelled)) {
              throw queryState.error
            }
            throw failureError(outcome.error)
          }
          const result = outcome.value.result as LspQueryResult
          return result
        } finally {
          active.delete(router)
          router.dispose()
        }
      })
      return () => {
        restore()
        for (const router of active) router.dispose()
        active.clear()
      }
    }, 'multi-root:lsp routing')
  })
}
