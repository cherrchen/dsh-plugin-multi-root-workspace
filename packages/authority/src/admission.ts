/**
 * Risk-domain registration, closing barriers, host-run retirement and ordered
 * admission for the Authority Owner.
 *
 * The Owner never trusts caller-supplied scope: domains are checked against the
 * Store, barrier rosters are recomputed from the registered host runs, and
 * retirement seals are matched against the registered local routes, versions
 * and bindings. Admission returns only the rights that the current grants and
 * restore state allow.
 */

import {
  reservedRootBoundary,
  workspaceKeyEquals,
  validateRelativeComponents,
  type ClassifiedRoot,
  type RootState,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  Admission,
  AdmissionDomain,
  Barrier,
  BarrierRequest,
  BlockedRequest,
  CommitRecord,
  Hash,
  HostRegistration,
  HostRetirement,
  HostRunRecord,
  HostRuntime,
  Id,
  Invocation,
  Key,
  Mode,
  Origin,
  Profile,
  RegistryTransaction,
  RemoteGrantRecord,
  Relative,
  Result,
  ResumeRequest,
  RootAggregate,
  Seal,
  Stamp,
  StoreMeta,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { AuthorityState } from './restore.ts'
import { grantKeyId, ZERO_HASH, ZERO_U64 } from './plans.ts'

/** Call kinds that request read rights only; every other kind requires write. */
export const READ_ONLY_CALL_KINDS: readonly string[] = ['read', 'list', 'stat', 'metadata']

/** Registered risk domain snapshot used to recompute barrier rosters. */
export type RosterSource = Pick<HostRunRecord, 'run' | 'bindingDigest' | 'domains' | 'phase'>

function keyEquals(left: Key, right: Key): boolean {
  return left.store === right.store && left.primarySpelling === right.primarySpelling
}

function sortedDomainRoutes(domain: AdmissionDomain): readonly { id: Id; class: 'ordered' | 'local' }[] {
  return [...domain.routes].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
}

/**
 * Recompute the canonical roster digest of every registered domain that
 * applies to the given workspace keys.
 * @param hostRuns registered host runs (any phase; retired runs are ignored).
 * @param keys workspace keys closed by the barrier.
 * @returns lowercase SHA-256 roster digest.
 */
export function computeRoster(hostRuns: readonly RosterSource[], keys: readonly Key[]): Hash {
  const entries: unknown[] = []
  const sortedRuns = [...hostRuns].sort((left, right) => (left.run < right.run ? -1 : left.run > right.run ? 1 : 0))
  for (const run of sortedRuns) {
    if (run.phase === 'retired') continue
    for (const domain of run.domains) {
      if (!keys.some(key => keyEquals(key, domain.key))) continue
      entries.push({
        run: run.run,
        binding: run.bindingDigest ?? ZERO_HASH,
        key: { store: domain.key.store, primarySpelling: domain.key.primarySpelling },
        scope: domain.scope,
        version: domain.version,
        use: domain.use,
        routes: sortedDomainRoutes(domain).map(route => ({ id: route.id, class: route.class })),
      })
    }
  }
  entries.sort((left, right) => {
    const a = canonicalJson(left)
    const b = canonicalJson(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
  return sha256Hex(canonicalJson(entries))
}

/** Hash one denied boundary record for the Admission deny list. */
export function denyBoundaryDigest(row: ClassifiedRoot): Hash {
  return sha256Hex(canonicalJson({
    member: row.id,
    key: { store: row.key.store, primarySpelling: row.key.primarySpelling },
    boundary: row.denyBoundary ?? row.recordedPath ?? row.canonical ?? '',
    state: row.state,
    reason: row.reason ?? null,
  }))
}

/* -------------------------------------------------------------------------- */
/* Registration and retirement                                                */
/* -------------------------------------------------------------------------- */

function useCovers(next: AdmissionDomain['use'], previous: AdmissionDomain['use']): boolean {
  if (next === previous) return true
  return next === 'both'
}

function routeSetEqual(left: readonly { id: Id; class: 'ordered' | 'local' }[], right: readonly { id: Id; class: 'ordered' | 'local' }[]): boolean {
  if (left.length !== right.length) return false
  const leftMap = new Map(left.map(route => [route.id, route.class]))
  for (const route of right) {
    if (leftMap.get(route.id) !== route.class) return false
  }
  return true
}

/** Validated registration outcome computed inside the Store transaction. */
export type RegistrationPlan = {
  readonly record: HostRunRecord
  readonly domains: readonly AdmissionDomain[]
}

/**
 * Validate one registration against the existing host-run record and compute
 * the next host-run row. Old domains must remain covered; new or changed
 * domains receive the new row version while unchanged domains keep theirs.
 * @param input registration, connection run, profile, transaction meta and existing host-run row.
 * @returns the row to store and the normalized domain list.
 */
export function planRegistration(input: {
  registration: HostRegistration
  connectionHostRun: Id
  profile: Profile
  meta: StoreMeta
  existing: HostRunRecord | null
}): Result<RegistrationPlan> {
  const { registration, existing, meta, profile } = input
  if (registration.runtime.run !== input.connectionHostRun || registration.runtime.run !== profile.run) {
    return fail('profile-mismatch', 'the registration run does not belong to this connection profile')
  }
  if (registration.runtime.bindingEpoch !== profile.bindingEpoch || registration.runtime.bindingEpoch !== meta.bindingEpoch) {
    return fail('binding-stale', 'the registration binding epoch does not match the Store binding epoch')
  }
  if (existing !== null && existing.phase === 'retired') {
    return fail('host-run-retired', 'a retired host run cannot be registered again; a new run binding is required')
  }
  if (existing && (existing.processInstance !== registration.runtime.processInstance ||
    existing.install !== registration.runtime.install || existing.bindingEpoch !== registration.runtime.bindingEpoch)) {
    return fail('profile-mismatch', 'the registered process, installation or binding changed for this run')
  }
  if (existing && existing.domains.some(domain => BigInt(domain.version) > BigInt(existing.version))) {
    return fail('domain-version-mismatch', 'domain exceeds the durable host version')
  }
  const expectedVersion = existing === null ? ZERO_U64 : existing.version
  if (registration.version !== expectedVersion) {
    return fail('stale-registration', 'the host run version changed; re-read the registration version before retrying')
  }
  const nextVersion: Result<U64> = existing === null ? ok('1' as U64) : incrementVersion(existing.version)
  if (!nextVersion.ok) return nextVersion
  const rowVersion = nextVersion.value
  const seenScopes = new Set<Hash>()
  const seenKeys = new Set<string>()
  const priorByKey = new Map<string, AdmissionDomain>()
  if (existing !== null) {
    for (const domain of existing.domains) priorByKey.set(keyEqualsId(domain.key), domain)
  }
  const computed: AdmissionDomain[] = []
  const narrowed: Key[] = []
  for (const domain of registration.domains) {
    const keyId = keyEqualsId(domain.key)
    if (seenKeys.has(keyId)) {
      return fail('invalid-ref', 'a registration must not declare the same risk domain key twice')
    }
    if (seenScopes.has(domain.scope)) return fail('invalid-ref', 'domain scopes must identify exactly one seal target')
    seenScopes.add(domain.scope)
    seenKeys.add(keyId)
    if (domain.key.store !== profile.store) {
      return fail('store-mismatch', 'a risk domain key belongs to another Store')
    }
    if (domain.routes.length === 0) {
      return fail('invalid-ref', 'a risk domain requires at least one route mapping')
    }
    const routeIds = new Set<string>()
    for (const route of domain.routes) {
      if (routeIds.has(route.id)) return fail('invalid-ref', 'a risk domain must not repeat a route id')
      routeIds.add(route.id)
    }
    const prior = priorByKey.get(keyId)
    if (prior === undefined) {
      if (domain.version !== ZERO_U64) {
        return fail('domain-version-mismatch', 'a new risk domain must be declared with version 0')
      }
      computed.push({ ...domain, version: rowVersion })
      continue
    }
    if (domain.version !== prior.version) {
      return fail('domain-version-mismatch', 'the risk domain version changed; re-read the registration version before retrying')
    }
    if (domain.scope !== prior.scope) {
      return fail('retirement-required', 'a risk domain scope cannot change without retiring the domain first')
    }
    if (!useCovers(domain.use, prior.use) || prior.routes.some(old =>
      !domain.routes.some(route => route.id === old.id && route.class === old.class))) {
      narrowed.push(prior.key)
    }
    const unchanged = domain.use === prior.use && routeSetEqual(domain.routes, prior.routes)
    computed.push({ ...domain, version: unchanged ? prior.version : rowVersion })
  }
  for (const prior of priorByKey.values()) {
    if (!seenKeys.has(keyEqualsId(prior.key))) {
      return fail('retirement-required', 'removing a risk domain requires an accepted retirement with closure evidence')
    }
  }
  if (narrowed.length > 0) {
    if (!registration.sealed?.length) return fail('retirement-required', 'narrowing requires old-version closure evidence')
    const proof = checkClosure(existing!, narrowed, registration.sealed)
    if (!proof.ok) return proof
  } else if (registration.sealed?.length) {
    return fail('seal-invalid', 'no domain was narrowed')
  }
  computed.sort((left, right) => keyEqualsId(left.key).localeCompare(keyEqualsId(right.key)))
  const record: HostRunRecord = {
    run: registration.runtime.run,
    processInstance: registration.runtime.processInstance,
    install: registration.runtime.install,
    bindingEpoch: registration.runtime.bindingEpoch,
    lastGen: meta.gen,
    domains: computed,
    version: rowVersion,
    bindingDigest: registration.binding,
    phase: 'held',
    retirementProof: null,
  }
  return ok({ record, domains: computed })
}

function keyEqualsId(key: Key): string {
  return key.store + '\u0000' + key.primarySpelling
}

function incrementVersion(version: U64): Result<U64> {
  const parsed = BigInt(version)
  if (parsed >= 9223372036854775807n) return fail('counter-overflow', 'the host run version would overflow')
  return ok((parsed + 1n).toString() as U64)
}

function localRoutesOf(domain: AdmissionDomain): readonly Id[] {
  return domain.routes.filter(route => route.class === 'local').map(route => route.id)
}

function sealCoversDomain(seal: Seal, domain: AdmissionDomain, binding: Hash): boolean {
  if (seal.scope !== domain.scope || seal.version !== domain.version || seal.binding !== binding) return false
  const local = [...localRoutesOf(domain)].sort()
  const sealed = [...seal.routes].sort()
  if (local.length !== sealed.length) return false
  return local.every((route, index) => route === sealed[index])
}

function checkClosure(existing: HostRunRecord, selected: readonly Key[], sealed: readonly Seal[]): Result<Set<AdmissionDomain>> {
  const ids = new Set(selected.map(keyEqualsId))
  const targets = existing.domains.filter(domain => ids.has(keyEqualsId(domain.key)))
  if (ids.size !== selected.length || targets.length !== ids.size || selected.length === 0 && existing.domains.length > 0) {
    return fail('invalid-ref', 'retirement keys must select distinct currently registered domains')
  }
  const covered = new Set<AdmissionDomain>()
  for (const seal of sealed) {
    const matches = existing.domains.filter(domain => sealCoversDomain(seal, domain, existing.bindingDigest!))
    const match = matches[0]
    if (matches.length !== 1 || !match || !targets.includes(match) || covered.has(match)) {
      return fail('seal-invalid', 'a retirement seal must identify exactly one selected old domain, once')
    }
    covered.add(match)
  }
  const missing = targets.filter(domain => !covered.has(domain)).map(domain => domain.key.primarySpelling)
  if (missing.length > 0) {
    return fail('retirement-incomplete', 'retirement closure evidence is incomplete; unproven domains were kept', { missing })
  }
  return ok(covered)
}

/**
 * Verify retirement closure evidence for one host run and compute the retired row.
 * @param input retirement frame, existing host-run row and connection host run.
 * @returns the retired host-run row.
 */
export function planRetirement(input: {
  retirement: HostRetirement
  connectionHostRun: Id
  existing: HostRunRecord | null
}): Result<HostRunRecord> {
  const { retirement, existing } = input
  if (existing === null) {
    return fail('registration-required', 'the host run is not registered and cannot be retired')
  }
  if (existing.run !== input.connectionHostRun) {
    return fail('profile-mismatch', 'the retirement belongs to a different Host run')
  }
  if (existing.phase === 'retired') {
    return fail('already-retired', 'the host run is already retired')
  }
  if (retirement.version !== existing.version) {
    return fail('stale-registration', 'the host run version changed; re-read the registration version before retiring')
  }
  if (existing.bindingDigest === null) {
    return fail('invalid-ref', 'the host run has no registered binding to seal against')
  }
  const next = incrementVersion(existing.version)
  if (!next.ok) return next
  const selected = retirement.keys ?? existing.domains.map(domain => domain.key)
  if (retirement.keys?.length === 0) return fail('invalid-ref', 'empty retirement selection')
  const closure = checkClosure(existing, selected, retirement.sealed)
  if (!closure.ok) return closure
  const covered = closure.value
  // The durable run CAS is a high-water mark even for absent keys. Re-additions
  // get a later row version, while surviving domains keep their exact versions.
  const remaining = existing.domains.filter(domain => !covered.has(domain))
  if (remaining.length > 0) {
    return ok({ ...existing, domains: remaining, version: next.value, retirementProof: null })
  }
  return ok({
    ...existing,
    domains: [],
    version: next.value,
    phase: 'retired',
    retirementProof: retirement.retirement,
  })
}

/* -------------------------------------------------------------------------- */
/* Barriers                                                                   */
/* -------------------------------------------------------------------------- */

/** One accepted closing barrier and the closure evidence recorded against it. */
export type BarrierState = {
  readonly barrier: Barrier
  readonly keys: readonly Key[]
  readonly channelId: Id
  seals: Seal[]
  status: 'accepted' | 'blocked' | 'committed'
  committedRequest: Id | null
  committedRev: U64 | null
}

/** Owner-memory barrier table; cleared on takeover. */
export type BarrierRegistry = {
  readonly states: BarrierState[]
}

/**
 * Create an empty barrier registry.
 * @returns a fresh registry.
 */
export function createBarrierRegistry(): BarrierRegistry {
  return { states: [] }
}

function barrierFieldsEqual(left: Barrier, right: Barrier): boolean {
  return left.change === right.change
    && left.epoch === right.epoch
    && left.scope === right.scope
    && left.base === right.base
    && left.roster === right.roster
    && left.binding === right.binding
}

function keySetsEqual(left: readonly Key[], right: readonly Key[]): boolean {
  if (left.length !== right.length) return false
  return left.every(key => right.some(other => keyEquals(key, other)))
}

function overlappingStates(registry: BarrierRegistry, keys: readonly Key[]): readonly BarrierState[] {
  return registry.states.filter(state => state.keys.some(key => keys.some(other => keyEquals(key, other))))
}

/**
 * List every active barrier that overlaps one of the given keys.
 * @param registry barrier registry.
 * @param keys workspace keys an operation touches.
 * @returns overlapping barriers (committed barriers remain active until resumed).
 */
export function activeBarriersFor(registry: BarrierRegistry, keys: readonly Key[]): readonly BarrierState[] {
  return overlappingStates(registry, keys)
}

function hostRunForBinding(hostRuns: readonly HostRunRecord[], run: Id, binding: Hash): HostRunRecord | undefined {
  return hostRuns.find(candidate => candidate.run === run && candidate.phase !== 'retired' && candidate.bindingDigest === binding)
}

/**
 * Accept one closing barrier after validating its epoch, base revision, roster
 * digest and registered binding. Keys are reserved until resume or cancel.
 * @param registry barrier registry.
 * @param input request, generation, store meta, host runs and connection identity.
 * @returns `barrier-accepted` or a typed denial.
 */
export function acceptBarrier(registry: BarrierRegistry, input: {
  request: BarrierRequest
  gen: U64
  meta: StoreMeta
  hostRuns: readonly HostRunRecord[]
  connectionHostRun: Id
  channelId: Id
}): Result<'barrier-accepted'> {
  const { request } = input
  if (request.epoch !== input.gen) {
    return fail('authority-changed', 'the barrier epoch does not match the current Authority generation')
  }
  if (request.base !== input.meta.rev) {
    return fail('stale-barrier', 'the barrier base revision is no longer current; re-plan before closing')
  }
  if (request.keys.length === 0) {
    return fail('invalid-ref', 'a barrier must reserve at least one workspace key')
  }
  const seen = new Set<string>()
  for (const key of request.keys) {
    if (key.store !== input.meta.store) {
      return fail('store-mismatch', 'a barrier key belongs to another Store')
    }
    const id = keyEqualsId(key)
    if (seen.has(id)) return fail('invalid-ref', 'a barrier must not repeat a workspace key')
    seen.add(id)
  }
  const requester = hostRunForBinding(input.hostRuns, input.connectionHostRun, request.binding)
  if (requester === undefined) {
    return fail('registration-required', 'the barrier binding does not match a registered host run on this connection')
  }
  const roster = computeRoster(input.hostRuns, request.keys)
  if (request.roster !== roster) {
    return fail('roster-mismatch', 'the barrier roster does not match the current registration versions')
  }
  const existing = registry.states.find(state =>
    state.barrier.change === request.change && state.barrier.binding === request.binding)
  if (existing !== undefined) {
    if (!barrierFieldsEqual(existing.barrier, request) || !keySetsEqual(existing.keys, request.keys)) {
      return fail('barrier-mismatch', 'a different barrier is already active for this change and binding')
    }
    return ok('barrier-accepted')
  }
  for (const other of overlappingStates(registry, request.keys)) {
    if (other.barrier.change !== request.change) {
      return fail('barrier-conflict', 'another closing barrier already holds one of the affected workspace keys')
    }
  }
  registry.states.push({
    barrier: {
      change: request.change,
      epoch: request.epoch,
      scope: request.scope,
      base: request.base,
      roster: request.roster,
      binding: request.binding,
    },
    keys: request.keys.map(key => ({ store: key.store, primarySpelling: key.primarySpelling })),
    channelId: input.channelId,
    seals: [],
    status: 'accepted',
    committedRequest: null,
    committedRev: null,
  })
  return ok('barrier-accepted')
}

/**
 * Record local-route closure seals against an accepted barrier of the same
 * change, binding and roster. Seals are matched to the registered domains.
 * @param registry barrier registry.
 * @param input blocked frame, generation, host runs and connection host run.
 * @returns `block-recorded` or a typed denial.
 */
export function recordBlocked(registry: BarrierRegistry, input: {
  request: BlockedRequest
  gen: U64
  hostRuns: readonly HostRunRecord[]
  connectionHostRun: Id
}): Result<'block-recorded'> {
  const { request } = input
  if (request.epoch !== input.gen) {
    return fail('authority-changed', 'the blocked epoch does not match the current Authority generation')
  }
  const state = registry.states.find(candidate =>
    candidate.barrier.change === request.change && candidate.barrier.binding === request.binding)
  if (state === undefined) {
    return fail('barrier-mismatch', 'no accepted barrier matches the blocked frame')
  }
  if (state.status === 'committed') {
    return fail('barrier-mismatch', 'the barrier was already committed and no longer accepts closure evidence')
  }
  if (!barrierFieldsEqual(state.barrier, request)) {
    return fail('barrier-mismatch', 'the blocked frame does not match the accepted barrier')
  }
  const requester = hostRunForBinding(input.hostRuns, input.connectionHostRun, request.binding)
  if (requester === undefined) {
    return fail('registration-required', 'the blocked binding does not match a registered host run on this connection')
  }
  const merged = new Map<string, Seal>()
  for (const seal of state.seals) merged.set(sealKey(seal), seal)
  for (const seal of request.sealed) {
    const domain = requester.domains.find(candidate => candidate.scope === seal.scope && candidate.version === seal.version)
    if (domain === undefined || localRoutesOf(domain).length === 0) {
      return fail('seal-invalid', 'a closure seal does not match a registered local-route domain version')
    }
    if (!sealCoversDomain(seal, domain, request.binding)) {
      return fail('seal-invalid', 'a closure seal must cover every registered local route with the registered binding')
    }
    const existing = merged.get(sealKey(seal))
    if (existing !== undefined && canonicalJson(existing) !== canonicalJson(seal)) {
      return fail('seal-invalid', 'a conflicting closure seal was already recorded for the same domain version')
    }
    merged.set(sealKey(seal), seal)
  }
  state.seals.splice(0, state.seals.length, ...merged.values())
  state.status = 'blocked'
  return ok('block-recorded')
}

function sealKey(seal: Seal): string {
  return seal.scope + '\u0000' + seal.version + '\u0000' + seal.binding
}

/**
 * Resume one accepted barrier after its change committed or aborted. A
 * committed decision requires the recorded commit to exist and match the
 * supplied revision; the barrier is removed so new admissions may proceed.
 * @param registry barrier registry.
 * @param input resume frame, generation, store meta, host runs, connection identity and commit lookup.
 * @returns the new revision (commit revision or current Store revision).
 */
export function resumeBarrier(registry: BarrierRegistry, input: {
  request: ResumeRequest
  gen: U64
  meta: StoreMeta
  hostRuns: readonly HostRunRecord[]
  channelId: Id
  commitRecord: (request: Id) => Result<CommitRecord | null>
}): Result<U64> {
  const { request } = input
  if (request.epoch !== input.gen) {
    return fail('authority-changed', 'the resume epoch does not match the current Authority generation')
  }
  const index = registry.states.findIndex(candidate =>
    candidate.barrier.change === request.change && candidate.barrier.binding === request.binding)
  if (index === -1) {
    return fail('barrier-not-found', 'no active barrier matches the resume frame')
  }
  const state = registry.states[index]!
  if (state.channelId !== input.channelId) {
    return fail('barrier-mismatch', 'a barrier can only be resumed on the connection that closed it')
  }
  if (!barrierFieldsEqual(state.barrier, request)) {
    return fail('barrier-mismatch', 'the resume frame does not match the accepted barrier')
  }
  const roster = computeRoster(input.hostRuns, state.keys)
  if (request.roster !== roster) {
    return fail('roster-mismatch', 'the resume roster does not match the current registration versions')
  }
  if (request.decision === 'committed') {
    if (state.status !== 'committed' || state.committedRequest === null || state.committedRev === null) {
      return fail('commit-missing', 'the barrier cannot be resumed as committed before its commit exists')
    }
    if (request.revision !== state.committedRev) {
      return fail('revision-mismatch', 'the resume revision does not match the committed revision')
    }
    const commit = input.commitRecord(state.committedRequest)
    if (!commit.ok) return commit
    if (commit.value === null || commit.value.rev !== state.committedRev) {
      return fail('commit-missing', 'the recorded commit could not be verified for this barrier')
    }
    registry.states.splice(index, 1)
    return ok(state.committedRev)
  }
  if (state.status === 'committed') {
    return fail('already-committed', 'the barrier change already committed; it cannot be resumed as aborted')
  }
  if (request.revision !== state.barrier.base) {
    return fail('revision-mismatch', 'the aborted resume revision must equal the barrier base revision')
  }
  registry.states.splice(index, 1)
  return ok(input.meta.rev)
}

/**
 * Mark the barrier of a committed change as committed so it can be resumed.
 * @param registry barrier registry.
 * @param changeId change identifier carried by the barrier.
 * @param requestId commit request id.
 * @param revision committed revision.
 * @returns the number of barriers marked (zero when the change had no barrier).
 */
export function markBarrierCommitted(registry: BarrierRegistry, changeId: Id, requestId: Id, revision: U64): number {
  let marked = 0
  for (const state of registry.states) {
    if (state.barrier.change !== changeId || state.status === 'committed') continue
    state.status = 'committed'
    state.committedRequest = requestId
    state.committedRev = revision
    marked += 1
  }
  return marked
}

/**
 * Verify that a tightening commit has matching barrier and blocked seals for
 * every registered local-route domain on the affected keys.
 * @param input registry, plan identity, affected keys, current host runs and generation.
 * @returns `ok(true)` when no local-route domain exists or closure is fully proven.
 */
export function verifyClosingForCommit(input: {
  registry: BarrierRegistry
  generation: U64
  planId: Id
  planDigest: Hash
  baseRev: U64
  keys: readonly Key[]
  hostRuns: readonly HostRunRecord[]
}): Result<true> {
  const localDomains: Array<{ run: HostRunRecord; domain: AdmissionDomain }> = []
  for (const run of input.hostRuns) {
    if (run.phase === 'retired') continue
    for (const domain of run.domains) {
      if (!input.keys.some(key => keyEquals(key, domain.key))) continue
      if (localRoutesOf(domain).length === 0) continue
      localDomains.push({ run, domain })
    }
  }
  if (localDomains.length === 0) return ok(true)
  const barriers = input.registry.states.filter(state =>
    state.barrier.change === input.planId
    && state.barrier.epoch === input.generation
    && state.barrier.scope === input.planDigest
    && state.barrier.base === input.baseRev
    && input.keys.every(key => state.keys.some(other => keyEquals(key, other))))
  const missing: string[] = []
  for (const { run, domain } of localDomains) {
    const binding = run.bindingDigest
    if (binding === null) {
      missing.push(domain.key.primarySpelling + ':' + domain.scope + ':binding')
      continue
    }
    let covered = false
    for (const state of barriers) {
      if (state.barrier.binding !== binding) continue
      if (state.status !== 'blocked' && state.status !== 'committed') continue
      const roster = computeRoster(input.hostRuns, state.keys)
      if (state.barrier.roster !== roster) continue
      if (state.seals.some(seal => sealCoversDomain(seal, domain, binding))) {
        covered = true
        break
      }
    }
    if (!covered) {
      missing.push(domain.key.primarySpelling + ':' + domain.scope + ':routes=' + localRoutesOf(domain).join(','))
    }
  }
  if (missing.length > 0) {
    return fail('closing-required', 'tightening requires matching barrier and blocked seals for local-route domains', { missing })
  }
  return ok(true)
}

/* -------------------------------------------------------------------------- */
/* Admission                                                                  */
/* -------------------------------------------------------------------------- */

/** Normalized view of one current root used by the admission snapshot. */
export type AdmissionRow = {
  member: Id
  access: Access
  state: RootState
  reason?: string
  incarnation: Id
  grantEpoch: U64
  availabilityEpoch: U64
  canonical: string
}

/** Input to the deterministic policy snapshot digest. */
export type AdmissionSnapshotInput = {
  invocation: Invocation
  origin: Origin
  key: Key
  mode: Mode
  capabilities: Hash
  stamps: readonly Stamp[]
  rows: readonly AdmissionRow[]
  rights: readonly { target: Relative; access: 'read' | 'write' }[]
  deny: readonly Hash[]
  gen: U64
  rev: U64
}

/**
 * Compute the deterministic policy snapshot digest carried by an Admission.
 * @param input invocation, origin, stamps, row view, rights, deny list and revision.
 * @returns lowercase SHA-256 snapshot digest.
 */
export function admissionSnapshotDigest(input: AdmissionSnapshotInput): Hash {
  return sha256Hex(canonicalJson({
    domain: 'multi-root-workspace.admission.v1',
    call: input.invocation.call,
    parent: input.invocation.parent ?? null,
    origin: {
      session: input.origin.session,
      epoch: input.origin.epoch,
      hostRun: input.origin.hostRun,
      key: { store: input.key.store, primarySpelling: input.key.primarySpelling },
      agent: input.origin.agent,
      policy: input.origin.policy,
    },
    env: input.invocation.env,
    tool: input.invocation.tool,
    kind: input.invocation.kind,
    args: input.invocation.args,
    approval: input.invocation.approval ?? null,
    policy: input.invocation.policy,
    limits: input.invocation.limits,
    targets: input.invocation.targets.map(target => ({ member: target.member, components: [...target.components] })),
    mode: input.mode,
    capabilities: input.capabilities,
    stamps: input.stamps,
    rows: input.rows,
    rights: input.rights.map(right => ({ target: { member: right.target.member, components: [...right.target.components] }, access: right.access })),
    deny: input.deny,
    gen: input.gen,
    rev: input.rev,
  }))
}

/** Input for one ordered admission decision. */
export type AdmitEvaluation = {
  remoteGrants?: readonly RemoteGrantRecord[]
  invocation: Invocation
  origin: Origin
  key: Key
  meta: StoreMeta
  hostRun: HostRunRecord
  hostRuns: readonly HostRunRecord[]
  runtime: HostRuntime
  declaredRuntimes: ReadonlyMap<Id, HostRuntime>
  aggregates: readonly RootAggregate[]
  classified: readonly ClassifiedRoot[]
  state: AuthorityState
  barriers: readonly BarrierState[]
  gen: U64
}

/**
 * Evaluate one concrete invocation against the current grants, restore state,
 * host-run registration, closing barriers and target classification.
 * @param input invocation, live origin, snapshot state and classification.
 * @returns the Admission with rights, deny references and snapshot digest.
 */
export function evaluateAdmission(input: AdmitEvaluation): Result<Admission> {
  const { invocation, origin, key } = input
  if (invocation.origin.session !== origin.session || invocation.origin.epoch !== origin.epoch
    || invocation.origin.hostRun !== origin.hostRun) {
    return fail('session-stale', 'the invocation origin does not match the bound live origin')
  }
  if (invocation.kind === '') return fail('invalid-ref', 'the invocation kind must be non-empty')
  if (invocation.tool === '') return fail('invalid-ref', 'the invocation tool must be non-empty')
  if (invocation.env.kind === 'ssh') {
    const env = invocation.env
    const action = invocation.tool === 'remote_bash' && invocation.kind === 'execute' ? 'exec'
      : invocation.tool === 'remote_copy' && invocation.kind === 'transfer' ? 'write'
        : invocation.tool === 'remote_copy' && invocation.kind === 'read' ? 'read' : undefined
    if (action === undefined || invocation.targets.length || !input.remoteGrants) {
      return fail('capability-unsupported', 'unsupported SSH invocation')
    }
    const row = input.remoteGrants.find(item => workspaceKeyEquals(item.key, key) && item.environmentId === env.environment
      && item.digest === env.binding && item.state === 'registered' && item.actions.includes(action))
    if (!row || !row.target.startsWith('binding-v1:')) return fail('admission-denied', 'the remote grant is unavailable')
    try {
      const target: unknown = JSON.parse(row.target.slice('binding-v1:'.length))
      if (typeof target !== 'object' || target === null || !('deployment' in target) || target.deployment !== env.deployment) {
        return fail('admission-denied', 'the remote deployment changed')
      }
    } catch {
      return fail('admission-denied', 'invalid remote grant')
    }
  }
  for (let index = 0; index < invocation.targets.length; index += 1) {
    const target = invocation.targets[index]!
    if (target.components.length > 0) {
      const checked = validateRelativeComponents(target.components)
      if (!checked.ok) return fail('invalid-ref', 'invocation target ' + String(index) + ' is not a safe relative path')
    }
  }
  if (input.barriers.length > 0) {
    return fail('closing-required', 'a closing barrier is active for the workspace; new admissions are refused', {
      missing: input.barriers.map(state => state.barrier.change),
    })
  }
  if (input.hostRun.phase === 'retired') return fail('host-run-retired', 'the host run is retired')
  if (input.hostRun.phase === 'draining' || input.hostRun.phase === 'uncertain') {
    return fail('closing-required', 'the host run is not open for new admissions')
  }
  if (input.hostRun.phase !== 'held' && input.hostRun.phase !== 'admitted') {
    return fail('closing-required', 'the host run is not open for new admissions')
  }
  if (input.hostRun.bindingDigest === null) {
    return fail('registration-required', 'the host run has no committed binding')
  }
  if (input.hostRun.lastGen !== input.gen) {
    return fail('registration-required', 'the host run was not registered in the current Authority generation')
  }
  if (input.runtime.run !== origin.hostRun) {
    return fail('session-stale', 'the invocation host run does not match its registered runtime')
  }
  const writeIntent = !READ_ONLY_CALL_KINDS.includes(invocation.kind)
  const aggregates = [...input.aggregates].sort((left, right) => left.membership.position - right.membership.position)
  const rowByMember = new Map<Id, ClassifiedRoot>()
  for (const row of input.classified) rowByMember.set(row.id, row)
  const rights: { target: Relative; access: 'read' | 'write' }[] = []
  const missing: string[] = []
  for (const target of invocation.targets) {
    const row = rowByMember.get(target.member)
    const aggregate = aggregates.find(candidate => candidate.membership.memberId === target.member)
    if (row === undefined || aggregate === undefined) {
      missing.push(target.member)
      continue
    }
    if (row.state !== 'available') {
      missing.push(target.member)
      continue
    }
    if (writeIntent) {
      if (aggregate.grant.access === 'read-only') {
        missing.push(target.member)
        continue
      }
      const memberKey = grantKeyId(key, target.member)
      const current = input.state.currentTerm.get(memberKey)
      const restoredIncarnation = input.state.restored.get(memberKey)
      const currentAndMatching = current !== undefined && current.incarnation === aggregate.grant.incarnation
      const restoredMatching = restoredIncarnation !== undefined && restoredIncarnation === aggregate.grant.incarnation
      if (!currentAndMatching && !restoredMatching) {
        missing.push(target.member)
        continue
      }
      rights.push({ target: { member: target.member, components: [...target.components] }, access: 'write' })
    } else {
      rights.push({ target: { member: target.member, components: [...target.components] }, access: 'read' })
    }
  }
  if (missing.length > 0) {
    const needsRestore = writeIntent && input.invocation.targets.some(target => {
      const memberKey = grantKeyId(key, target.member)
      const current = input.state.currentTerm.get(memberKey)
      const aggregate = aggregates.find(candidate => candidate.membership.memberId === target.member)
      const restored = input.state.restored.get(memberKey)
      if (aggregate === undefined || aggregate.grant.access === 'read-only') return false
      return !(current !== undefined && current.incarnation === aggregate.grant.incarnation)
        && !(restored !== undefined && restored === aggregate.grant.incarnation)
    })
    if (needsRestore) {
      return fail('restore-required', 'writing an additional root requires a confirmed restore after takeover', { missing })
    }
    return fail('admission-denied', 'one or more invocation targets cannot be admitted', { missing })
  }
  const deny: Hash[] = []
  const rows: AdmissionRow[] = []
  for (const row of [...input.classified].sort((left, right) => left.position - right.position)) {
    const aggregate = aggregates.find(candidate => candidate.membership.memberId === row.id)
    if (aggregate !== undefined) {
      rows.push({
        member: row.id,
        access: aggregate.grant.access,
        state: row.state,
        ...(row.reason === undefined ? {} : { reason: row.reason }),
        incarnation: aggregate.grant.incarnation,
        grantEpoch: aggregate.grant.grantEpoch,
        availabilityEpoch: aggregate.grant.availabilityEpoch,
        canonical: aggregate.grant.canonical,
      })
    }
    if (row.state !== 'available' && reservedRootBoundary(row) !== undefined) {
      deny.push(denyBoundaryDigest(row))
    }
  }
  const stamps: Stamp[] = []
  const incarnations = aggregates.map(aggregate => aggregate.grant.incarnation)
  const relevantDomains: Array<{ run: HostRunRecord; domain: AdmissionDomain }> = []
  for (const run of input.hostRuns) {
    if (run.phase === 'retired') continue
    for (const domain of run.domains) {
      if (keyEquals(domain.key, key)) relevantDomains.push({ run, domain })
    }
  }
  relevantDomains.sort((left, right) => {
    if (left.run.run !== right.run.run) return left.run.run < right.run.run ? -1 : 1
    if (left.domain.scope !== right.domain.scope) return left.domain.scope < right.domain.scope ? -1 : 1
    return left.domain.version < right.domain.version ? -1 : left.domain.version > right.domain.version ? 1 : 0
  })
  for (const { run, domain } of relevantDomains) {
    const runtime = input.declaredRuntimes.get(run.run)
    stamps.push({
      hostRun: run.run,
      composition: runtime?.composition ?? ZERO_HASH,
      compositionEpoch: runtime?.compositionEpoch ?? ZERO_U64,
      capabilityEpoch: runtime?.capabilityEpoch ?? ZERO_U64,
      registration: domain.version,
      gen: input.gen,
      rev: input.meta.rev,
      incarnations,
    })
  }
  if (!relevantDomains.some(({ run, domain }) => run.run === input.hostRun.run && useCovers(domain.use, 'grant'))) {
    return fail('registration-required', 'the Host has no active grant domain for this workspace')
  }
  const snapshotInput: AdmissionSnapshotInput = {
    invocation,
    origin,
    key,
    mode: input.runtime.mode,
    capabilities: input.runtime.capabilities,
    stamps,
    rows,
    rights,
    deny,
    gen: input.gen,
    rev: input.meta.rev,
  }
  return ok({
    call: invocation.call,
    stamps,
    snapshot: admissionSnapshotDigest(snapshotInput),
    rights,
    deny,
  })
}

/**
 * Compute the Store transaction writes for a held-to-admitted transition.
 * @param run existing host-run row in held phase.
 * @returns the admitted row to store.
 */
export function admittedHostRun(run: HostRunRecord): HostRunRecord {
  return { ...run, phase: 'admitted' }
}

/** Read the host run for a connection from one Store transaction. */
export function readHostRun(tx: RegistryTransaction, run: Id): HostRunRecord | null {
  return tx.readHostRun(run)
}
