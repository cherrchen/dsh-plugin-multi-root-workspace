/**
 * Takeover restore state and grant-epoch reconstruction.
 *
 * The frozen SQLite schema stores only the current grant incarnation. Grant
 * epochs, restore selections and prior-term rosters are reconstructed from the
 * commit log: each commit carries an execution document with the grant effects
 * it produced and, for restore plans, the canonical selection list. runtime
 * availability epochs never touch the database.
 */

import type { ClassifiedRoot } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  Change,
  CommitRecord,
  Hash,
  Id,
  Key,
  RegistryAggregate,
  RootAggregate,
  Result,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { CanonicalRestoreSelection, ExecutionGrantEffect, ParsedExecutionDocument } from './plans.ts'
import {
  addU64,
  asId,
  grantKeyId,
  parseExecutionDocument,
  selectionBoundaryOf,
  ZERO_U64,
} from './plans.ts'

/** Last persisted grant version coordinates for one member. */
export type MemberGrantState = {
  readonly key: Key
  readonly member: Id
  readonly incarnation: Id
  readonly grantEpoch: U64
  readonly availabilityEpoch: U64
}

/** One prior-generation grant that awaits a restore confirmation. */
export type RestoreRosterEntry = {
  readonly key: Key
  readonly member: Id
  readonly access: Access
  readonly incarnation: Id
  readonly canonical: string
  readonly grantEpoch: U64
}

/** Runtime availability tracking for one Owner term. */
export type AvailabilityState = 'available' | 'unavailable'

/** Mutable Owner-side reconstruction of grant epochs, restore rosters and availability. */
export type AuthorityState = {
  readonly gen: U64
  readonly persisted: Map<string, MemberGrantState>
  readonly currentTerm: Map<string, MemberGrantState>
  readonly restored: Map<string, Id>
  readonly pending: Map<string, RestoreRosterEntry>
  readonly availability: Map<string, U64>
  readonly observed: Map<string, AvailabilityState>
}

/** Same incarnation check for write admission and the private display. */
export function requiresWriteRestore(state: AuthorityState, key: Key, member: Id, grant: RootAggregate['grant']): boolean {
  const id = grantKeyId(key, member)
  return grant.access !== 'read-only' && state.currentTerm.get(id)?.incarnation !== grant.incarnation &&
    state.restored.get(id) !== grant.incarnation
}

function effectToState(effect: ExecutionGrantEffect, fallback: U64): MemberGrantState {
  return {
    key: effect.key,
    member: effect.member,
    incarnation: effect.incarnation,
    grantEpoch: effect.grantEpoch,
    availabilityEpoch: effect.availabilityEpoch ?? fallback,
  }
}

/**
 * Rebuild grant epochs, current-term grants, restored members, pending restore
 * roster and initial availability from the durable commit log and snapshot.
 * @param input commits ordered by revision, current generation, snapshot aggregates and the recovered generation.
 * @returns the initialized Authority state.
 */
export function createAuthorityState(input: {
  commits: readonly CommitRecord[]
  gen: U64
  aggregates: readonly RegistryAggregate[]
  recoveredGen: U64
}): Result<AuthorityState> {
  const persisted = new Map<string, MemberGrantState>()
  const currentTerm = new Map<string, MemberGrantState>()
  const restored = new Map<string, Id>()
  const commits = [...input.commits].sort((left, right) => {
    const a = BigInt(left.rev)
    const b = BigInt(right.rev)
    return a < b ? -1 : a > b ? 1 : 0
  })
  for (const commit of commits) {
    const doc = parseExecutionDocument(commit.planCanonical)
    if (!doc.ok) return doc
    const selectionMembers = new Set<string>()
    if (commit.kind === 'restore' && doc.value.selection !== undefined) {
      for (const selected of doc.value.selection.members) selectionMembers.add(selected.member)
    }
    for (const effect of doc.value.effects.grants) {
      const memberKey = grantKeyId(effect.key, effect.member)
      const fallback = persisted.get(memberKey)?.availabilityEpoch ?? ZERO_U64
      const state = effectToState(effect, fallback)
      persisted.set(memberKey, state)
      if (commit.gen === input.gen) {
        currentTerm.set(memberKey, state)
        if (commit.kind === 'restore' && selectionMembers.has(effect.member)) {
          restored.set(memberKey, effect.incarnation)
        }
      }
    }
  }
  const pending = new Map<string, RestoreRosterEntry>()
  const availability = new Map<string, U64>()
  for (const aggregate of input.aggregates) {
    const { key, memberId } = aggregate.aggregate.membership
    const grant = aggregate.aggregate.grant
    const memberKey = grantKeyId(key, memberId)
    const persistedState = persisted.get(memberKey)
    const current = currentTerm.get(memberKey)
    if (current === undefined || current.incarnation !== grant.incarnation) {
      pending.set(memberKey, {
        key,
        member: memberId,
        access: grant.access,
        incarnation: grant.incarnation,
        canonical: grant.canonical,
        grantEpoch: persistedState !== undefined && persistedState.incarnation === grant.incarnation
          ? persistedState.grantEpoch
          : '1' as U64,
      })
    }
    let epoch = persistedState === undefined ? ZERO_U64 : persistedState.availabilityEpoch
    if (BigInt(input.recoveredGen) > 1n) {
      const bumped = addU64(epoch, 1n)
      if (!bumped.ok) return bumped
      epoch = bumped.value
    }
    availability.set(memberKey, epoch)
  }
  return ok({
    gen: input.gen,
    persisted,
    currentTerm,
    restored,
    pending,
    availability,
    observed: new Map<string, AvailabilityState>(),
  })
}

/**
 * Compose stored aggregates with reconstructed grant epochs and runtime availability.
 * @param aggregates raw snapshot aggregates.
 * @param state current Authority state.
 * @returns aggregate copies carrying the effective grant epochs.
 */
export function decorateAggregates(
  aggregates: readonly RegistryAggregate[],
  state: AuthorityState,
): readonly RegistryAggregate[] {
  return aggregates.map(aggregate => {
    const { key, memberId } = aggregate.aggregate.membership
    const grant = aggregate.aggregate.grant
    const memberKey = grantKeyId(key, memberId)
    const persisted = state.persisted.get(memberKey)
    const grantEpoch = persisted !== undefined && persisted.incarnation === grant.incarnation
      ? persisted.grantEpoch
      : '1' as U64
    const availabilityEpoch = state.availability.get(memberKey) ?? ZERO_U64
    return {
      ...aggregate,
      aggregate: {
        ...aggregate.aggregate,
        grant: { ...grant, grantEpoch, availabilityEpoch },
      },
    }
  })
}

/**
 * Record the effects of one committed plan inside the Owner's reconstruction.
 * @param state mutable Authority state.
 * @param commit committed generation, change kind, plan key/member target and execution document.
 */
export function recordCommitEffects(state: AuthorityState, input: {
  gen: U64
  kind: Change['kind']
  document: ParsedExecutionDocument
}): void {
  const { document } = input
  if (input.kind === 'remove' || input.kind === 'revoke') {
    const target = asId(document.target)
    const memberKey = grantKeyId(document.key, target)
    state.pending.delete(memberKey)
    state.currentTerm.delete(memberKey)
    state.restored.delete(memberKey)
    state.persisted.delete(memberKey)
    state.observed.delete(memberKey)
    return
  }
  const selectionMembers = new Set<string>()
  if (input.kind === 'restore' && document.selection !== undefined) {
    for (const selected of document.selection.members) selectionMembers.add(selected.member)
  }
  for (const effect of document.effects.grants) {
    const memberKey = grantKeyId(effect.key, effect.member)
    const fallback = state.availability.get(memberKey) ?? ZERO_U64
    const next = effectToState(effect, fallback)
    state.persisted.set(memberKey, next)
    state.pending.delete(memberKey)
    state.availability.set(memberKey, next.availabilityEpoch)
    if (input.gen === state.gen) {
      state.currentTerm.set(memberKey, next)
      if (input.kind === 'restore' && selectionMembers.has(effect.member)) {
        state.restored.set(memberKey, effect.incarnation)
      }
    }
    if (input.kind === 'add' || input.kind === 'access' || input.kind === 'restore') {
      state.observed.delete(memberKey)
    }
  }
}

/**
 * Record one refresh observation and bump the member's availability epoch when
 * its availability class changed since the previous observation.
 * @param state mutable Authority state.
 * @param key workspace key.
 * @param member member id.
 * @param available whether the member is currently available.
 * @returns the effective availability epoch after the observation.
 */
export function noteAvailability(state: AuthorityState, key: Key, member: Id, available: boolean): U64 {
  const memberKey = grantKeyId(key, member)
  const nextClass: AvailabilityState = available ? 'available' : 'unavailable'
  const previousClass = state.observed.get(memberKey)
  let epoch = state.availability.get(memberKey) ?? ZERO_U64
  if (previousClass !== undefined && previousClass !== nextClass) {
    const bumped = addU64(epoch, 1n)
    if (bumped.ok) epoch = bumped.value
  }
  state.observed.set(memberKey, nextClass)
  state.availability.set(memberKey, epoch)
  return epoch
}

/**
 * Bump the availability epoch of one member for a restore effect.
 * @param state mutable Authority state.
 * @param key workspace key.
 * @param member member id.
 * @returns the bumped availability epoch.
 */
export function bumpAvailability(state: AuthorityState, key: Key, member: Id): U64 {
  const memberKey = grantKeyId(key, member)
  const current = state.availability.get(memberKey) ?? ZERO_U64
  const bumped = addU64(current, 1n)
  const epoch = bumped.ok ? bumped.value : current
  state.availability.set(memberKey, epoch)
  state.observed.delete(memberKey)
  return epoch
}

/** One validated restore target selected by a canonical restore plan. */
export type RestoreTarget = {
  readonly member: Id
  readonly access: Access
  readonly aggregate: RootAggregate
  readonly entry: RestoreRosterEntry
}

/**
 * Validate a canonical restore selection against the pending roster and current
 * classification. Revoked, changed, unavailable or unknown targets are refused
 * with `revive-target-changed` and no grant is produced.
 * @param input state, workspace key, canonical selection, snapshot aggregates and classified rows.
 * @returns the selected restore targets in canonical order.
 */
export function validateRestoreSelection(input: {
  state: AuthorityState
  key: Key
  selection: CanonicalRestoreSelection
  aggregates: readonly RootAggregate[]
  classified: readonly ClassifiedRoot[]
}): Result<readonly RestoreTarget[]> {
  const targets: RestoreTarget[] = []
  const missing: string[] = []
  for (const item of input.selection.members) {
    const memberKey = grantKeyId(input.key, item.member)
    const entry = input.state.pending.get(memberKey)
    if (entry === undefined) {
      missing.push(item.member)
      continue
    }
    const aggregate = input.aggregates.find(candidate => candidate.membership.memberId === item.member)
    if (aggregate === undefined) {
      missing.push(item.member)
      continue
    }
    const grant = aggregate.grant
    if (entry.incarnation !== grant.incarnation || entry.access !== item.access
      || grant.access !== item.access || entry.canonical !== grant.canonical) {
      missing.push(item.member)
      continue
    }
    const row = input.classified.find(candidate => candidate.id === item.member)
    if (row === undefined || row.state !== 'available') {
      missing.push(item.member)
      continue
    }
    targets.push({ member: item.member, access: item.access, aggregate, entry })
  }
  if (missing.length > 0) {
    return fail(
      'revive-target-changed',
      'the restore selection no longer matches the pending grants: ' + missing.join(', '),
      { missing },
    )
  }
  return ok(targets)
}

/**
 * Validate that a restore selection names only members still awaiting restore,
 * ignoring live availability (used for early proposal checks and drift checks).
 * @param state current Authority state.
 * @param key workspace key.
 * @param selection canonical restore selection.
 * @returns the pending entries in canonical order, or `revive-target-changed`.
 */
export function pendingRestoreEntries(
  state: AuthorityState,
  key: Key,
  selection: CanonicalRestoreSelection,
): Result<readonly RestoreRosterEntry[]> {
  const entries: RestoreRosterEntry[] = []
  const missing: string[] = []
  for (const item of selection.members) {
    const entry = state.pending.get(grantKeyId(key, item.member))
    if (entry === undefined || entry.access !== item.access) {
      missing.push(item.member)
      continue
    }
    entries.push(entry)
  }
  if (missing.length > 0) {
    return fail(
      'revive-target-changed',
      'the restore selection names members that are not awaiting restore: ' + missing.join(', '),
      { missing },
    )
  }
  return ok(entries)
}

/**
 * Digest of the canonical selection boundary carried by a restore plan.
 * @param selection canonical restore selection.
 * @returns lowercase SHA-256 boundary digest.
 */
export function restoreBoundary(selection: CanonicalRestoreSelection): Hash {
  return selectionBoundaryOf(selection)
}

/**
 * Verify that a restore selection is already in canonical order.
 * @param selection canonical restore selection.
 * @returns `true` when members are sorted by id without duplicates.
 */
export function isCanonicalSelectionOrder(selection: CanonicalRestoreSelection): boolean {
  let previous: string | undefined
  for (const item of selection.members) {
    if (previous !== undefined && !(previous < item.member)) return false
    previous = item.member
  }
  return true
}
