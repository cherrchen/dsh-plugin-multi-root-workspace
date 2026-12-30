import { fail, ok, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { REMOTE_FILES_LIMITS, REMOTE_FILES_SEARCH_TRANSPORT,
  type RemoteFilesAuthorizationRequest } from '@dsh-plugin-multi-root-workspace/features/files'
import type { RemoteFilesAuthorizationPortShape } from '@dsh-plugin-multi-root-workspace/features/remote'

export type PanelObservation = Readonly<{
  primary: string
  session: AbortSignal
  owner: AbortSignal
  current(): boolean
}>

type Target = Readonly<{
  primary: string
  environmentId: string
  rootId: string
  platform: string
  search: boolean
}>

// Retain only the candidate identity. No manifest field constitutes an admission.
export function panelTarget(manifest: unknown): Target | undefined {
  if (!manifest || typeof manifest !== 'object') return
  const { environments, bindings } = manifest as Record<string, unknown>
  if (!Array.isArray(environments) || environments.length !== 1 ||
    !Array.isArray(bindings) || bindings.length !== 1) return
  const binding = bindings[0]
  const environment = environments[0]
  if (!binding || !environment || environment.environmentId !== binding.environmentId ||
    !['linux', 'darwin'].includes(environment.platform) || binding.directoryListing !== 'stable-path' ||
    !Array.isArray(binding.actions) || !binding.actions.includes('read') ||
    ![binding.environmentId, binding.rootId, binding.primary].every(v => typeof v === 'string' && v.length)) return
  return Object.freeze({
    primary: binding.primary, environmentId: binding.environmentId, rootId: binding.rootId,
    platform: environment.platform, search: binding.fileSearch === 'stable-path',
  })
}

const changed = () => fail<never>('binding-changed', 'the remote binding is no longer current')
const timeout = () => fail<never>('timeout', 'the metadata admission expired')

// Stop waiting even when an installation reader ignores its signal. Late work
// sees an expired activeRead and cannot continue into a second admission.
async function bounded<T>(signal: AbortSignal, ms: number, run: (() => Promise<Result<T>>) | undefined, elapsed: () => Result<T>) {
  if (signal.aborted) return changed()
  if (ms <= 0) return elapsed()
  const wait = Promise.withResolvers<Result<T>>()
  const abort = () => wait.resolve(changed())
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => wait.resolve(elapsed()), Math.ceil(ms))
  try {
    return await (run ? Promise.race([wait.promise, run()]) : wait.promise)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

export function remoteMetadata(
  target: Target, authorizer: RemoteFilesAuthorizationPortShape,
  observe: (origin: OriginRef) => PanelObservation | undefined,
  deployment: AbortSignal, active: import('node:async_hooks').AsyncLocalStorage<() => boolean>,
  ready: () => boolean,
) {
  const observations = new WeakMap<Budget, () => boolean>()
  let waits = 0
  const { environmentId, rootId, platform, primary } = target
  async function request(origin: OriginRef, session: string, budget: Budget, expected?: string,
    track?: (work: Promise<unknown>) => void): Promise<Result<unknown>> {
    try {
      const { signal, deadlineMonoMs } = budget
      if (session !== origin.session || !ready() || signal.aborted || !Number.isFinite(deadlineMonoMs)) return changed()
      const source = observe(origin)
      if (!source || source.primary !== primary) return changed()
      const interrupted = AbortSignal.any([signal, source.session, source.owner, deployment])
      const current = () => !interrupted.aborted && budget.signal === signal && budget.deadlineMonoMs === deadlineMonoMs &&
        performance.now() < deadlineMonoMs && session === origin.session && ready() && source.current() && !interrupted.aborted
      const admission = async (purpose: 'list' | 'search') => {
        const controller = new AbortController()
        const end = Math.min(deadlineMonoMs, performance.now() + REMOTE_FILES_LIMITS.waitAdmissionMs)
        const limit = { signal: AbortSignal.any([controller.signal, interrupted]), deadlineMonoMs: end }
        const live = () => !controller.signal.aborted && performance.now() < end && current()
        try {
          if (!live()) return changed()
          const result = await bounded(interrupted, end - performance.now(), () => {
            const work = active.run(live, () => authorizer.authorize({ origin, environmentId, rootId, purpose, budget: limit }))
            track?.(work)
            return work
          }, timeout)
          if (!result.ok) return result
          const grant = result.value
          if (!live() || grant.environmentId !== environmentId || grant.rootId !== rootId ||
            grant.purpose !== purpose || grant.capabilities.read !== true || grant.capabilities.list !== true ||
            (expected !== undefined && expected !== grant.grantDigest)) return changed()
          return result
        } finally {
          controller.abort()
        }
      }
      const until = performance.now() + REMOTE_FILES_LIMITS.waitLeaseMs
      const first = await admission('list')
      if (!first.ok || !current()) return first.ok ? changed() : first
      if (expected !== undefined) {
        if (deadlineMonoMs <= until) return timeout()
        // The original epoch signals were captured before the first admission.
        while (performance.now() < until) {
          const quiet = await bounded(interrupted, until - performance.now(),
            undefined, () => ok(true as const))
          if (!quiet.ok || !current()) return changed()
        }
        const last = await admission('list')
        if (!last.ok || !current()) return changed()
        observations.set(budget, current)
        return ok({ unchanged: true })
      }
      const { path, grantDigest } = first.value
      let search = false
      if (target.search && first.value.capabilities['sftp-search-v1'] === true) {
        const result = await admission('search')
        const verified = !result.ok && result.error.code === 'capability-missing' ? await admission('list') : result
        if (!verified.ok || verified.value.grantDigest !== grantDigest || verified.value.path !== path) return changed()
        search = result.ok && result.value.capabilities['sftp-search-v1'] === true
      }
      if (!current()) return changed()
      observations.set(budget, current)
      return ok({ primaryRoot: primary, mode: 'read-only', status: { state: 'ready' },
        endpoints: [{ environmentId, rootId, platform, path, state: 'registered', actions: ['read'], transfers: [],
          capabilities: { read: true, write: false, exec: false, send: false, receive: false },
          browseAuthorization: grantDigest, ...(search && { search: REMOTE_FILES_SEARCH_TRANSPORT }) }] })
    } catch { return changed() }
  }
  return {
    metadataCurrent: (budget: Budget) => observations.get(budget)?.() === true,
    discover: (origin: OriginRef, input: { sessionId: string }, budget: Budget) =>
      request(origin, input.sessionId, budget),
    async authorizationWait(origin: OriginRef, input: RemoteFilesAuthorizationRequest, budget: Budget) {
      const { sessionId, authorization } = input
      if (input.environmentId !== environmentId || input.rootId !== rootId ||
        typeof authorization !== 'string' || !/^[a-f0-9]{64}$/.test(authorization)) return changed()
      if (waits >= REMOTE_FILES_LIMITS.waitConcurrent) return fail<never>('resource-budget', 'too many authorization leases')
      waits++
      // Only one admission runs at a time. The last one may outlive the caller.
      let pending: Promise<unknown> | undefined
      const release = () => { waits-- }
      try {
        return await request(origin, sessionId, budget, authorization, work => { pending = work })
      } finally {
        if (pending) void pending.then(release, release)
        else release()
      }
    },
  }
}
