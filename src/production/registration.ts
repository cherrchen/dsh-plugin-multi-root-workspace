/** Register only observed Host sessions. No grant or capability is issued here. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { AdmissionDomain, Budget, Id, OriginRef, Result, Stamp, U64, WorkspaceKey } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { captureLiveAuthority, supervisedFollowerExit, type AuthorityHost, type ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { installedAuthority } from './installed-authority.ts'
import { resolveRootLiveSession } from './root-gate.ts'

const localInstance = sha256Hex(randomUUID())

/** Domains accumulate until retirement. An old version can never remove a route. */
export function createSessionRegistration(ctx: Context, host: AuthorityHost, managed: ManagedHost) {
  const handoff = supervisedFollowerExit(host)
  const processInstance = handoff?.instance ?? localInstance
  const domains = new Map<string, AdmissionDomain>()
  const binding = managed.binding
  const digest = sha256Hex(canonicalJson(binding))
  const capabilities = () => sha256Hex(canonicalJson(managed.currentState().verified))
  const initial = capabilities()
  let version = '0' as U64
  const connected = captureLiveAuthority(host)
  let closed = false
  let drained: AbortSignal | undefined
  let unresolved = false
  const next = (value: U64) => String(BigInt(value) + 1n)
  let queue = Promise.resolve()
  function currentBinding(): Result<true> {
    const startup = installedAuthority(ctx)
    if (closed || !startup || startup.retired || startup.host !== host || !connected() ||
      binding.hostRun !== host.profile.run || binding.authorityGeneration !== host.generation ||
      binding !== managed.binding || sha256Hex(canonicalJson(binding)) !== digest) {
      return fail('authority-changed', 'the registered Host binding changed')
    }
    if (!startup.policyCurrent?.()) return fail('authority-unavailable', 'the local protection policy changed')
    return ok(true)
  }

  // A management stamp without a matching domain can carry the run-wide
  // version. Inspect only this Key's acknowledged registration, never enqueue one.
  function registered(expected: ManagedHost, key: WorkspaceKey, stamp: Stamp): boolean {
    const domain = domains.get(key.primarySpelling)
    return expected === managed && !unresolved && !!domain && domain.key.store === key.store &&
      domain.version === stamp.registration && stamp.hostRun === binding.hostRun &&
      stamp.gen === binding.authorityGeneration && stamp.composition === binding.compositionHash &&
      stamp.compositionEpoch === binding.compositionEpoch && stamp.capabilityEpoch === binding.capabilityEpoch &&
      currentBinding().ok
  }

  function current(expected: ManagedHost, key: WorkspaceKey, stamp: Stamp): boolean {
    return registered(expected, key, stamp) && capabilities() === initial && host.businessReady
  }

  // Only the runtime's execution guard uses this predicate. It must still
  // match this digest against its live precheck in the same synchronous call.
  function matchesExecution(expected: ManagedHost, key: WorkspaceKey, stamp: Stamp, digest: string): boolean {
    return digest === initial && registered(expected, key, stamp)
  }

  async function hold(ref: OriginRef, budget: Budget): Promise<Result<U64>> {
    const validate = () => {
      if (budget.signal.aborted || performance.now() >= budget.deadlineMonoMs) {
        return fail<never>('authority-unavailable', 'session registration cancelled')
      }
      const ready = currentBinding()
      if (!ready.ok) return ready
      if (capabilities() !== initial) return fail<never>('authority-changed', 'the registered Host capabilities changed')
      return resolveRootLiveSession(ctx, ref)
    }
    const live = validate()
    if (!live.ok) return live
    if (unresolved) return fail('outcome-unknown', 'previous registration was not acknowledged')
    const primarySpelling = live.value.sessionCwd
    const existing = domains.get(primarySpelling)
    if (existing) return ok(existing.version)
    const key = { primarySpelling, store: host.profile.store }
    const domain: AdmissionDomain = {
      key, scope: sha256Hex(canonicalJson(key)), version: '0' as U64, use: 'grant',
      routes: [{ id: 'authority.execution' as Id, class: 'ordered' }],
    }
    // The Owner can commit even if this process never receives its reply.
    unresolved = true
    const result = await host.facade.register({
      runtime: {
        run: binding.hostRun, processInstance, install: binding.install, bindingEpoch: binding.profile.bindingEpoch,
        composition: binding.compositionHash, compositionEpoch: binding.compositionEpoch,
        capabilityEpoch: binding.capabilityEpoch, mode: managed.enhanced ? 'enhanced' : 'native', capabilities: initial,
      },
      binding: digest, version, domains: [...domains.values(), domain],
    }, budget)
    if (!result.ok) return result
    if (!connected()) return fail('authority-changed', 'registration response lost its connection')
    if (result.value !== next(version)) return fail('stale-registration', 'unexpected registration version')
    unresolved = false
    version = result.value
    domains.set(primarySpelling, { ...domain, version })
    const current = validate()
    if (!current.ok) return current
    if (current.value.session !== live.value.session || current.value.sessionCwd !== primarySpelling) {
      return fail('session-stale', 'the original session changed during registration')
    }
    return result
  }
  const register = (origin: OriginRef, budget: Budget) => {
    const ref = { ...origin }
    const result = queue.then(() => hold(ref, budget)).catch(() =>
      fail<U64>('authority-unavailable', 'Host registration failed'))
    queue = result.then(() => {})
    return result
  }

  // Only this ordered-only registration can be closed locally. Never infer
  // retirement from a disconnect or from the absence of a live Session.
  async function retire(stopped: AbortSignal): Promise<void> {
    closed = true
    await queue
    const state = managed.currentState()
    if (unresolved) throw new Error('registration-unconfirmed')
    if (!stopped.aborted || state.running !== null || state.ready ||
      binding !== managed.binding || !connected() ||
      [...domains.values()].some(domain => domain.routes.some(route => route.class !== 'ordered'))) {
      throw new Error('retirement-incomplete')
    }
    if (handoff) {
      // A supervised Follower can prepare closure only while still bound.
      // Its manager must observe actual exit and a separate Owner result
      // before it can mark this Host clean.
      await handoff.defer(version, digest)
      return
    }
    if (!domains.size) return
    drained = stopped
    const observed = {
      run: binding.hostRun, gen: binding.authorityGeneration, version, binding: digest, processInstance,
      stopped: stopped.aborted, running: state.running, activation: state.activation, effective: state.effective,
    }
    const sealed = [...domains.values()].map(domain => ({
      scope: domain.scope, version: domain.version, binding: digest, routes: [],
      entryClosed: sha256Hex(canonicalJson({ observed, routes: domain.routes })),
      copiesInvalidated: sha256Hex(canonicalJson({ observed, scope: domain.scope, local: [] })),
      queueDisposition: sha256Hex(canonicalJson({ observed, domain, closed })),
    }))
    const result = await host.facade.retire({
      version, sealed, retirement: sha256Hex(canonicalJson({ observed, sealed })),
    }, { signal: AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000 })
    if (!result.ok || result.value !== next(version) || !connected() || !host.connected) {
      throw new Error('retirement-unconfirmed')
    }
  }
  return { register, current, matchesExecution, retire, snapshot(signal: AbortSignal) {
    if (drained !== signal || !closed || !signal.aborted || unresolved || !connected()) return
    return { version, processInstance, domains: structuredClone([...domains.values()]) }
  } }
}
