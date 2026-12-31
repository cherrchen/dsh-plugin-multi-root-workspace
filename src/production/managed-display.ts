/** Ephemeral observation of an original local read. This object is never
 * returned to the execution adapter, registered as a grant or persisted. */
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { ContextFeature } from '@dsh-plugin-multi-root-workspace/features/context'
import { directoryVeto } from './managed-directory-veto.ts'
import { fail, ok, type Budget, type ExecutionProjection, type Id, type OriginRef, type Result, type Stamp, type View } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { pathRelation } from '@dsh-plugin-multi-root-workspace/domain'
import { installedAuthority } from './installed-authority.ts'
import { productionPlatform } from './identity.ts'
import type { FeatureScope, RootLiveSession } from './root-gate.ts'

type Request = {
  host: ManagedHost
  origin: OriginRef
  kind: 'instructions' | 'review'
  tool: string
  release?: () => void
  current?: () => boolean
  captured?: FeatureScope
  reads: number
}
const requests = new WeakMap<AbortSignal, Request>()
// A newer observed revision can only invalidate an in-flight presentation.
// There is no authority cache, and no observation can resurrect a slot.
type Revision = Pick<View, 'key' | 'version'>
const watchers = new WeakMap<ManagedHost, Set<(revision: Revision) => void>>()
export function invalidateDisplays(host: ManagedHost, revision: Revision) {
  for (const check of watchers.get(host) ?? []) check(revision)
}

export function watchRevision(host: ManagedHost, revision: Revision, signal: AbortSignal, release: () => void) {
  const observing = watchers.get(host) ?? new Set<(revision: Revision) => void>()
  watchers.set(host, observing)
  const invalidate = () => {
    observing.delete(check)
    signal.removeEventListener('abort', invalidate)
    release()
  }
  const check = (next: Revision) => {
    if (isDeepStrictEqual(next.key, revision.key) && !isDeepStrictEqual(next.version, revision.version)) invalidate()
  }
  observing.add(check)
  signal.addEventListener('abort', invalidate, { once: true })
  if (signal.aborted) invalidate()
  return invalidate
}

const unproved = () => fail<never>('capability-condition-unavailable', 'the standing Session limits are not proved')

/** Only the root observer of this exact read may fill the private slot. */
export function observeDisplay(ctx: Context, host: ManagedHost, live: RootLiveSession,
  projection: ExecutionProjection, version: Stamp, budget: Budget) {
  const request = requests.get(budget.signal)
  if (!request) return
  const { invocation, rows, admission, mode, origin } = projection
  const controller = installedAuthority(ctx)?.management
  const service = ctx.get('multiRootScope')
  const compute = (): Result<FeatureScope> => {
    if (budget.signal.aborted || performance.now() >= budget.deadlineMonoMs || request.host !== host || !controller || controller.host !== host ||
      installedAuthority(ctx)?.management !== controller || !service || service.toolAccessInvalid ||
      service.dshHomeConfig.kind === 'invalid' || service.oneShotEscalationActive() ||
      !isDeepStrictEqual(request.origin, live.origin) || version.hostRun !== live.origin.hostRun ||
      invocation.kind !== 'read' || invocation.env.kind !== 'local' || invocation.tool !== request.kind ||
      !host.canOffer(request.kind, {}) || live.policy.additionalWritableRoots?.length ||
      live.primaryRoot !== live.policy.workspaceRoot || live.effectiveCwd !== live.sessionCwd) return unproved()
    const available = rows.filter(row => row.state === 'available')
    if (rows.length !== version.incarnations.length || rows.some((row, i) => row.incarnation !== version.incarnations[i]) ||
      available.length !== admission.rights.length || available.some(row => !admission.rights.some(right =>
        right.access === 'read' && right.target.member === row.member && !right.target.components.length))) return unproved()
    const registered = rows.map(row => ({ id: row.member, path: row.canonical, recordedPath: row.canonical,
      access: row.access, withheld: row.state !== 'available' }))
    // Resolve the standing limits from authority rows before invocation
    // narrowing. Parent caps still apply. No permission is taken from a read.
    const snapshot = service.withToolCap(request.tool, () =>
      service.resolveSnapshot(live.policy.mode, live.sessionCwd, registered, true))
    if (snapshot.primaryRoot !== live.primaryRoot || snapshot.roots.length !== available.length ||
      available.some(row => !snapshot.roots.some(item => item.id === row.member && item.path === row.canonical &&
        item.access === row.access))) return unproved()
    const platform = productionPlatform()
    const deny = new Set(snapshot.deniedRoots)
    for (const row of rows) if (row.boundary) deny.add(row.boundary)
    // A withheld member can supply an Authority boundary even when the
    // standing access table alone would have had no deny entry.
    const home = service.dshHomeConfig
    const protectedHome = snapshot.protectedHome ?? (live.policy.mode === 'danger-full-access' &&
      deny.size && home.kind === 'configured' ? canonicalPath(home.path) : undefined)
    if (protectedHome) deny.add(protectedHome)
    const capped = service.capsTool(request.tool)
    const writable = new Set(snapshot.writableRoots)
    for (const row of available) {
      // The installed writer currently selects only explicit read-write members.
      const standing = row.access === 'read-write' || (row.access === 'inherit' && live.policy.mode !== 'read-only')
      if (standing && (row.access !== 'read-write' || !controller.canOfferWrite(live.origin.session))) return unproved()
      if (writable.has(row.canonical) !== (standing && !capped) ||
        (writable.has(row.canonical) && [...deny].some(path => pathRelation(row.canonical, path, platform) !== 'disjoint'))) return unproved()
    }
    const caps = service.toolCaps()
    const facts = { version, rows, mode, policy: live.policy, caps, tool: request.tool,
      writable: [...writable], denied: [...deny], home: protectedHome ?? null }
    return ok({
      origin: live.origin, session: live.origin.session, sessionEpoch: live.origin.epoch, hostRun: live.origin.hostRun,
      key: { ...origin.key }, primaryRoot: live.primaryRoot, effectiveCwd: live.effectiveCwd, platform, mode,
      sessionMode: live.policy.mode, authority: 'available', revision: version.rev,
      incarnation: sha256Hex(canonicalJson(facts)) as unknown as Id,
      roots: available.map(row => ({ id: row.member, path: row.canonical, access: row.access,
        effective: writable.has(row.canonical) ? 'read-write' : 'read-only', incarnation: row.incarnation })),
      registered: rows.map(row => ({ id: row.member, path: row.canonical, access: row.access, state: row.state,
        incarnation: row.incarnation, ...(row.boundary ? { denyBoundary: row.boundary } : {}) })),
      writableRoots: [...writable], deniedRoots: [...deny], activeTool: request.tool,
      ...(caps.length ? { toolAccess: Object.fromEntries(caps.map(name => [name, 'read-only' as const])) } : {}),
      ...(protectedHome ? { protectedHome } : {}),
    })
  }
  const initial = compute()
  let veto: ReturnType<typeof directoryVeto> | undefined
  return {
    initial,
    current: () => initial.ok && (!veto || veto.current()) && isDeepStrictEqual(compute(), initial),
    async hold() {
      if (request.kind !== 'instructions' || !initial.ok) return true
      veto = directoryVeto(budget)
      request.release = veto.release
      return await veto.hold(initial.value.roots.map(row => row.path))
    },
    accept(current: () => Result<true>) {
      if (!initial.ok || (request.captured && !isDeepStrictEqual(request.captured, initial.value))) return false
      let valid = true
      if (request.kind === 'instructions') {
        request.release = watchRevision(host, { key: origin.key, version }, budget.signal, () => {
          valid = false
          veto?.release()
        })
      }
      request.current = () => valid && current().ok
      request.captured = initial.value
      request.reads++
      return true
    },
  }
}

export async function readDisplay(host: ManagedHost, context: ContextFeature, origin: OriginRef, parent: Budget,
  review?: { tool: string; activeChain: readonly string[]; targetPaths: readonly string[] }) {
  const signal = AbortSignal.any([parent.signal, AbortSignal.timeout(20_000)])
  const budget = Object.freeze({ signal, deadlineMonoMs: parent.deadlineMonoMs })
  const request: Request = { host, origin, kind: review ? 'review' : 'instructions', tool: review?.tool ?? 'write', reads: 0 }
  requests.set(signal, request)
  let delivered = false
  try {
    const result = review
      ? await context.reviewSnapshot({ origin, budget, strict: true, activeChain: review.activeChain, targetPaths: review.targetPaths })
      : await context.systemPromptContext({ origin, budget })
    if (!result.ok) return result
    if (!request.current || !request.captured || request.reads !== (review ? 2 : 1) || signal.aborted ||
      performance.now() >= budget.deadlineMonoMs) return unproved()
    delivered = true
    return ok({ scope: request.captured, current: request.current, release: request.release, value: result.value })
  } finally {
    requests.delete(signal)
    if (!delivered) request.release?.()
  }
}
