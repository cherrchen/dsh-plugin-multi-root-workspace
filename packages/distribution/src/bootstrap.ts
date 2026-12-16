/**
 * S6-2 Authority composition root.
 *
 * Wires the real SQLite Store, platform kernel lease / protected layout /
 * physical identity, authenticated IPC transport and the Owner/Follower
 * implementations into one `AuthorityControlFacade`. Owner self-use and
 * Followers share the same business entry; only the Owner path opens the
 * Store database. This module is the S6-2 integration surface, not the future
 * production DSH host entry (S6-4).
 *
 * @module @dsh-plugin-multi-root-workspace/distribution/bootstrap
 */

import { randomUUID } from 'node:crypto'
import type {
  AuthorityControlFacade,
  AuthorityStore,
  BoundSelection,
  Budget,
  Hash,
  Id,
  Opaque,
  PlanExecution,
  Profile,
  Result,
  RootEdit,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, LocalReferenceTable, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Platform, ProtectedBoundary, WorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { createAuthorityFollower } from '@dsh-plugin-multi-root-workspace/authority/follower'
import { createAuthorityOwner } from '@dsh-plugin-multi-root-workspace/authority/owner'
import { createNativeTransport } from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import {
  createPhysicalIdentity,
  createPlatformLeaseProvider,
  PLATFORM_ERROR_CODES,
  prepareProtectedStore,
  protectedStorePaths,
  type ProtectedStorePaths,
} from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { openSqliteStore } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'

/** Host-local reference tables shared by the management plane and the Authority. */
export type AuthorityReferences = {
  readonly candidates: LocalReferenceTable<string>
  readonly edits: LocalReferenceTable<RootEdit>
  readonly selections: LocalReferenceTable<BoundSelection>
}

/** Create empty Host-local reference tables for one Authority host. */
export function createAuthorityReferences(): AuthorityReferences {
  return {
    candidates: new LocalReferenceTable<string>(),
    edits: new LocalReferenceTable<RootEdit>(),
    selections: new LocalReferenceTable<BoundSelection>(),
  }
}

/** Inputs for starting one Authority host (Owner or Follower). */
export type AuthorityHostOptions = {
  readonly profileOperation?: Parameters<typeof createAuthorityOwner>[0]['profileOperation']
  readonly migrationSource?: Parameters<typeof createAuthorityOwner>[0]['migrationSource']
  readonly profile: Profile
  /** Protected root directory that owns the store layout. */
  readonly root: string
  /** Private directory holding the Authority endpoint. */
  readonly endpointDirectory: string
  readonly budget: Budget
  readonly platform?: Platform
  readonly references?: AuthorityReferences
  /** Non-strict local test mode; never enable for a support claim in production. */
  readonly allowRestricted?: boolean
  /** Raw installation key bytes; when omitted the protected install key file is used. */
  readonly installKey?: Uint8Array
  readonly artifact?: Hash
  readonly activation?: U64
  readonly install?: Hash
  readonly health?: Hash
  readonly now?: () => number
  readonly newId?: () => Id
  readonly protectedPaths?: readonly ProtectedBoundary[]
  readonly maxAdditionalRoots?: number
  readonly planTtlMs?: number
}

/** One running Authority host and its unified business entry. */
export type AuthorityHost = {
  readonly role: 'owner' | 'follower'
  readonly profile: Profile
  readonly facade: AuthorityControlFacade
  readonly generation: U64
  readonly references: AuthorityReferences
  dispose(): Promise<void>
}

type OwnerInstance = ReturnType<typeof createAuthorityOwner>
type FollowerInstance = ReturnType<typeof createAuthorityFollower>

type HostState = {
  owner: OwnerInstance | undefined
  follower: FollowerInstance | undefined
  generation: U64
}

const ZERO_U64 = '0' as U64

function hostPlatform(value: Platform | undefined): Platform {
  if (value !== undefined) return value
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'linux') return 'linux'
  if (process.platform === 'win32') return 'win32'
  return 'linux'
}

/**
 * Derive the protected layout locations without creating or writing anything.
 * @param root - protected root directory.
 * @param store - Store identity.
 * @returns the exact paths expected by the platform creation helper.
 */
export function authorityStorePaths(root: string, store: Profile['store']): ProtectedStorePaths {
  return protectedStorePaths({ root, store })
}

type PeerClaim = {
  readonly profile: Profile
  readonly binding: Hash
  readonly health: Hash
}

function verifyPeerBinding(
  store: AuthorityStore | undefined,
  ownerProfile: Profile,
  peer: PeerClaim,
): Result<true> {
  if (store === undefined) return fail('authority-unavailable', 'the Authority is not ready for attachments')
  if (peer.profile.store !== ownerProfile.store) {
    return fail('store-mismatch', 'the peer names a different Store')
  }
  const current = store.identity.binding(peer.profile.id)
  if (!current.ok) return current
  if (current.value === null) return fail('profile-mismatch', 'the peer Profile is not bound to this Store')
  const binding = current.value
  if (binding.store !== peer.profile.store) return fail('store-mismatch', 'the peer Profile binding names a different Store')
  if (binding.phase !== 'active') return fail('profile-mismatch', 'the peer Profile binding is not active')
  if (binding.epoch !== peer.profile.bindingEpoch) return fail('binding-stale', 'the peer Profile binding epoch is stale')
  if (binding.anchor !== peer.profile.anchor) return fail('profile-mismatch', 'the peer Profile anchor differs from the bound anchor')
  return ok(true)
}

function ensureOwnerBinding(store: AuthorityStore, profile: Profile): Result<true> {
  const current = store.identity.binding(profile.id)
  if (!current.ok) return current
  if (current.value === null) {
    const bound = store.identity.bind({
      profile: profile.id,
      locator: profile.anchor,
      anchor: profile.anchor,
      store: profile.store,
      epoch: profile.bindingEpoch,
      phase: 'active',
      sourceStore: null,
      operation: null,
    })
    return bound.ok ? ok(true) : bound
  }
  const binding = current.value
  if (binding.store !== profile.store) return fail('store-mismatch', 'the Profile is bound to a different Store')
  if (binding.epoch !== profile.bindingEpoch) return fail('binding-stale', 'the Profile binding epoch is stale')
  if (binding.anchor !== profile.anchor) return fail('profile-mismatch', 'the Profile anchor differs from the bound anchor')
  if (binding.phase !== 'active') return fail('profile-mismatch', 'the Profile binding is not active')
  return ok(true)
}

function disposeQuietly(task: () => Promise<void>): Promise<void> {
  return task().catch(() => undefined)
}

/**
 * Start one Authority host for a Profile: try to hold the Store kernel lease and
 * become Owner; when another live process holds it, attach as Follower through
 * the authenticated transport and the same `AuthorityControlFacade`.
 * @param options - Profile, storage root, endpoint directory and identity inputs.
 * @returns the started host, or a structured denial when neither role can start.
 */
export async function startAuthorityHost(options: AuthorityHostOptions): Promise<Result<AuthorityHost>> {
  const { profile } = options
  const platform = hostPlatform(options.platform)
  const references = options.references ?? createAuthorityReferences()
  const now = options.now ?? (() => Date.now())
  const newId = options.newId ?? (() => randomUUID() as Id)
  const artifact = options.artifact ?? sha256Hex('mrw-s6-2-artifact:' + profile.anchor)
  const install = options.install ?? sha256Hex('mrw-s6-2-install:' + profile.anchor)
  const activation = options.activation ?? ('1' as U64)
  const health = options.health ?? profile.anchor
  const state: HostState = { owner: undefined, follower: undefined, generation: ZERO_U64 }

  const stateView = (): { role: 'owner' | 'follower'; facade: AuthorityControlFacade } => {
    if (state.owner !== undefined) return { role: 'owner', facade: state.owner.facade }
    if (state.follower !== undefined) return { role: 'follower', facade: state.follower.facade }
    throw new Error('authority host is not started')
  }
  const host = (): AuthorityHost => ({
    get role() { return stateView().role },
    profile,
    get facade() { return stateView().facade },
    get generation() { return state.generation },
    references,
    dispose: async (): Promise<void> => {
      const owner = state.owner
      const follower = state.follower
      state.owner = undefined
      state.follower = undefined
      if (owner !== undefined) await disposeQuietly(() => owner.dispose())
      if (follower !== undefined) await disposeQuietly(() => follower.dispose())
    },
  })

  const prepared = await prepareProtectedStore({ root: options.root, store: profile.store, platform })
  if (!prepared.ok) return prepared
  const paths = prepared.value
  const leaseProvider = createPlatformLeaseProvider({ directory: paths.directory, store: profile.store, platform })
  const proofs = new LocalReferenceTable<PlanExecution>()
  const physical = createPhysicalIdentity({
    resolveCandidate: (reference: Opaque) => references.candidates.resolve(reference),
    platform,
  })
  let openedStore: AuthorityStore | undefined
  let listenGeneration: U64 = ZERO_U64
  const transport = createNativeTransport({
    store: profile.store,
    endpointDirectory: options.endpointDirectory,
    installKey: options.installKey ?? paths.installKey,
    generation: () => (state.owner !== undefined ? state.owner.generation : listenGeneration),
    bindingEpoch: () => profile.bindingEpoch,
    hostRun: () => profile.run,
    artifact,
    activation,
    install,
    verifyAttach: (peer) => verifyPeerBinding(openedStore, profile, peer),
    allowRestricted: options.allowRestricted === true,
    platform,
  })
  const openStore = async (resolveProof: (proof: Opaque) => PlanExecution | undefined): Promise<Result<AuthorityStore>> => {
    const opened = await openSqliteStore({
      store: profile.store,
      directory: paths.directory,
      identityDirectory: paths.identityDirectory,
      resolveProof,
      platform,
      id: newId,
    })
    if (!opened.ok) return opened
    const binding = ensureOwnerBinding(opened.value, profile)
    if (!binding.ok) {
      await disposeQuietly(() => opened.value.dispose())
      return binding
    }
    openedStore = opened.value
    return opened
  }
  const owner = createAuthorityOwner({
    ...(options.profileOperation ? { profileOperation: options.profileOperation } : {}),
    ...(options.migrationSource ? { migrationSource: options.migrationSource } : {}),
    profile,
    leaseProvider,
    openStore,
    proofs,
    transport,
    physical,
    candidates: references.candidates,
    edits: references.edits,
    selections: references.selections,
    now,
    newId,
    ...(options.maxAdditionalRoots === undefined ? {} : { maxAdditionalRoots: options.maxAdditionalRoots }),
    ...(options.protectedPaths === undefined ? {} : { protectedPaths: options.protectedPaths }),
    ...(options.planTtlMs === undefined ? {} : { planTtlMs: options.planTtlMs }),
    platform,
  })
  state.owner = owner
  const started = await owner.start(options.budget)
  if (started.ok) {
    state.generation = owner.generation
    listenGeneration = owner.generation
    return ok(host())
  }
  state.owner = undefined
  openedStore = undefined
  await disposeQuietly(() => owner.dispose())
  if (started.error.code !== 'registry-contended') return started

  // Another live process holds the Store lease: attach as Follower, never open the DB.
  const followerTransport = createNativeTransport({
    store: profile.store,
    endpointDirectory: options.endpointDirectory,
    installKey: options.installKey ?? paths.installKey,
    generation: () => ZERO_U64,
    bindingEpoch: () => profile.bindingEpoch,
    hostRun: () => profile.run,
    artifact,
    activation,
    install,
    allowRestricted: options.allowRestricted === true,
    platform,
  })
  const follower = createAuthorityFollower({
    profile,
    transport: followerTransport,
    health,
    now,
    newId,
    resolveCandidate: (reference: Opaque) => references.candidates.resolve(reference),
    resolveEdit: (reference: Opaque) => references.edits.resolve(reference),
    resolveSelection: (reference: Opaque) => references.selections.resolve(reference),
  })
  const connected = await follower.connect(options.budget)
  if (!connected.ok) {
    await disposeQuietly(() => follower.dispose())
    return connected
  }
  state.follower = follower
  state.generation = follower.generation
  return ok(host())
}

/** Re-export the composition error code set for callers that classify startup denials. */
export { PLATFORM_ERROR_CODES }

/** Convenience typing alias for a WorkspaceKey used by composition callers. */
export type { WorkspaceKey }
