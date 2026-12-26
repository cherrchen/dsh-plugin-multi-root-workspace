/**
 * `MultiRootRegistry`: the durable answer to "which directories are extra
 * writable roots of this workspace".
 *
 * It is the M3 data source the M2 providers were already written against: the
 * registry owns the records, validates every mutation, re-validates everything
 * it reads back, and feeds the ONE place enforcement resolves from
 * (`ctx.multiRootScope`). Neither provider learns that a registry exists —
 * `setAdditionalRoots()` stays the scope's only write port.
 *
 * Five deliberate properties:
 *
 * - **Only usable roots are granted.** A registered directory that is absent
 *   right now stays registered and is reported as `missing`, but is withheld
 *   from the scope: handing a nonexistent root to bwrap or Landlock would fail
 *   the confined command instead of merely not granting it. A registration
 *   whose path now resolves to a DIFFERENT directory is `redirected` and is
 *   withheld for the same reason it was never granted: re-resolving a path is
 *   not re-authorizing it (see `src/scope.ts`).
 * - **Nothing is deleted on the operator's behalf.** A record that violates a
 *   rule is reported as `invalid` and excluded from the scope; it disappears
 *   only when the operator removes it (or when the store is repaired). Storage
 *   that cannot be parsed at all is backed up and skipped by the domain layer,
 *   with a warning.
 * - **Mutations and fs admissions are serialized store-wide.** Every mutation
 *   runs its whole read → validate → persist sequence inside the store queue. The
 *   storage domain serializes individual `put()`/`delete()` calls, which is not
 *   enough: two concurrent `add()` calls would both read the same snapshot and
 *   the later write would drop the earlier one, and a removal racing an add
 *   could write a deleted record back.
 * - **Reads re-check, but never write.** {@link MultiRootRegistry.refresh} is
 *   the one revalidation entry point the command and the panel both call: it
 *   re-stats and re-canonicalizes every record, republishes the scope, and
 *   leaves storage untouched — a read must not rewrite the store, and a
 *   read-only refresh must not resurrect anything.
 * - **One process is the Registry Authority.** The JSON backend is
 *   memory-authoritative after open, so two DSH processes sharing a storage
 *   root cannot each keep a live domain snapshot. A store-wide kernel lease
 *   (ADR-0007) elects one authority; a contended process publishes an empty
 *   scope marked `authority: 'unavailable'` — under which Full-access is
 *   limited to primary-root-only writes — rejects mutations, and retries the lease
 *   from {@link MultiRootRegistry.refresh}.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/registry
 */

import { migrateRootSkills, validateAliasId } from './skills/metadata.ts'
import {
  DEFAULT_MAX_ADDITIONAL_ROOTS,
  MAX_ADDITIONAL_ROOTS,
  MAX_ALIAS_LENGTH,
  normalizeRootAlias,
  parseBackgroundRecovery,
  parseRootLimit,
  validateAccessValue,
  validateRootSkillsEnabled,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { activateInstalledAuthority, disposeInstalledAuthority, installedAuthority } from './production/installed-authority.ts'
import { legacyWriterBlocked } from './production/legacy-source.ts'
import { stageInheritedAuthority } from './production/launcher.ts'
import { openAuthorityStorage } from './compat/authority-storage.ts'
import { storeIdentity } from './authority/native.ts'
import { AuthorityClient, AuthorityServer, snapshotSchema, parseArguments, type Method, type Snapshot } from './authority/protocol.ts'
import { isAbsolute } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { policyOriginRoot } from './compat/session-directory.ts'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { defineDomain, domainTable, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import type {} from './compat.ts'
import { domainZod, type DomainValueSchema } from './compat/storage-zod.ts'
import type {} from './providers.ts'
import { RecoveryScheduler } from './authority/recovery.ts'
import { RegistryAuthorityLease, RegistryLeaseContendedError } from './registry-lease.ts'
import { freezeOperationScope, runRegistryOperation, runPrimaryOperation } from './registry-operation.ts'
import type { RegistryOperation, RegistryOperationKind } from './registry-operation.ts'
import { RemoteAdmissionError, type RemoteOperation, type RemoteOperationIdentity, type RemoteOperationRequest, type RemoteStatus } from './remote/contract.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { effectiveRootAccess } from './contract.ts'
import type { LocalDestinationAuthority } from './remote/local-sink.ts'
import { inspectSshProfile } from './compat/ssh-profile.ts'
import { RemoteControlPlane, type RemoteConfig } from './remote/plane.ts'
import { loadWindowsBridgeDeployments } from './remote/personal/windows-bridge-deployment.ts'
import { enumerateWslDistributions } from './remote/initiator/wsl-runtime.ts'
import { WindowsScanTokens } from './remote/personal/windows-management-environments.ts'
import type { loadDeploymentManifest } from './remote/manifest.ts'
import { parseRemoteArguments, REMOTE_MUTATION_BUDGET_MS, remoteAdmitSchema, remoteSnapshotSchema, type RemoteMethod } from './remote/protocol.ts'
import type { AdmittedLocalRoot, RemoteEndpointRef, RemoteSnapshotReply } from './remote/contract.ts'
import {
  additionalRootId,
  canonicalRoot,
  classifyStoredRoots,
  expandRootInput,
  isWindowsNetworkOrDevicePath,
  markProtectedPaths,
  primaryKey,
  protectedOverlap,
  removeStatusAt,
  reservedRootBoundary,
  resolveRootIndex,
  RootValidationError,
  samePath,
  singleGrantOf,
  validateRootCandidate,
  type AdditionalRootId,
  type ProtectedPath,
  type ProtectedPathKind,
  type RegisteredRoot,
  type RootAccess,
  type RootRef,
  type RootStatus,
} from './roots.ts'
// Type-only: publishes the `ctx.multiRootScope` augmentation. The scope service
// is injected, never constructed here.
import type {} from './scope.ts'
import { WorktreeError } from './worktrees/errors.ts'
import { lstatEntry, SafeIoError } from './worktrees/fs-safe.ts'
import { verifyPromptExpected, verifyWorkspaceActive } from './worktrees/owner.ts'
import {
  mergeSnoozeRecords,
  parseSidecarSnoozes,
  readSidecar,
  writeSidecar,
  emptySidecar,
  type IgnoredCandidate,
  type WorktreeMapping,
  type WorktreeSidecarDocument,
  type WorktreeSnooze,
} from './worktrees/sidecar.ts'
import type { PromptExpected } from './worktrees/types.ts'

/** Operator/test capability diagnostics; never bypasses peer authentication. */
export { nativeHostAvailability } from './authority/native.ts'

/** The domain name; also the store file stem (`$DSH_HOME/storages/<name>.json`). */
export const DOMAIN_NAME = 'multi_root_workspace'

/**
 * Keep operator-visible diagnostics actionable without exposing the operator's
 * absolute home, store or endpoint paths in commands, panels or logs.
 */
function sanitizeDiagnosticText(value: string): string {
  return String(value)
    .replace(/(['"])((?:[A-Za-z]:[\\/]|\/)[^'"\r\n]*)\1/gu, '$1<path>$1')
    .replace(/(^|[\s(=])((?:[A-Za-z]:[\\/]|\/)[^\s)\]]+)/gu, '$1<path>')
}
/** The single table name inside the domain. */
export const TABLE_NAME = 'roots'
/** Longest accepted display alias. */
export { MAX_ALIAS_LENGTH }
/**
 * Operator-facing English for a contended lease. Host-side commands have no
 * locale; the panel also shows this string verbatim via `RootsView.unavailable`.
 */
export const REGISTRY_CONTENDED_MESSAGE
  = 'the root registry is owned by another DSH process; additional roots are not granted here. Close the other process, then retry.'
/**
 * Default cap on stored additional-root records per primary root. The bench
 * evidence for this default lives in `docs/reference/bench-root-scale-*.json`
 * (`pnpm bench:roots`): classification and argv widening stay flat far beyond
 * it, so the cap exists to bound the operator-facing list and the widened
 * profile size, not to protect the classifier.
 */
export { DEFAULT_MAX_ADDITIONAL_ROOTS }
/** Hard ceiling for `maxAdditionalRoots`: values above it are config-invalid. */
export const MAX_ADDITIONAL_ROOTS_CEILING = MAX_ADDITIONAL_ROOTS

/**
 * The recovery class of a `storage-failed` authority: `retryable` failures
 * (open/listen/acquire) may be re-attempted by `ensureAuthority`, while
 * `config` (a row the operator must fix) and `quarantine` (an unknown durable
 * outcome, isolated until restart) make the state terminal.
 */
export type StorageFailureRecovery = 'retryable' | 'config' | 'quarantine'

/** The recovery class a degraded authority belongs to (see {@link StorageFailureRecovery}). */
export type RecoveryClass = 'retryable' | 'config' | 'quarantine'

/** Operator-facing read-only picture of the registry authority and its recovery. */
export interface RegistryDiagnostics {
  readonly authorityState: RegistryAuthorityState
  readonly epoch: string | undefined
  readonly connectionFailure: string | undefined
  readonly recoveryClass: RecoveryClass | undefined
  readonly recovery: {
    readonly phase: 'idle' | 'waiting' | 'attempting' | 'disabled' | 'requires-restart'
    readonly attempts: number
    readonly nextRetryAt: number | undefined
    readonly pendingSync: number
  }
}

/**
 * Whether this process is the Registry Authority for the store-wide domain
 * medium. Contended and storage-failed are both fail-closed: the scope stays
 * empty, is marked `authority: 'unavailable'`, and mutations reject.
 */
export type RegistryAuthorityState =
  | { readonly kind: 'active' }
  | { readonly kind: 'contended' }
  | { readonly kind: 'follower'; readonly epoch: string }
  | { readonly kind: 'storage-failed'; readonly reason: string; readonly recovery: StorageFailureRecovery }
  | { readonly kind: 'config-invalid'; readonly reason: string }

/** A medium/lock binding error only a changed configuration can repair. */
class SharedConfigError extends Error {}

/**
 * Plugin configuration for the registry row. `leasePath` must sit beside the
 * JSON backend's domain document; the patch default is
 * `$DSH_HOME/storages/multi_root_workspace.lock`. A custom `storage-json.root`
 * must override this in lockstep (ADR-0007).
 */
export interface Config {
  /** Absolute path of the store-wide kernel lock file. */
  readonly leasePath?: string
  /**
   * Medium binding for the multi-Host authority service — REQUIRED since the
   * single-process mode was removed (ADR-0028). Absent or empty puts the
   * registry in the fail-closed `config-invalid` state: no lease, no domain,
   * no grants.
   */
  readonly sharedStorageRoot?: string
  /**
   * Cap on STORED additional-root records per primary root (every state
   * counts, including withheld and unusable ones, so the count is stable and
   * independent of the filesystem). Must be an integer in
   * 1..{@link MAX_ADDITIONAL_ROOTS_CEILING}; an invalid value puts the
   * registry in the fail-closed `config-invalid` state instead of throwing.
   * A store that already exceeds the limit keeps every record and grants
   * exactly what classification grants — only new adds are refused.
   */
  readonly maxAdditionalRoots?: number
  /**
   * Whether the registry retries a degraded authority in the background
   * (bounded backoff, `unref`ed). Defaults to `true`; `false` leaves
   * recovery to on-demand calls (refresh, the panel Retry button).
   */
  readonly backgroundRecovery?: boolean
  /**
   * Absolute directory the worktree sidecar writes to (ADR-0039 §5). Absent or
   * invalid keeps the sidecar memory-only with a warning: losing prompt
   * decisions and cleanup tracking never changes authorization.
   */
  readonly promptsRoot?: string
  /**
   * The remote-environments experiment (ADR-0030; off by default). Absent or
   * `enabled !== true` keeps the control plane `disabled` and everything
   * byte-identical to today; failures degrade only the remote side.
   */
  readonly remoteEnvironments?: RemoteConfig
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    multiRootRegistry: MultiRootRegistry
  }
}

/**
 * Stored shape of one root record.
 *
 * The access level is expressed by WHICH grant key is present, never by an
 * `access` field on the same `recordedPath` (ADR-0017):
 *
 * - `recordedPath` means `inherit` — the historical writable grant, which
 *   under B9 keeps following the session mode. Upgrading a legacy record to
 *   `inherit` changes nothing about its effective authority.
 * - `readOnlyRecordedPath` means `read-only`.
 * - `readWriteRecordedPath` means fixed `read-write` (B9).
 *
 * That split is what makes this single layout downgrade-safe at domain
 * version 1 (the JSON backend checks the version with strict equality, so a
 * bump would break both upgrade and downgrade):
 *
 * - an OLDER plugin version parses this record with a schema that strips
 *   unknown keys, so a read-only or fixed read-write record loses its grant
 *   field and arrives with NO `recordedPath`; the old classification reports
 *   it `invalid` and grants nothing — a downgrade can never escalate either
 *   restricted level into a write grant. A fixed read-write record must
 *   therefore NEVER also write `recordedPath`: an older plugin would see the
 *   legacy field and grant it as plain read-write;
 * - a record with `recordedPath` only is the writable grant it always was,
 *   so upgrading changes nothing for legacy records.
 */
type PersistedRoot = {
  id: string
  path: string
  /**
   * Absent only in records written before the field existed (or by hand),
   * and in non-inherit records. Such a record is reported `invalid` rather
   * than granted on a guess — see classifyStoredRoots.
   */
  recordedPath?: string | undefined
  readOnlyRecordedPath?: string | undefined
  readWriteRecordedPath?: string | undefined
  alias?: string | undefined
  aliasId?: unknown
  skillsEnabled?: unknown
  addedAt: string
}

/**
 * Stored shape of one primary root's records: the whole registration list.
 * The domain's `single` layout stores the entire unit as one document, so
 * keys stay opaque strings — which is exactly what lets the canonical
 * primary root itself be the key.
 */
export type PersistedPrimaryRoot = { roots: PersistedRoot[] }

/**
 * The durable-boundary validators. The builder is the zod module the
 * INSTALLED storage-domain resolves, not this package's own `zod` copy:
 * `domainTable` types `schema` as the `ZodType` of ITS resolved zod, and
 * since `0.2.1-alpha.3` upstream pins that copy at `4.4.3` exactly while
 * this package floats on `^4.6.2` for its wire validation. The two copies
 * brand incompatible types on either side of that upstream change, so the
 * schema is built where the boundary type comes from — see
 * `src/compat/storage-zod.ts`.
 */
const z = domainZod()

const persistedRoot: DomainValueSchema<PersistedRoot> = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  recordedPath: z.string().min(1).optional(),
  readOnlyRecordedPath: z.string().min(1).optional(),
  readWriteRecordedPath: z.string().min(1).optional(),
  alias: z.string().optional(),
  aliasId: z.unknown().optional(),
  skillsEnabled: z.unknown().optional(),
  addedAt: z.string().min(1),
})

const persistedPrimaryRoot: DomainValueSchema<PersistedPrimaryRoot> = z.object({
  roots: z.array(persistedRoot),
})

/**
 * The domain declaration: version 1, `single` layout, one `roots` table keyed
 * by the canonical primary root. Records that fail validation are backed up and
 * skipped rather than blocking the whole harness from starting (see
 * docs/decisions/ADR-0004).
 */
export const multiRootDomainSpec = defineDomain({
  name: DOMAIN_NAME,
  version: 1,
  invalidRecords: 'backup-and-skip',
  tables: { roots: domainTable<string, PersistedPrimaryRoot>(persistedPrimaryRoot) },
})

/** The advisory answer `probeAdd` gives discovery. */
export type ProbeAddResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** Parse the advisory answer a follower receives over IPC. */
function parseProbeAddResult(value: unknown): ProbeAddResult {
  if (typeof value !== 'object' || value === null || typeof (value as { ok?: unknown }).ok !== 'boolean') {
    throw new Error('registry answered probeAdd with an unreadable result')
  }
  const candidate = value as { ok: boolean; code?: unknown; message?: unknown }
  if (candidate.ok) return { ok: true }
  return {
    ok: false,
    code: typeof candidate.code === 'string' ? candidate.code : 'registry-error',
    message: typeof candidate.message === 'string' ? candidate.message : 'the registry refused the candidate',
  }
}


/** The owner-confirmed sidecar projection (ADR-0039 §5). */
export interface WorktreeSidecarView {
  readonly ignored: readonly IgnoredCandidate[]
  readonly worktreeRoots: readonly WorktreeMapping[]
  /** The still-persisted reminder delays (ADR-0039 §6.4). */
  readonly snoozes: readonly WorktreeSnooze[]
  readonly revision: number
  readonly epoch: string | undefined
  readonly registryRevision: number
  readonly available: boolean
}

/** One sidecar operation; only the owner ever writes the file. */
export type WorktreeSidecarOperation =
  | { readonly op: 'read' }
  | { readonly op: 'ignore'; readonly key: string; readonly kind: 'worktree' | 'main-checkout'; readonly path: string }
  | { readonly op: 'reset' }
  | { readonly op: 'reconcile' }
  | { readonly op: 'snooze'; readonly snooze: WorktreeSnooze }

/** Registration request from a confirmed worktree prompt. */
export interface AddNewRootOptions {
  readonly path: string
  /** The grant to record; defaults to `inherit` (ADR-0039 第二十二次修订). */
  readonly access?: RootAccess
  readonly expected: PromptExpected
  /** B-only tracking facts; A roots never receive a cleanup mapping. */
  readonly track?: { readonly adminId: string; readonly common: string }
}

/** The new record a confirmed prompt produced. */
export interface AddedRoot {
  readonly id: string
  readonly path: string
  readonly addedAt: string
  readonly registryEpoch: string
  readonly registryRevision: number
}

/** Cleanup request for one tracked B root. */
export interface DeletedWorktreeOptions {
  readonly rootId: string
  readonly expectedPath: string
  readonly expectedAddedAt: string
}

/** One owner-complete Registry snapshot; only this envelope may drive pruning. */
export interface RegistrySnapshotView {
  readonly roots: readonly RootStatus[]
  readonly available: boolean
  readonly epoch: string
  readonly revision: number
}

/** One owner verdict for cleanup. */
export interface DeletedWorktreeResult {
  readonly removed: true
}

/** Registration request for one new additional root. */
export interface AddRootInput {
  /** The directory, as typed by the operator (a leading `~` is expanded). */
  readonly path: string
  /** Optional display alias. */
  readonly alias?: string
  /**
   * The write authority to register; defaults to `inherit` (the historical
   * session-following grant). On a REVIVE the existing record keeps its
   * access unless this field is given explicitly.
   */
  readonly access?: RootAccess
}

/** The registry service: `ctx.multiRootRegistry`. */
export class MultiRootRegistry extends Service {
  // `multiRootCompat` is the compatibility gate, not a collaborator: this
  // service is what decides which directories become writable roots, so it must
  // not run on a release the contract has not verified (see src/compat.ts).
  // `multiRootProviders` is the provider-conflict gate: with a foreign `ctx.fs`
  // or `ctx.sandbox` it never starts, so this registry stays unmounted and the
  // scope keeps granting nothing (see src/providers.ts).
  static inject = ['multiRootCompat', 'multiRootProviders', 'storage', 'multiRootScope']

  /** Absolute lock path; absent means the row was composed without `leasePath`. */
  private readonly leasePath: string | undefined
  private readonly sharedStorageRoot: string | undefined
  private readonly authorityStorageContext: Context
  private medium: ReturnType<typeof storeIdentity> | undefined
  private server: AuthorityServer | undefined
  private client: AuthorityClient | undefined
  private connectionFailure: string | undefined
  private connectionGeneration = 0
  /** Local cancel of the in-flight handshake; teardown must not wait out hello. */
  private connectionAbort: AbortController | undefined
  private remoteProjectionReady = false
  private readonly remoteRevisions = new Map<string, number>()
  /** The remote control plane (G1a): manifest, remote domain, remote-2 channel. */
  private readonly remotePlane: RemoteControlPlane
  /** Host-local scan tokens survive Cordis request proxies, never a Registry replacement. */
  readonly windowsScanTokens = new WindowsScanTokens()
  /**
   * Primary roots whose projection must still be synced after a follower
   * reconnect — populated from the tracked cache keys at adoption, removed as
   * each `applySnapshot` lands. Recovery completes only when it empties.
   */
  private pendingSync = new Set<string>()
  /** Bounded background retry for degraded authority states (ADR-0026 R1). */
  private readonly recovery: RecoveryScheduler
  private readonly operationProof = Object.freeze({})
  /** Whether this process currently owns the store. */
  private authorityState: RegistryAuthorityState = { kind: 'contended' }
  /** Held kernel lease; present once acquire succeeded, including after a failed open. */
  private lease: RegistryAuthorityLease | undefined
  /** Open domain handle; present only while {@link authority} is `active`. */
  private domain: { close(): Promise<void> } | undefined
  /** The last failed `openDomain` reason; a repeat failure is not re-logged. */
  private lastOpenFailure: string | undefined
  /** The open table; present once this process is the authority. */
  private table: KvTable<string, PersistedPrimaryRoot> | undefined
  /** Last classified status list per canonical primary root. */
  private readonly cache = new Map<string, readonly RootStatus[]>()
  /** Signature of the last published grant per key, so a no-op refresh stays a no-op. */
  private readonly published = new Map<string, string>()
  /** Pending store-ordered work, grouped by primary for teardown accounting. */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** Admissions and mutations share one order, including across primary roots. */
  private operationChain: Promise<void> = Promise.resolve()
  private operationEpoch: string | undefined
  private operationRevision = 0
  /** Store-wide queue for lease acquire / open / release. */
  private authorityChain: Promise<unknown> = Promise.resolve()
  /** Change listeners, keyed by their own disposer identity. */
  private readonly listeners = new Set<(primaryRoot: string) => void>()
  /** True after a contended-lease warning has been emitted, so refresh does not spam. */
  private loggedContended = false
  /** True once the fiber disposer has run: no further acquisition may happen. */
  private disposed = false
  /** The validated per-primary-root cap (the default when the row omits it). */
  private readonly maxRoots: number
  /** Validated sidecar directory, or undefined when the row did not supply one. */
  private readonly promptsRoot: string | undefined
  /** Sidecar documents already read/written by this owner. */
  private readonly sidecarMemory = new Map<string, WorktreeSidecarDocument>()
  /** Keys whose sidecar is corrupt or unwritable: memory-only from then on. */
  private readonly sidecarMemoryOnly = new Set<string>()
  /** Keys already warned about, so a broken sidecar logs once. */
  private readonly sidecarWarned = new Set<string>()
  /** The live worktree switch, published by the worktree row (owner-side gate). */
  private worktreeGate: (() => boolean) | undefined
  /** Keys already warned about a historical over-limit store (one warning each). */
  private readonly warnedOverLimit = new Set<string>()
  /**
   * The canonical value each protected boundary resolved to the FIRST time it
   * could be computed, keyed by boundary kind. Never re-pinned: a later
   * rename or symlink swap of the DSH home (or of the lease directory) must
   * not drop the boundary the registration rules were enforced under.
   */
  private readonly pinnedProtectedPaths = new Map<ProtectedPathKind, string>()

  /**
   * @param ctx - the host context; `storage` and `multiRootScope` are injected.
   * @param config - the patch row's `sharedStorageRoot`, `leasePath`, and `maxAdditionalRoots`.
   */
  constructor(ctx: Context, config: Config = {}, internals: { loadRemoteManifest?: typeof loadDeploymentManifest; wslInitiatorFactory?: typeof import('./remote/initiator/wsl-bridge-runtime.ts').createWslInitiator; windowsOpenSshFactory?: typeof import('./remote/initiator/windows-openssh-runtime.ts').createWindowsOpenSshInitiator; listWslDistributions?: () => Promise<readonly string[]>; wslBridgeInitializer?: typeof import('./remote/initiator/wsl-deployment.ts').initializeWslBridge } = {}) {
    stageInheritedAuthority(ctx)
    super(ctx, 'multiRootRegistry')
    this.authorityStorageContext = ctx
    this.leasePath = config.leasePath
    this.sharedStorageRoot = config.sharedStorageRoot
    this.promptsRoot = typeof config.promptsRoot === 'string' && isAbsolute(config.promptsRoot) && config.promptsRoot !== ''
      ? config.promptsRoot
      : undefined
    this.remoteConfig = config.remoteEnvironments
    this.listWslDistributions = internals.listWslDistributions
    this.wslBridgeInitializer = internals.wslBridgeInitializer
    this.remotePlane = new RemoteControlPlane(config.remoteEnvironments, ctx.logger, internals.loadRemoteManifest, internals.wslInitiatorFactory, internals.windowsOpenSshFactory, () => inspectSshProfile(ctx).gate)
    this.recovery = new RecoveryScheduler({
      enabled: parseBackgroundRecovery(config.backgroundRecovery),
      eligible: () => !this.disposed && (this.authorityState.kind === 'contended'
        || (this.authorityState.kind === 'storage-failed' && this.authorityState.recovery === 'retryable')
        || (this.authorityState.kind === 'follower' && this.pendingSync.size > 0)),
      run: async () => {
        if (this.authorityState.kind === 'follower' && this.pendingSync.size > 0) { await this.syncProjection(); return }
        await this.ensureAuthority({ background: true })
        if (process.platform === 'win32') await this.refreshRemotePersonal()
        if (this.client) await this.syncProjection()
        this.noteRecoveryTransition()
      },
    })
    if (config.sharedStorageRoot !== undefined) this.ctx.multiRootScope.requireAdmission(this.operationProof)
    // Until `openDomain()` proves otherwise this process is NOT the store's
    // authority: the empty root table a contended, storage-failed or
    // config-invalid registry publishes must read as "restrictions unknown",
    // never as "nothing is restricted" — Full-access enforcement downgrades
    // to primary-root-only writes while this flag is out (ADR-0017 review amendment).
    this.ctx.multiRootScope.setRegistryAuthority(false)
    if (this.sharedStorageRoot === undefined || this.sharedStorageRoot.trim() === '') {
      // The single-process mode is gone (ADR-0028): without the shared
      // medium there is no multi-Host authority, and a silent local store
      // would grant unsynchronized snapshots. Fail closed exactly like a
      // bad row config — no lease, no domain.
      this.authorityState = {
        kind: 'config-invalid',
        reason: `${DOMAIN_NAME}: sharedStorageRoot is required; the single-process registry mode was removed (ADR-0028)`,
      }
    }
    const limit = parseRootLimit(config.maxAdditionalRoots)
    if (limit.ok) {
      this.maxRoots = limit.value
    } else {
      // Fail closed, not throw: a bad row config must not keep the whole
      // harness from starting, and it must never silently widen the cap. The
      // package validator owns the rule; the operator-facing prose below
      // keeps the historical detail (including the rejected value).
      const configured = config.maxAdditionalRoots === undefined ? DEFAULT_MAX_ADDITIONAL_ROOTS : config.maxAdditionalRoots
      this.maxRoots = DEFAULT_MAX_ADDITIONAL_ROOTS
      this.authorityState = {
        kind: 'config-invalid',
        reason: `${DOMAIN_NAME}: maxAdditionalRoots must be an integer between 1 and `
          + `${MAX_ADDITIONAL_ROOTS_CEILING}, got ${JSON.stringify(configured)}`,
      }
    }
  }

  /**
   * Become the Registry Authority if possible: acquire the store-wide lease,
   * then open the domain and publish every stored root into the scope.
   *
   * A contended lease is fail-closed rather than a stale open: this process
   * grants nothing and every mutation reports `registry-contended`. A store
   * this build cannot read is reported loudly and also grants nothing. Neither
   * case fails activation — a broken or contended side store must not keep the
   * whole harness from starting. {@link MultiRootRegistry.refresh} retries.
   */
  protected async [Service.init](): Promise<void> {
    this.ctx.effect(() => () => this.releaseAuthority(), 'multi-root-registry: authority release')
    // An invalid row config is fail-closed like an unreadable store: loud, and
    // nothing is ever granted — but activation itself does not fail.
    if (this.authorityState.kind === 'config-invalid') {
      this.ctx.logger.error(`multi-root-workspace: ${this.authorityState.reason}; no additional root is granted`)
      this.noteRecoveryTransition()
      return
    }
    await this.ensureAuthority()
    if (process.platform === 'win32') await this.refreshRemotePersonal()
  }

  /**
   * Why the registry is not granting, when it is not. Surfaces show this
   * instead of a silently empty list, so an operator can tell "no roots
   * configured" from "another DSH process owns the store" or "the file could
   * not be read".
   * @returns the recorded failure text, or `undefined` while this process is the authority.
   */
  get unavailable(): string | undefined {
    switch (this.authorityState.kind) {
      case 'active':
      case 'follower':
        return undefined
      case 'contended':
        return this.connectionFailure !== undefined
          ? `shared registry is unavailable: ${sanitizeDiagnosticText(this.connectionFailure)}`
          : REGISTRY_CONTENDED_MESSAGE
      case 'storage-failed':
      case 'config-invalid':
        return sanitizeDiagnosticText(this.authorityState.reason)
    }
  }

  /**
   * Whether this process is the Registry Authority for the store-wide medium.
   * Tests and diagnostics read this; surfaces use {@link unavailable}.
   */
  get epoch(): string | undefined { return this.authorityState.kind === 'active' ? this.operationEpoch : this.client?.epoch }

  get shared(): boolean { return this.sharedStorageRoot !== undefined }
  get available(): boolean { return this.authorityState.kind === 'active' || this.authorityState.kind === 'follower' }

  get authority(): RegistryAuthorityState {
    return this.authorityState
  }

  /** The class a degraded authority belongs to; `undefined` when healthy. */
  private get recoveryClass(): RecoveryClass | undefined {
    switch (this.authorityState.kind) {
      case 'contended': return 'retryable'
      case 'storage-failed': return this.authorityState.recovery
      case 'config-invalid': return 'config'
      case 'follower': return this.pendingSync.size > 0 ? 'retryable' : undefined
      default: return undefined
    }
  }

  /**
   * Read-only diagnostics for operators: the authority state, the epoch, the
   * last connection failure, and what the recovery scheduler is doing.
   * `requires-restart` marks classes no timer will ever fix — a `config`
   * row or a `quarantine`d store must NOT read as "retrying". Purely a read;
   * it never arms or runs anything.
   */
  get diagnostics(): RegistryDiagnostics {
    const recoveryClass = this.recoveryClass
    const scheduled = this.recovery.state
    return {
      authorityState: this.authorityState,
      epoch: this.epoch,
      connectionFailure: this.connectionFailure,
      recoveryClass,
      recovery: {
        phase: recoveryClass === 'config' || recoveryClass === 'quarantine' ? 'requires-restart' : scheduled.phase,
        attempts: scheduled.attempts,
        nextRetryAt: scheduled.nextRetryAt,
        pendingSync: this.pendingSync.size,
      },
    }
  }

  /** The last logged `(kind, recoveryClass)` pair; dedupes transition logs. */
  private loggedRecovery: string | undefined

  /**
   * Log one line per authority/recovery-class TRANSITION — never per tick:
   * waiting↔attempting moves say nothing an operator did not already know.
   */
  private noteRecoveryTransition(): void {
    const key = `${this.authorityState.kind}:${this.recoveryClass ?? ''}`
    if (this.loggedRecovery === key) return
    this.loggedRecovery = key
    const detail = this.authorityState.kind === 'storage-failed' || this.authorityState.kind === 'config-invalid'
      ? this.authorityState.reason
      : this.connectionFailure ?? ''
    this.ctx.logger.info(
      this.recoveryClass === undefined
        ? `multi-root-workspace: registry authority recovered (${this.authorityState.kind})`
        : `multi-root-workspace: registry authority is ${this.authorityState.kind}`
          + ` (${this.recoveryClass})${detail === '' ? '' : `: ${detail.slice(0, 200)}`}`,
    )
  }

  /**
   * The configured cap on stored additional-root records per primary root.
   * Surfaces show it next to the count so "N of LIMIT" is always explainable.
   */
  get limit(): number {
    return this.maxRoots
  }

  /**
   * Whether one primary root's stored record count exceeds {@link limit} — a
   * historical over-limit store, which stays fully classified and granted.
   * @param primaryRoot - the session workspace root (any spelling).
   */
  overLimit(primaryRoot: string): boolean {
    return this.statusesOf(primaryKey(primaryRoot)).length > this.maxRoots
  }

  /**
   * Every registration of one primary root, in registry order, as last
   * classified. A READ of the in-memory state: it never touches the filesystem
   * and never writes. Surfaces that must re-check the directories first call
   * {@link MultiRootRegistry.refresh}.
   * @param primaryRoot - the session workspace root (any spelling).
   * @returns the statuses; empty when nothing is registered.
   */
  list(primaryRoot: string): readonly RootStatus[] {
    return this.statusesOf(primaryKey(primaryRoot))
  }

  /**
   * Advisory pre-check for one candidate directory: would `add()` accept it?
   *
   * This is discovery's filter, NOT a grant: it publishes nothing, writes
   * nothing, and the authoritative check happens inside `addNew()` (or
   * `add()`) on the serialized queue. A follower asks the owner, because the
   * protected-boundary set and the stored records belong to the owner.
   * @param primaryRoot - the session workspace root the candidate would join.
   * @param path - the candidate directory.
   * @returns whether the candidate passes every rule right now.
   */
  async probeAdd(primaryRoot: string, path: string): Promise<ProbeAddResult> {
    await this.ensureAuthority()
    if (!this.available) {
      return { ok: false, code: 'registry-unavailable', message: this.unavailable ?? 'the root registry is unavailable' }
    }
    const key = primaryKey(primaryRoot)
    const evaluate = (statuses: readonly RootStatus[]): ProbeAddResult => {
      const protectedPaths = this.protectedPaths()
      if (protectedPaths === undefined) {
        return { ok: false, code: 'protected-boundary-unknown', message: 'the protected DSH directories cannot be resolved right now' }
      }
      if (statuses.length >= this.maxRoots) {
        return { ok: false, code: 'root-limit-reached', message: `this workspace already has ${statuses.length} additional roots` }
      }
      try {
        validateRootCandidate(path, {
          primaryRoot: key,
          protectedPaths,
          existing: statuses.flatMap(status => {
            const boundary = reservedRootBoundary(status)
            return boundary === undefined ? [] : [boundary]
          }),
        })
        return { ok: true }
      } catch (error) {
        if (error instanceof RootValidationError) return { ok: false, code: error.code, message: error.message }
        throw error
      }
    }
    if (this.client) {
      const protectedPaths = this.protectedPaths()
      if (protectedPaths === undefined) return { ok: false, code: 'protected-boundary-unknown', message: 'the protected DSH directories cannot be resolved right now' }
      if (protectedOverlap(path, protectedPaths) !== undefined) {
        return { ok: false, code: 'protected-path', message: 'the candidate overlaps a protected DSH directory on this Host' }
      }
      return parseProbeAddResult(await this.remoteValue('probeAdd', [primaryRoot, path]))
    }
    return await this.serialize(key, async () => {
      // A read-shaped probe never migrates the legacy key (that would write).
      const found = this.lookupRecords(key)
      return evaluate(found === undefined ? [] : this.classify(key, found.record))
    })
  }


  /**
   * Publish the live worktree switch to the owner's write path. The worktree
   * row installs it at startup, so a confirmation that reaches the owner after
   * the switch was turned off is refused HERE too (ADR-0039 §9).
   * @param provider - the live predicate, or `undefined` to clear it.
   */
  setWorktreeGateProvider(provider: (() => boolean) | undefined): void {
    this.worktreeGate = provider
  }

  /**
   * The owner-complete snapshot the worktree mapping prune may consume. A
   * follower returns the OWNER's same envelope, never its local list; an
   * unavailable authority returns `available: false` with an empty list, which
   * must NOT be read as "the store is empty".
   * @param primaryRoot - the workspace root.
   */
  async snapshotView(primaryRoot: string): Promise<RegistrySnapshotView> {
    const unavailable = { roots: [], available: false, epoch: '', revision: 0 }
    await this.ensureAuthority()
    if (this.client) {
      const snapshot = await this.remoteSnapshot('snapshot', [primaryRoot])
      // Return the OWNER's same envelope. Applying the snapshot to the local
      // projection and then answering from `list()` would mix two observations
      // (ADR-0039 §6.8): a concurrent local write or a protected-path narrowing
      // must never masquerade as the owner's complete snapshot.
      return {
        roots: snapshotRoots(snapshot),
        available: snapshot.available,
        epoch: snapshot.epoch,
        revision: snapshot.revision,
      }
    }
    if (this.authorityState.kind !== 'active') return unavailable
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => {
      if (this.authorityState.kind !== 'active') return unavailable
      const roots = await this.reclassify(key)
      if (this.authorityState.kind !== 'active') return unavailable
      return { roots, available: true, epoch: this.operationEpoch ?? '', revision: this.operationRevision }
    })
  }

  /**
   * Register one root a worktree prompt confirmed. The owner re-runs the full
   * prompt expectation inside the serialized queue, then validates the
   * candidate exactly like `add()` — it only creates, never revives, and the
   * same canonical value is used for the check and the record.
   * @param primaryRoot - the workspace root the prompt belongs to.
   * @param options - the canonical path, the captured expectation, and B tracking facts.
   * @param beforeSubmit - local Host guard, invoked after recovery or the owner's final queue read.
   * @returns the record the owner created, with its snapshot generation.
   */
  async addNew(primaryRoot: string, options: AddNewRootOptions, beforeSubmit?: () => void): Promise<AddedRoot> {
    await this.ensureAuthority()
    const resolvedAccess = validateAccessInput(options.access ?? 'inherit')
    const explicitAccess = options.access === undefined ? undefined : resolvedAccess
    if (this.client) {
      const protectedPaths = this.protectedPaths()
      if (protectedPaths === undefined) throw MultiRootRegistry.protectedBoundaryUnknown()
      const candidate = options.expected.candidate.canonical
      const conflict = protectedOverlap(candidate, protectedPaths)
      if (conflict !== undefined) {
        throw new RootValidationError('protected-path', `"${candidate}" overlaps the protected DSH directory "${conflict.path}"`)
      }
      beforeSubmit?.()
      return parseAddedRoot(await this.remoteValue('addNew', [primaryRoot, options]))
    }
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => {
      this.requireWorktreesEnabled()
      const statuses = await this.reclassify(key)
      beforeSubmit?.()
      this.requireWorktreesEnabled()
      const verdict = verifyPromptExpected(primaryRoot, options.expected)
      if (!verdict.ok) throw new WorktreeError('worktree/prompt-stale', verdict.detail)
      const canonical = options.expected.candidate.canonical
      const duplicate = statuses.find(status => samePath(status.path, canonical) || sameResolvedPath(status.path, canonical))
      if (duplicate !== undefined) {
        throw new RootValidationError('duplicate', `"${canonical}" is already registered`, { conflict: duplicate.path, reference: canonical })
      }
      if (statuses.length >= this.maxRoots) {
        throw new RootValidationError(
          'root-limit-reached',
          `this workspace already has ${statuses.length} additional roots; the configured limit is ${this.maxRoots}`,
          { reference: String(this.maxRoots) },
        )
      }
      const protectedPaths = this.protectedPaths()
      if (protectedPaths === undefined) throw MultiRootRegistry.protectedBoundaryUnknown()
      const validated = validateRootCandidate(canonical, {
        primaryRoot: key,
        protectedPaths,
        existing: statuses.flatMap(status => {
          const boundary = reservedRootBoundary(status)
          return boundary === undefined ? [] : [boundary]
        }),
      })
      if (!samePath(validated, canonical)) {
        throw new WorktreeError('worktree/prompt-stale', 'the candidate resolves to a different directory than the prompt captured')
      }
      const addedAt = new Date().toISOString()
      const access = explicitAccess ?? resolvedAccess
      const record: RootStatus = {
        id: additionalRootId(randomUUID()),
        path: validated,
        access,
        ...grantFields(access, validated),
        skillsEnabled: access !== 'read-only',
        state: 'available',
        addedAt,
      }
      await this.persist(key, [...statuses, record])
      this.trackAddedRoot(key, record, options)
      return {
        id: record.id,
        path: record.path,
        addedAt: record.addedAt,
        registryEpoch: this.operationEpoch ?? '',
        registryRevision: this.operationRevision,
      }
    })
  }

  /**
   * Remove one tracked B root only when its directory is CONFIRMED missing.
   * The owner binds `rootId + path + addedAt` and refuses an existing or
   * inaccessible path — "cannot look" is never "deleted".
   * @param primaryRoot - the workspace root.
   * @param options - the mapping's identity.
   * @param beforeSubmit - local Host guard, invoked before IPC or the owner's deletion.
   * @returns `{ removed: true }` after the record and its mapping are gone.
   */
  async removeForDeletedWorktree(primaryRoot: string, options: DeletedWorktreeOptions, beforeSubmit?: () => void): Promise<DeletedWorktreeResult> {
    await this.ensureAuthority()
    if (this.client) {
      beforeSubmit?.()
      return parseDeletedResult(await this.remoteValue('removeForDeletedWorktree', [primaryRoot, options]))
    }
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => {
      this.requireWorktreesEnabled()
      const statuses = await this.reclassify(key)
      beforeSubmit?.()
      this.requireWorktreesEnabled()
      const active = verifyWorkspaceActive(primaryRoot)
      if (!active.ok) throw new WorktreeError('worktree/not-eligible', active.detail)
      const found = statuses.find(status => status.id === options.rootId)
      if (found === undefined || !samePath(found.path, options.expectedPath) || found.addedAt !== options.expectedAddedAt) {
        throw new WorktreeError('worktree/not-eligible', 'the tracked root no longer matches its cleanup identity')
      }
      const document = this.loadSidecar(key, key)
      const mapping = document.worktreeRoots.find(candidate =>
        candidate.rootId === options.rootId
        && samePath(candidate.path, found.path)
        && candidate.rootAddedAt === found.addedAt)
      if (mapping === undefined) {
        throw new WorktreeError('worktree/not-eligible', 'the root is not tracked by this workspace worktree mapping')
      }
      const missing = pathMissing(found.path)
      if (missing !== true) {
        throw new WorktreeError('worktree/not-eligible', missing === 'inaccessible'
          ? 'the tracked root path cannot be inspected right now'
          : 'the tracked root path still exists; use the ordinary removal instead')
      }
      await this.persist(key, statuses.filter(status => status.id !== options.rootId))
      this.untrackRemovedRoot(key, options.rootId, found.path)
      return { removed: true }
    })
  }

  /**
   * Read or mutate one workspace's sidecar. Reads answer even while the
   * authority is unavailable; mutations refuse. Every mutation runs inside the
   * same serialized queue as the Registry itself.
   * @param primaryRoot - the workspace root.
   * @param operation - the strict sidecar operation.
   * @param beforeSubmit - local Host guard for a pending mutation.
   * @returns the owner's projection.
   */
  async worktreeSidecar(primaryRoot: string, operation: WorktreeSidecarOperation, beforeSubmit?: () => void): Promise<WorktreeSidecarView> {
    await this.ensureAuthority()
    if (this.client) {
      beforeSubmit?.()
      return parseSidecarView(await this.remoteValue('worktreeSidecar', [primaryRoot, operation]))
    }
    const key = primaryKey(primaryRoot)
    if (this.authorityState.kind !== 'active') {
      if (operation.op !== 'read') throw new WorktreeError('worktree/registry-unavailable', REGISTRY_CONTENDED_MESSAGE)
      return { ignored: [], worktreeRoots: [], snoozes: [], revision: 0, epoch: undefined, registryRevision: 0, available: false }
    }
    return await this.serialize(key, async () => {
      if (operation.op !== 'read') this.requireWorktreeMutation(primaryRoot, beforeSubmit)
      const document = this.loadSidecar(key, key)
      switch (operation.op) {
        case 'read':
          return sidecarViewOf(document, this.operationEpoch, this.operationRevision, true)
        case 'ignore': {
          const ignored = document.ignored.some(entry => entry.key === operation.key)
            ? document.ignored
            : [...document.ignored, { key: operation.key, kind: operation.kind, path: operation.path, addedAt: new Date().toISOString() }]
          if (ignored === document.ignored) return sidecarViewOf(document, this.operationEpoch, this.operationRevision, true)
          const next = { ...document, revision: document.revision + 1, ignored }
          this.saveSidecar(key, next)
          return sidecarViewOf(next, this.operationEpoch, this.operationRevision, true)
        }
        case 'reset': {
          // Nothing to clear is not a write: `reset` on an active workspace
          // with no ignores and no pending delay (or on a directory that never
          // activated) must not manufacture a sidecar revision. The check
          // reads the ORIGINAL document: testing a copy without the delays
          // would always pass and silently keep a snooze-only record alive.
          if (document.ignored.length === 0 && (document.snoozes ?? []).length === 0) {
            return sidecarViewOf(document, this.operationEpoch, this.operationRevision, true)
          }
          const next = { ...withoutSnoozes(document), revision: document.revision + 1, ignored: [] }
          this.saveSidecar(key, next)
          return sidecarViewOf(next, this.operationEpoch, this.operationRevision, true)
        }
        case 'snooze': {
          // A reminder delay is bookkeeping, not authorization: it is written by
          // the owner inside this queue and never touches the Registry itself.
          // A choice for DIFFERENT candidates must not replace an outstanding
          // earlier reminder, so the records are merged: only overlapping keys
          // supersede their own record (PR #55 review).
          const snoozes = mergeSnoozeRecords(document.snoozes ?? [], operation.snooze)
          const next = { ...document, revision: document.revision + 1, snoozes }
          this.saveSidecar(key, next)
          return sidecarViewOf(next, this.operationEpoch, this.operationRevision, true)
        }
        case 'reconcile': {
          const statuses = await this.reclassify(key)
          this.requireWorktreeMutation(primaryRoot, beforeSubmit)
          const reconciled = this.reconcileMappings(document, statuses)
          if (reconciled !== document) this.saveSidecar(key, reconciled)
          return sidecarViewOf(reconciled, this.operationEpoch, this.operationRevision, true)
        }
      }
    })
  }

  private requireWorktreesEnabled(): void {
    this.requireActive()
    // Fail closed: the mounted worktree row is the only owner of this switch,
    // so a missing provider (row not mounted, or already disposed) is OFF, not
    // unconstrained. A read-shaped sidecar operation never reaches this check.
    if (this.worktreeGate?.() !== true) throw new WorktreeError('worktree/not-enabled', 'worktree root suggestions are disabled here')
  }

  private requireWorktreeMutation(primaryRoot: string, beforeSubmit: (() => void) | undefined): void {
    beforeSubmit?.()
    this.requireWorktreesEnabled()
    const active = verifyWorkspaceActive(primaryRoot)
    if (!active.ok) throw new WorktreeError('worktree/inactive', active.detail)
  }

  /**
   * Prune/rebind tracked mappings against ONE complete owner snapshot. A
   * mapping survives only when `rootId + path + rootAddedAt` still matches a
   * stored record; everything else is dropped (the Registry record itself is
   * never touched). The snapshot is the caller's own `reclassify` inside the
   * same queue, so no write can interleave.
   */
  private reconcileMappings(document: WorktreeSidecarDocument, statuses: readonly RootStatus[]): WorktreeSidecarDocument {
    const epoch = this.operationEpoch
    const revision = this.operationRevision
    let changed = false
    const worktreeRoots: WorktreeMapping[] = []
    for (const mapping of document.worktreeRoots) {
      const status = statuses.find(candidate => candidate.id === mapping.rootId)
      if (status === undefined || !samePath(status.path, mapping.path) || status.addedAt !== mapping.rootAddedAt) {
        changed = true
        continue
      }
      if (mapping.registryEpoch !== epoch || mapping.registryRevision !== revision) {
        changed = true
        const { registryEpoch: _previousEpoch, ...rest } = mapping
        worktreeRoots.push({
          ...rest,
          ...(epoch === undefined ? {} : { registryEpoch: epoch }),
          registryRevision: revision,
          mapRevision: document.revision + 1,
        })
      } else {
        worktreeRoots.push(mapping)
      }
    }
    if (!changed) return document
    return { ...document, revision: document.revision + 1, worktreeRoots }
  }

  /** Write the B mapping for one freshly confirmed root, and clear its ignore. */
  private trackAddedRoot(key: string, record: RootStatus, options: AddNewRootOptions): void {
    const document = this.loadSidecar(key, key)
    const ignored = document.ignored.filter(entry => entry.key !== options.expected.promptKey && !samePath(entry.path, record.path))
    if (options.expected.candidate.kind !== 'worktree' || options.track === undefined) {
      if (ignored.length !== document.ignored.length) this.saveSidecar(key, { ...document, revision: document.revision + 1, ignored })
      return
    }
    const epoch = this.operationEpoch
    const mapping: WorktreeMapping = {
      rootId: record.id,
      adminId: options.expected.candidate.adminId!,
      common: options.expected.candidate.common,
      path: record.path,
      rootAddedAt: record.addedAt,
      addedAt: new Date().toISOString(),
      mapRevision: document.revision + 1,
      ...(epoch === undefined ? {} : { registryEpoch: epoch }),
      registryRevision: this.operationRevision,
    }
    this.saveSidecar(key, {
      ...document,
      revision: document.revision + 1,
      ignored,
      worktreeRoots: [...document.worktreeRoots, mapping],
    })
  }

  /** Drop one removed root's mapping and the ignore of its path. */
  private untrackRemovedRoot(key: string, rootId: string, path: string): void {
    const document = this.loadSidecar(key, key)
    const worktreeRoots = document.worktreeRoots.filter(mapping => mapping.rootId !== rootId)
    const ignored = document.ignored.filter(entry => !samePath(entry.path, path))
    if (worktreeRoots.length === document.worktreeRoots.length && ignored.length === document.ignored.length) return
    this.saveSidecar(key, { ...document, revision: document.revision + 1, worktreeRoots, ignored })
  }

  /** Load one sidecar document, falling back to memory-only on any failure. */
  private loadSidecar(key: string, primaryRoot: string): WorktreeSidecarDocument {
    const cached = this.sidecarMemory.get(key)
    if (cached !== undefined) return cached
    if (this.promptsRoot === undefined) {
      const document = emptySidecar(key, primaryRoot)
      this.sidecarMemory.set(key, document)
      this.sidecarMemoryOnly.add(key)
      this.warnSidecar(key, 'promptsRoot is not configured; worktree prompt decisions are memory-only')
      return document
    }
    const result = readSidecar(this.promptsRoot, key, primaryRoot)
    if (!result.ok) {
      const document = emptySidecar(key, primaryRoot)
      this.sidecarMemory.set(key, document)
      this.sidecarMemoryOnly.add(key)
      this.warnSidecar(key, result.detail + '; worktree prompt decisions are memory-only')
      return document
    }
    this.sidecarMemory.set(key, result.document)
    return result.document
  }

  /** Persist one sidecar document; a failure degrades to memory-only, never throws. */
  private saveSidecar(key: string, document: WorktreeSidecarDocument): boolean {
    this.sidecarMemory.set(key, document)
    if (this.promptsRoot === undefined || this.sidecarMemoryOnly.has(key)) return false
    try {
      writeSidecar(this.promptsRoot, key, document)
      return true
    } catch (error) {
      this.sidecarMemoryOnly.add(key)
      this.warnSidecar(key, 'the sidecar cannot be written: ' + (error instanceof Error ? error.message : String(error)))
      return false
    }
  }

  /** One warning per workspace and lifetime. */
  private warnSidecar(key: string, detail: string): void {
    if (this.sidecarWarned.has(key)) return
    this.sidecarWarned.add(key)
    this.ctx.logger.warn(`multi-root worktrees: ${key}: ${detail}`)
  }

  /**
   * Re-examine every registration of one primary root WITHOUT writing storage:
   * re-`stat` every directory, re-resolve every path against its recorded
   * directory, re-judge every rule, then republish the scope and notify
   * listeners.
   *
   * This is the one revalidation entry point the command (`/workspace-folders
   * list`) and the panel (`list` endpoint) both call, so "what the list shows"
   * and "what is granted" cannot drift: a directory deleted after registration
   * becomes `missing` and loses its grant, and a directory that came back is
   * granted again — without either surface asking for a restart.
   *
   * The serialized queue is shared with the mutations, so a refresh never
   * interleaves with a write that is mid-flight.
   *
   * Refresh is also the takeover path: it calls {@link MultiRootRegistry.ensureAuthority}
   * first, so a process that started contended can become the authority after
   * the previous holder exits, re-open the domain from disk, and publish the
   * last durable state — without a restart.
   * @param primaryRoot - the session workspace root to re-check.
   * @returns the refreshed status list.
   */
  async refresh(primaryRoot: string): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    if (process.platform === 'win32') await this.refreshRemotePersonal()
    if (this.client) {
      try { return await this.remote('snapshot', [primaryRoot]) }
      catch (error) {
        // Queries may re-elect/resynchronize. Mutations never replay a request
        // whose response was lost, since it might already have committed.
        if (this.client) throw error
        await this.ensureAuthority()
        if (this.client) return await this.remote('snapshot', [primaryRoot])
      }
    }
    if (this.authorityState.kind !== 'active') return []
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, () => this.reclassify(key))
  }

  /**
   * Admit one fs invocation in the same order as mutations, then run its I/O
   * OUTSIDE the queue. Revocation does not wait for already-admitted work.
   * Shared followers obtain the same ordered snapshot through attested IPC.
   */
  async withOperation<T>(
    policy: SandboxExecutionPolicy,
    kind: RegistryOperationKind,
    body: (operation: RegistryOperation) => T | Promise<T>,
  ): Promise<T> {
    if (this.disposed) throw new Error('multi-root registry: cannot admit an operation after disposal')
    // Copy policy before the first await; the trusted caller still owns it.
    const capturedPolicy = structuredClone(policy)
    // The admission key is the Session origin, never upstream's effective
    // policy root: a moved Session must still admit its registered roots and
    // deny boundaries (ADR-0012). Resolve it before the first await, while the
    // live Session lookup is still synchronously available.
    const origin = policyOriginRoot(this.ctx, capturedPolicy)
    await this.ensureAuthority()
    const key = primaryKey(origin)
    if (this.available) {
      const snapshot = this.client
        ? await this.remoteSnapshot('admit', [key])
        : await this.captureSnapshot(key)
      const scope = freezeOperationScope(this.ctx.multiRootScope.resolveSnapshot(capturedPolicy.mode, origin, this.projectRoots(this.localSnapshotRoots(snapshot)), snapshot.available))
      return await runRegistryOperation(scope, kind, snapshot.epoch, snapshot.revision, body, this.operationProof, capturedPolicy)
    }
    const admission = await this.serialize(key, () => {
      if (this.disposed) throw new Error('multi-root registry: cannot admit an operation after disposal')
      return {
        scope: freezeOperationScope(this.ctx.multiRootScope.resolveSnapshot(capturedPolicy.mode, origin, this.projectRoots(this.cache.get(key) ?? []), false)),
        epoch: this.operationEpoch,
        revision: this.operationRevision,
      }
    })
    return await runRegistryOperation(admission.scope, kind, admission.epoch, admission.revision, body, this.operationProof, capturedPolicy)
  }

  withPrimaryOperation<T>(policy: SandboxExecutionPolicy, body: () => T): T {
    // No IPC, no additional grant, and no shared temp authority. This is only
    // the compatibility fallback for a public entry that must stay synchronous.
    const origin = policyOriginRoot(this.ctx, policy)
    const scope = this.ctx.multiRootScope.resolveSnapshot(policy.mode, origin, this.projectRoots(this.cache.get(primaryKey(origin)) ?? []), false)
    return runPrimaryOperation(freezeOperationScope(scope), policy, this.operationProof, body)
  }

  /**
   * The spellings one protected boundary contributes: the configured path,
   * its current canonical resolution, and the canonical value pinned the
   * first time it resolved — never re-pinned, so a later rename or symlink
   * swap of the protected directory cannot drop the boundary the
   * registration rules were enforced under. The list is deduplicated by
   * {@link samePath}.
   */
  private boundarySpellings(kind: ProtectedPathKind, configured: string): string[] {
    const canonical = canonicalRoot(configured)
    if (!this.pinnedProtectedPaths.has(kind)) this.pinnedProtectedPaths.set(kind, canonical)
    const spellings: string[] = []
    for (const spelling of [configured, canonical, this.pinnedProtectedPaths.get(kind)!]) {
      if (!spellings.some(existing => samePath(existing, spelling))) spellings.push(spelling)
    }
    return spellings
  }

  /**
   * The best-known protected-boundary set, plus whether it is COMPLETE.
   *
   * The set comes from trusted host configuration, never from a panel or
   * shell claim: the scope row's `dshHome`, the physical medium
   * `storeIdentity` bound, and the lease directory beside it.
   * `complete` is false — and only NEW grants may then be refused — when a
   * boundary cannot be proven: an invalid `dshHome` config, a configured
   * home that is not a directory right now, or a medium that was never bound. Stored classification always consumes whatever IS known
   * (pinned values included), so an unknown boundary never weakens the
   * revalidation of existing records.
   */
  private protectedBoundarySet(): { readonly paths: readonly ProtectedPath[]; readonly complete: boolean } {
    const paths: ProtectedPath[] = []
    let complete = true
    const home = this.ctx.multiRootScope.dshHomeConfig
    switch (home.kind) {
      case 'absent':
        break
      case 'invalid':
        // A rejected home config proves no home boundary at all.
        complete = false
        break
      case 'configured': {
        let isDirectory = false
        try { isDirectory = statSync(home.path).isDirectory() } catch { isDirectory = false }
        if (isDirectory) {
          for (const spelling of this.boundarySpellings('dsh-home', home.path)) paths.push({ kind: 'dsh-home', path: spelling })
        } else {
          // The boundary cannot be proven now; what is still KNOWN — the
          // configured spelling and any canonical value pinned while the home
          // resolved — keeps protecting stored records.
          complete = false
          paths.push({ kind: 'dsh-home', path: home.path })
          const pinned = this.pinnedProtectedPaths.get('dsh-home')
          if (pinned !== undefined && !samePath(pinned, home.path)) paths.push({ kind: 'dsh-home', path: pinned })
        }
        break
      }
    }
    // `storeIdentity` realpath'd the medium when it was bound; before
    // that, the physical location cannot be proven.
    if (this.medium === undefined) complete = false
    else paths.push({ kind: 'registry-medium', path: this.medium.root })
    if (this.leasePath !== undefined) {
      for (const spelling of this.boundarySpellings('registry-lease', dirname(this.leasePath))) {
        paths.push({ kind: 'registry-lease', path: spelling })
      }
    }
    return { paths, complete }
  }

  /**
   * The protected DSH directories this Host can prove right now, or
   * `undefined` when the set cannot be proven. `undefined` blocks every NEW
   * grant; it never weakens the classification of stored records.
   */
  private protectedPaths(): readonly ProtectedPath[] | undefined {
    const { paths, complete } = this.protectedBoundarySet()
    return complete ? paths : undefined
  }

  /**
   * Every protected entry this Host can prove — used wherever a partial set
   * must still protect stored records and received snapshots.
   */
  private knownProtectedPaths(): readonly ProtectedPath[] {
    return this.protectedBoundarySet().paths
  }

  /**
   * The one refusal shared by the owner mutation path and the follower
   * pre-check: the protected set cannot be proven, so no new grant is safe.
   */
  private static protectedBoundaryUnknown(): RootValidationError {
    return new RootValidationError(
      'protected-boundary-unknown',
      'the protected DSH directories cannot be resolved right now; no root can be registered until they can',
    )
  }

  /**
   * Registers one additional root.
   * @param primaryRoot - the session workspace root the root belongs to.
   * @param input - the directory and optional alias.
   * @returns the updated status list.
   * @throws {RootValidationError} when the candidate violates a root rule.
   */
  async add(primaryRoot: string, input: AddRootInput): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    const resolvedAccess = validateAccessInput(input.access ?? 'inherit')
    const explicitAccess = input.access === undefined ? undefined : resolvedAccess
    if (this.client) {
      // The owner runs the full validation against ITS protected set; a
      // follower narrows first so a path inside ITS OWN protected
      // directories never even reaches the owner — the two homes, and the
      // stores they imply, may differ.
      const protectedPaths = this.protectedPaths()
      if (protectedPaths === undefined) throw MultiRootRegistry.protectedBoundaryUnknown()
      const expanded = expandRootInput(input.path)
      // Reject before local realpath or IPC: even resolving a refused UNC
      // candidate can initiate SMB authentication on this follower.
      if (process.platform === 'win32' && isWindowsNetworkOrDevicePath(expanded)) {
        throw new RootValidationError('unsupported-path', `Windows ACL confinement cannot cover network or device paths: ${expanded}`)
      }
      if (isAbsolute(expanded)) {
        const candidate = canonicalRoot(expanded)
        const conflict = protectedOverlap(candidate, protectedPaths)
        if (conflict !== undefined) {
          throw new RootValidationError(
            'protected-path',
            `"${candidate}" overlaps the protected DSH directory "${conflict.path}" (${conflict.kind}) and cannot be registered`,
            { conflict: conflict.path, reference: candidate },
          )
        }
      }
      return await this.remote('add', [primaryRoot, input])
    }
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => {
      // No new grant without a proven protected set; the boundary a store
      // write could corrupt must be known before a root may cover it.
      const protectedPaths = this.protectedPaths()
      if (protectedPaths === undefined) throw MultiRootRegistry.protectedBoundaryUnknown()
      // Re-classify FIRST, from the stored records: the cached list may be
      // stale (a `missing` root whose directory came back, a `redirected` one
      // whose target moved), and a candidate judged against it would either be
      // refused for a rule that no longer holds or — worse — admitted into a
      // store where it immediately classifies as `invalid`. Revocations publish
      // before any grant, which is the required order.
      // The state the operator last saw is captured BEFORE the fresh
      // classification: the fresh list alone cannot tell "the operator
      // re-confirms a root that was withheld at their last observation" from
      // "the operator re-adds a root that was — and still is — granted".
      const earlier = this.cache.get(key)
      const statuses = await this.reclassify(key)
      const alias = normalizeAlias(input.alias)
      // Reviving is detected BEFORE the candidate is judged: re-registering the
      // very directory an existing record names is the operator confirming it,
      // not a duplicate. The check looks at BOTH spellings of a registration —
      // the canonical path it is stored under, and the path it currently
      // resolves to — so re-adding a path names its existing record instead of
      // piling a second one for the same operator-given path on top of it.
      // A re-add revives when EITHER observation reports the record
      // withheld — the fresh classification catches a root that degraded since
      // the last one (a grant that is now `redirected` must revive or be
      // refused, never duplicate), the last observation catches the operator
      // re-confirming a root whose directory silently came back. Only a root
      // that was granted then AND is granted now stays a `duplicate` refusal.
      const expanded = expandRootInput(input.path)
      // Revive matching must obey the same pre-I/O rejection as candidate
      // validation: even realpath of a UNC path can initiate SMB auth.
      if (process.platform === 'win32' && isWindowsNetworkOrDevicePath(expanded)) {
        throw new RootValidationError('unsupported-path', `Windows ACL confinement cannot cover network or device paths: ${expanded}`)
      }
      const preliminary = isAbsolute(expanded) ? canonicalRoot(expanded) : undefined
      const revived = preliminary === undefined ? -1 : statuses.findIndex((status) => {
        if (process.platform === 'win32' && isWindowsNetworkOrDevicePath(status.path)) return false
        if (status.path !== preliminary && canonicalRoot(status.path) !== preliminary) return false
        const before = earlier?.find(candidate => candidate.id === status.id)
        return status.state !== 'available' || (before !== undefined && before.state !== 'available')
      })
      // A matched withheld record revives ONLY into the directory it was
      // granted for: re-resolving a path is not re-authorizing it (ADR-0027).
      // The revive is allowed when the record carries exactly ONE grant field
      // — whichever of the three encodings — and the current canonical target
      // still equals it. Anything else is a registration whose target moved
      // (a replaced directory, a retargeted symlink) or a record too corrupt
      // to name one boundary: both are refused rather than rewritten, so a
      // single re-add can never migrate the old access onto a new directory.
      // Replacing the target is explicit: remove the record, then add the new
      // directory.
      if (revived !== -1) {
        const grant = singleGrantOf(statuses[revived]!)
        if (grant === undefined || !samePath(preliminary!, grant)) {
          throw new RootValidationError(
            'revive-target-changed',
            `the registration "${statuses[revived]!.path}" was granted for "${grant ?? '(unknown)'}"`
              + ` but now resolves to "${preliminary!}"; remove it and add the new directory explicitly`,
            { ...(grant === undefined ? {} : { conflict: grant }), reference: preliminary! },
          )
        }
      }
      // The cap counts STORED records — every state, including withheld and
      // unusable ones — so it is stable and independent of the filesystem. A
      // revive re-confirms an existing record and never counts as new, which
      // is also what lets an over-limit store be repaired by re-registering.
      if (revived === -1 && statuses.length >= this.maxRoots) {
        throw new RootValidationError(
          'root-limit-reached',
          `this workspace already has ${statuses.length} additional roots; the configured limit is `
          + `${this.maxRoots}. Remove one first, or raise maxAdditionalRoots.`,
          { reference: String(this.maxRoots) },
        )
      }
      const canonical = validateRootCandidate(input.path, {
        primaryRoot: key,
        protectedPaths,
        // The overlap rules judge every registration that still carries an
        // intact recorded grant — available, missing, redirected, and
        // membership-conflict records alike. A withheld root grants nothing,
        // but its recorded boundary is exactly the negative restriction a new
        // writable root must not swallow while the operator has not removed
        // the record; only a structurally invalid record reserves nothing.
        // The revive exemption is by INDEX, never by path: re-registering the
        // exact row being confirmed releases only that one reservation — a
        // second record that happens to name the same boundary keeps its own.
        existing: statuses.flatMap((status, index) => {
          if (index === revived) return []
          const boundary = reservedRootBoundary(status)
          return boundary === undefined ? [] : [boundary]
        }),
      })
      const access = explicitAccess ?? resolvedAccess
      const next = revived === -1
        ? [...statuses, {
          id: additionalRootId(randomUUID()),
          path: canonical,
          access,
          skillsEnabled: access !== 'read-only',
          ...grantFields(access, canonical),
          state: 'available',
          ...(alias === undefined ? {} : { alias }),
          addedAt: new Date().toISOString(),
        } satisfies RootStatus]
        : statuses.map((status, index) => index === revived
          ? {
            ...dropGrantFields(status),
            path: canonical,
            // A revive keeps the registration's access unless the operator
            // named a new one explicitly.
            access: explicitAccess ?? status.access,
            ...(explicitAccess !== undefined && explicitAccess !== status.access ? { skillsEnabled: explicitAccess !== 'read-only' } : {}),
            // Re-registering a withheld root is the operator confirming THIS
            // directory again, which is exactly what re-records the grant —
            // under the grant field the (possibly new) access level uses.
            ...grantFields(explicitAccess ?? status.access, canonical),
            addedAt: new Date().toISOString(),
            ...(alias === undefined ? {} : { alias }),
          }
          : status)
      return await this.persist(key, next)
    })
  }

  /**
   * Change one registration's write authority WITHOUT re-recording its path.
   *
   * Re-resolving is not re-authorizing: the grant keeps the canonical
   * directory it was recorded for; only which persisted field carries it
   * changes. The three levels are not a total order — `inherit` is weaker
   * than `read-write` under a read-only session but stronger under
   * Full-access — so "upgrade" cannot be a single direction. The gate is
   * therefore: pinning to `read-only` is always allowed (a withheld root may
   * be restricted while it is withheld), while ANY other target requires the
   * root to be `available` under the FRESH classification — every
   * non-read-only level can widen authority under some session mode, and a
   * root that is not currently granted must not be granted anything by a
   * metadata change.
   * @param primaryRoot - the session workspace root the root belongs to.
   * @param ref - which registered root to change.
   * @param access - the new write authority.
   * @returns the updated status list.
   * @throws {RootValidationError} `not-found` when the reference matches
   *   nothing, `root-unavailable` when the target is not `available` and the
   *   new level is not `read-only`.
   */
  async setAccess(primaryRoot: string, ref: RootRef, access: RootAccess): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    const nextAccess = validateAccessInput(access)
    if (this.client) return await this.remote('setAccess', [primaryRoot, ref, nextAccess])
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => {
      const statuses = await this.reclassify(key)
      const targetIndex = resolveRootIndex(statuses, ref)
      const target = statuses[targetIndex]!
      if (target.access === nextAccess) return statuses
      if (nextAccess !== 'read-only' && target.state !== 'available') {
        throw new RootValidationError(
          'root-unavailable',
          `"${target.path}" is ${target.state} and cannot change to "${nextAccess}";`
          + ' restore the directory first — only "read-only" may be set while a root is not granted',
          { reference: target.id },
        )
      }
      const recorded = target.recordedPath ?? target.readOnlyRecordedPath ?? target.readWriteRecordedPath
      const next = statuses.map((status, index) => index === targetIndex
        ? {
          ...dropGrantFields(status),
          access: nextAccess,
          skillsEnabled: nextAccess !== 'read-only',
          ...(recorded === undefined ? {} : grantFields(nextAccess, recorded)),
        }
        : status)
      return await this.persist(key, next)
    })
  }

  /**
   * Remove one registration.
   * @param primaryRoot - the session workspace root the root belongs to.
   * @param ref - which registered root to remove.
   * @returns the updated status list.
   * @throws {RootValidationError} `not-found` when the reference matches nothing.
   */
  async remove(primaryRoot: string, ref: RootRef): Promise<readonly RootStatus[]> {
    return await this.removeAt(primaryRoot, ref)
  }

  /**
   * Remove exactly one registration — the one the reference names.
   *
   * Unlike a filter by id, this removes a single record, so a store holding two
   * records that share an id can be cleaned up one entry at a time instead of
   * losing both to one click.
   * @param primaryRoot - the session workspace root the root belongs to.
   * @param ref - which registered root to remove.
   * @returns the updated status list.
   * @throws {RootValidationError} `not-found` when the reference matches nothing.
   */
  async removeAt(primaryRoot: string, ref: RootRef): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    if (this.client) return await this.remote('removeAt', [primaryRoot, ref])
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => await this.persist(key, removeStatusAt(await this.reclassify(key), ref)))
  }

  /**
   * Set or clear one registration's display alias.
   * @param primaryRoot - the session workspace root the root belongs to.
   * @param ref - which registered root to rename.
   * @param alias - the new alias; empty or absent clears it.
   * @returns the updated status list.
   * @throws {RootValidationError} `not-found`/`invalid-alias`.
   */
  async setAlias(primaryRoot: string, ref: RootRef, alias: string | undefined): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    if (this.client) return await this.remote('setAlias', [primaryRoot, ref, alias ?? null])
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => {
      const statuses = await this.reclassify(key)
      const targetIndex = resolveRootIndex(statuses, ref)
      const normalized = normalizeAlias(alias)
      const next = statuses.map((status, index) => {
        if (index !== targetIndex) return status
        const { alias: _dropped, ...rest } = status
        return normalized === undefined ? rest : { ...rest, alias: normalized }
      })
      return await this.persist(key, next)
    })
  }

  /** Change a Skill switch without changing any grant field. */
  async setSkillsEnabled(primaryRoot: string, ref: RootRef, skillsEnabled: boolean): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    if (this.client) return await this.remote('setSkillsEnabled', [primaryRoot, ref, skillsEnabled])
    const validated = validateRootSkillsEnabled(skillsEnabled)
    if (!validated.ok) throw new RootValidationError('invalid-ref', validated.error.message)
    return await this.setSkillsMetadata(primaryRoot, ref, { skillsEnabled: validated.value })
  }

  async setAliasId(primaryRoot: string, ref: RootRef, aliasId: string): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    if (this.client) return await this.remote('setAliasId', [primaryRoot, ref, aliasId])
    return await this.setSkillsMetadata(primaryRoot, ref, { aliasId })
  }

  private async setSkillsMetadata(primaryRoot: string, ref: RootRef, patch: { skillsEnabled?: boolean; aliasId?: string }): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => {
      const statuses = await this.reclassify(key)
      const target = resolveRootIndex(statuses, ref)
      if (patch.aliasId !== undefined) validateAliasId(patch.aliasId, statuses.filter((_row, index) => index !== target))
      return await this.persist(key, statuses.map((row, index) => index === target ? { ...row, ...patch } : row))
    })
  }

  /**
   * Move one registration within the display order.
   * @param primaryRoot - the session workspace root the root belongs to.
   * @param ref - which registered root to move.
   * @param beforeRef - the anchor to move in front of; absent moves it to the end.
   * @returns the updated status list.
   * @throws {RootValidationError} `not-found` when either reference matches nothing.
   */
  async move(primaryRoot: string, ref: RootRef, beforeRef?: RootRef): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    if (this.client) return await this.remote('move', [primaryRoot, ref, beforeRef ?? null])
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => {
      const statuses = await this.reclassify(key)
      const targetIndex = resolveRootIndex(statuses, ref)
      const anchorIndex = beforeRef === undefined ? undefined : resolveRootIndex(statuses, beforeRef)
      if (anchorIndex === targetIndex) return statuses
      const target = statuses[targetIndex]!
      const without = statuses.filter((_status, index) => index !== targetIndex)
      const adjustedAnchor = anchorIndex === undefined
        ? without.length
        : anchorIndex - (targetIndex < anchorIndex ? 1 : 0)
      const next = [...without.slice(0, adjustedAnchor), target, ...without.slice(adjustedAnchor)]
      return await this.persist(key, next)
    })
  }

  /**
   * Re-examine every registration of one primary root and persist what the
   * re-examination produced — {@link MultiRootRegistry.refresh} plus one durable
   * write. The recovery path after a directory was restored by hand, and the
   * only read-shaped operation that is allowed to touch the store.
   * @param primaryRoot - the session workspace root to re-check.
   * @returns the refreshed status list.
   */
  async recheck(primaryRoot: string): Promise<readonly RootStatus[]> {
    await this.ensureAuthority()
    if (this.client) return await this.remote('recheck', [primaryRoot])
    this.requireActive()
    const key = primaryKey(primaryRoot)
    return await this.serialize(key, async () => await this.persist(key, await this.reclassify(key)))
  }

  /**
   * The remote control plane's state. `ready` is the only state that admits
   * remote work; every other state is a reason remote is unavailable while
   * the LOCAL registry keeps behaving exactly as without the experiment.
   */
  get remoteStatus(): RemoteStatus {
    return this.remotePlane.status
  }

  /**
   * The validated deployment manifest, once the remote experiment is enabled
   * and the manifest parsed. The tools row builds its connection manager and
   * capability projection from this value. A missing manifest closes
   * admission, including when an existing tool mount is awaiting repair.
   */
  get remoteManifest(): import('./remote/manifest.ts').DeploymentManifest | undefined {
    return this.remotePlane.manifest
  }

  /**
   * The plane's live switch. `remoteEnvironments.enabled` on this row is only
   * the INITIAL value — the remote-tools row's settings switch rewrites it
   * through {@link MultiRootRegistry.configureRemote}. Other rows read this
   * instead of the row config so a dedicated profile's `enabled: true` also
   * serves as their live default.
   */
  private readonly remoteConfig: RemoteConfig | undefined
  /** TEST-ONLY seam: the enumeration the Settings picker reads. */
  private readonly listWslDistributions: (() => Promise<readonly string[]>) | undefined
  /** TEST-ONLY seam: the packaged Bridge installer. */
  private readonly wslBridgeInitializer: typeof import('./remote/initiator/wsl-deployment.ts').initializeWslBridge | undefined

  /** TEST-ONLY: the injected installer, or `undefined` in production. */
  get deployWslBridge(): typeof import('./remote/initiator/wsl-deployment.ts').initializeWslBridge | undefined {
    return this.wslBridgeInitializer
  }

  get remoteEnabled(): boolean {
    return this.remotePlane.enabled
  }

  /** The live custody mode (ADR-0049): personal | team | hardened. */
  get remoteMode(): import('./remote/plane.ts').RemoteMode {
    return this.remotePlane.mode
  }

  /** The loaded manifest digest (personal or deployment), when ready. */
  get remoteManifestDigest(): string | undefined {
    return this.remotePlane.manifestDigest
  }

  get remoteInitiator(): RemoteControlPlane['initiator'] {
    return this.remotePlane.initiator
  }

  /** The current ACKed WSL initiator runtime, if the plane owns one. */
  get remoteWslInitiatorRuntime(): RemoteControlPlane['wslInitiatorRuntime'] {
    return this.remotePlane.wslInitiatorRuntime
  }

  /** The current bound Windows OpenSSH initiator runtime, if the plane owns one. */
  get remoteWindowsOpenSshInitiatorRuntime(): RemoteControlPlane['windowsOpenSshInitiatorRuntime'] {
    return this.remotePlane.windowsOpenSshInitiatorRuntime
  }

  get remoteWindowsPersonalManagementDigest(): string | undefined {
    return this.remotePlane.windowsPersonalManagementDigest
  }

  /** The live Host SSH capability gate; re-inspected for every protected use rather than pinned by the plane. */
  get remotePersonalSshCapability(): ReturnType<typeof inspectSshProfile>['gate'] {
    return inspectSshProfile(this.ctx).gate
  }

  private readonly remoteListeners = new Set<() => void>()

  /** Subscribe to remote plane rebinds and grant removals. */
  onRemoteChange(listener: () => void): () => void {
    this.remoteListeners.add(listener)
    return () => { this.remoteListeners.delete(listener) }
  }

  private notifyRemoteChange(): void {
    this.remotePlane.notifyFollowers()
    for (const listener of this.remoteListeners) {
      try { listener() } catch (error) {
        this.ctx.logger.warn(`multi-root registry: remote-change listener failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** The personal-mode config path, when this row provides one. */
  get remotePersonalPath(): string | undefined {
    return this.remoteConfig?.personalPath
  }

  /** The personal-mode credential root, when this row provides one. */
  get remoteCredentialRoot(): string | undefined {
    return this.remoteConfig?.credentialRoot
  }

  /** Windows only: the previous default personal-config path (migration source). */
  get remoteLegacyPersonalPath(): string | undefined {
    return this.remoteConfig?.legacyPersonalPath
  }

  /** Exact WSL distribution names with a trusted runtime row; paths and pins never leave the Host. */
  get remoteWslRuntimeDistributions(): readonly string[] {
    return Object.keys(this.remoteConfig?.wslRuntimePaths ?? {})
  }

  /**
   * Distribution names with a usable Bridge pin: Host deployment records plus
   * trusted rows that declare one. An untrusted record is reported through
   * the plane's resolution state, so the picker only loses its deployed hint.
   */
  get remoteWslBridgeDistributions(): readonly string[] {
    const fromConfig = Object.entries(this.remoteConfig?.wslRuntimePaths ?? {})
      .filter(([, row]) => row.bridge !== undefined)
      .map(([distribution]) => distribution)
    const path = this.remoteConfig?.personalPath
    if (process.platform !== 'win32' || path === undefined) return fromConfig
    try {
      return [...new Set([...Object.keys(loadWindowsBridgeDeployments(path).deployments), ...fromConfig])]
    } catch {
      return fromConfig
    }
  }

  /**
   * Read-only installed WSL user distributions for the Settings picker. A
   * missing WSL or a failed read is the empty list; no distribution is ever
   * started by this call.
   * @returns the installed user distributions, or `[]` when unavailable.
   */
  async windowsWslDistributions(): Promise<readonly string[]> {
    if (process.platform !== 'win32') return []
    try {
      return this.listWslDistributions === undefined ? await enumerateWslDistributions() : await this.listWslDistributions()
    } catch {
      return []
    }
  }

  /**
   * Re-evaluate the remote plane against new live facts, serialized with
   * every other authority transition: teardown (remote-2 listener / remote
   * domain / follower channel) runs against the old facts, the facts rebind,
   * then the owner or follower remote open runs for the current authority
   * shape. Disabling restores the exact `disabled` state — no remote-2
   * listener and no remote domain stays open — while v1 keeps working.
   */
  async configureRemote(request: import('./remote/plane.ts').RemoteLiveConfig): Promise<void> {
    const next = this.remotePlane.effectiveConfig(request)
    let rebound = false
    await this.serializeAuthority(async () => {
      if (this.disposed) return
      const same = this.remotePlane.enabled === next.enabled && this.remotePlane.mode === next.mode
        // The effective Windows initiator comes from the protected store,
        // never the request — compare the request only against "none".
        && (process.platform === 'win32' || this.remotePlane.matchesInitiator(next.initiator))
      if (same && (!next.enabled || next.manifestPath === undefined || next.manifestPath === this.remotePlane.liveManifestPath)) return
      rebound = true
      this.remotePlane.dropFollower()
      await this.remotePlane.closeOwner()
      this.remotePlane.configure(next)
      if (this.authorityState.kind === 'follower') {
        await this.remotePlane.connectFollower(this.medium!, this.authorityState.epoch, () => this.notifyRemoteChange())
      } else if (this.authorityState.kind === 'active') {
        const epoch = this.operationEpoch!
        await this.remotePlane.openOwner(this.authorityStorageContext, this.medium!, epoch,
          (method, args, digest, signal) => this.dispatchRemote(method as RemoteMethod, args, digest, signal),
          () => !this.disposed && this.authorityState.kind === 'active' && this.operationEpoch === epoch && this.lease !== undefined)
      }
    })
    // Notify only on a real rebind — a no-op read must not re-queue the
    // listener's own sync (it would loop forever).
    if (rebound) this.notifyRemoteChange()
    // A real rebind starts the async Windows initiator resolution; a
    // same-settings configure must not, or refresh/notify would feed back.
    if (rebound && process.platform === 'win32') await this.refreshRemotePersonal()
  }

  /**
   * Personal mode (ADR-0049 §2): before every remote snapshot/list/admit/
   * add/remove on BOTH authority shapes, re-stat the personal config. A
   * changed file reloads in place, keeping the grant domain and live IPC
   * channel. Each request proves the current digest independently.
   */
  async refreshRemotePersonal(): Promise<void> {
    if (this.remotePlane.mode !== 'personal' || !this.remotePlane.enabled) return
    if (process.platform === 'win32') {
      // The Windows resolution runs its own chain outside serializeAuthority —
      // a WSL probe must never hold the local v1 queue.
      if (!this.disposed) await this.remotePlane.refreshWindowsPersonal(() => this.notifyRemoteChange())
      const v1 = this.client, generation = this.connectionGeneration
      if (!this.disposed && v1 !== undefined && this.medium !== undefined && this.authorityState.kind === 'follower') {
        const epoch = this.authorityState.epoch
        await this.remotePlane.connectFollower(this.medium, epoch, () => this.notifyRemoteChange(),
          () => !this.disposed && this.client === v1 && this.connectionGeneration === generation
            && this.authorityState.kind === 'follower' && this.authorityState.epoch === epoch)
      }
      return
    }
    await this.serializeAuthority(async () => {
      if (this.disposed) return
      const result = this.remotePlane.refreshPersonal()
      let reloaded = result === 'reloaded' || result === 'invalid'
      if (result === 'invalid') this.remotePlane.dropFollower()
      if (this.authorityState.kind === 'follower' && this.remotePlane.client === undefined
        && this.remotePlane.manifest !== undefined) {
        const previous = this.remotePlane.status.state
        await this.remotePlane.connectFollower(this.medium!, this.authorityState.epoch, () => this.notifyRemoteChange())
        reloaded ||= previous !== this.remotePlane.status.state
      }
      if (reloaded) this.notifyRemoteChange()
    })
  }

  /** Owner-side injection point for endpoint verification (none ships in G1a). */
  setRemoteEndpointVerifier(verifier: import('./remote/contract.ts').RemoteEndpointVerifier): () => void {
    this.remotePlane.verifier = verifier
    return () => { if (this.remotePlane.verifier === verifier) this.remotePlane.verifier = undefined }
  }

  private remoteFilesServiceValue: import('./remote/files-service.ts').RemoteFilesService | undefined

  /** The `remoteFiles.list` service when the SSH tools row mounted one. */
  get remoteFilesService(): import('./remote/files-service.ts').RemoteFilesService | undefined {
    return this.remoteFilesServiceValue
  }

  /**
   * Attach the browse listing service (ADR-0052 P3). Setting or clearing
   * emits a remote-change notification so live views drop or gain
   * `browseAuthorization`; an unchanged or stale assignment is a no-op.
   */
  setRemoteFilesService(service: import('./remote/files-service.ts').RemoteFilesService): () => void {
    if (this.remoteFilesServiceValue === service) return () => {}
    this.remoteFilesServiceValue = service
    this.notifyRemoteChange()
    return () => {
      if (this.remoteFilesServiceValue !== service) return
      this.remoteFilesServiceValue = undefined
      this.notifyRemoteChange()
    }
  }

  private requireRemote(): void {
    if (this.disposed || this.remotePlane.status.state !== 'ready') {
      throw new RemoteAdmissionError('remote-unavailable', `the remote control plane is ${this.remotePlane.status.state}${this.remotePlane.status.reason === undefined ? '' : `: ${this.remotePlane.status.reason}`}`)
    }
  }

  private remoteEpoch(): string | undefined {
    return this.client !== undefined ? this.remotePlane.client?.epoch : this.operationEpoch
  }

  /**
   * List one primary's remote grants with their live state.
   * @param primaryRoot - the session workspace root (any spelling).
   */
  async remoteList(primaryRoot: string): Promise<RemoteSnapshotReply> {
    await this.ensureAuthority()
    await this.refreshRemotePersonal()
    this.requireRemote()
    const key = primaryKey(primaryRoot)
    if (this.client) return remoteSnapshotSchema.parse(await this.remotePlane.remoteRequest('remote-snapshot', [key])) as RemoteSnapshotReply
    this.requireActive()
    return await this.serialize(key, async () => this.remotePlane.snapshot(key, this.operationEpoch!))
  }

  /**
   * Register one deployment-authorized remote endpoint. Endpoint verification
   * (network I/O) runs OUTSIDE the queue; the manifest binding is re-checked
   * inside it before anything persists.
   */
  async addRemote(primaryRoot: string, ref: RemoteEndpointRef, signal?: AbortSignal): Promise<RemoteSnapshotReply> {
    await this.ensureAuthority()
    await this.refreshRemotePersonal()
    this.requireRemote()
    if (typeof ref?.environmentId !== 'string' || ref.environmentId === '' || typeof ref?.rootId !== 'string' || ref.rootId === '' || Object.keys(ref).length !== 2) {
      throw new RemoteAdmissionError('invalid-arguments', 'a remote endpoint reference is exactly { environmentId, rootId }')
    }
    if (this.client) return remoteSnapshotSchema.parse(await this.remotePlane.remoteRequest('remote-add', [primaryRoot, ref])) as RemoteSnapshotReply
    this.requireActive()
    const key = primaryKey(primaryRoot)
    const verification = signal ?? AbortSignal.timeout(REMOTE_MUTATION_BUDGET_MS)
    const refused = () => new RemoteAdmissionError('endpoint-unverifiable', 'remote registration stopped before commit')
    if (verification.aborted) throw refused()
    const stopped = Promise.withResolvers<never>()
    const onAbort = () => stopped.reject(refused())
    verification.addEventListener('abort', onAbort, { once: true })
    try {
      const verified = await Promise.race([this.remotePlane.verifiedAddTarget(key, ref, verification), stopped.promise])
      const result = await this.serialize(key, async () => {
        if (verification.aborted || this.disposed) throw refused()
        return await this.remotePlane.commitAdd(key, ref, verified.digest, verified.verifiedTarget, this.operationEpoch!, verified.proofs)
      })
      this.notifyRemoteChange()
      return result
    } finally {
      verification.removeEventListener('abort', onAbort)
    }
  }

  /** Remove one remote grant. */
  async removeRemote(primaryRoot: string, ref: RemoteEndpointRef, signal?: AbortSignal): Promise<RemoteSnapshotReply> {
    await this.ensureAuthority()
    await this.refreshRemotePersonal()
    this.requireRemote()
    if (this.client) return remoteSnapshotSchema.parse(await this.remotePlane.remoteRequest('remote-remove', [primaryRoot, ref])) as RemoteSnapshotReply
    this.requireActive()
    const key = primaryKey(primaryRoot)
    const result = await this.serialize(key, async () => {
      if (signal?.aborted) throw new RemoteAdmissionError('authority-timeout', 'remote removal stopped before commit')
      return await this.remotePlane.remove(key, ref, this.operationEpoch!)
    })
    this.notifyRemoteChange()
    return result
  }

  /** Persist a verified redirect without touching a replacement registration. */
  async withholdRemote(primaryRoot: string, ref: RemoteEndpointRef, incarnation: string, signal?: AbortSignal): Promise<void> {
    await this.ensureAuthority()
    await this.refreshRemotePersonal()
    this.requireRemote()
    const key = primaryKey(primaryRoot)
    if (this.client) {
      await this.remotePlane.remoteRequest('remote-withhold', [key, ref, incarnation])
      return
    }
    await this.serialize(key, async () => {
      if (signal?.aborted) throw new RemoteAdmissionError('authority-timeout', 'remote withhold stopped before commit')
      await this.remotePlane.withhold(key, ref, incarnation)
    })
    this.notifyRemoteChange()
  }

  /**
   * Read the Host-local narrowing policy shared by admission and copy hints.
   * @param session - the trusted dispatch session.
   * @param toolName - the trusted dispatch tool name.
   * @returns the effective mode and tool cap, when the session policy resolves.
   */
  remoteToolPolicy(session: RemoteOperationRequest['session'], toolName: string): {
    effectiveMode: 'read-only' | 'workspace-write'
    capped: boolean
  } | undefined {
    const effectiveMode = this.remotePolicyMode(session)
    if (effectiveMode === undefined) return undefined
    return { effectiveMode, capped: this.ctx.multiRootScope.capsTool(toolName) }
  }

  /**
   * The session's live sandbox mode as admission needs it — the SAME resolve
   * for tool requests and UI-sourced reads (no fake tool, no model cap).
   */
  private remotePolicyMode(session: RemoteOperationRequest['session']): 'read-only' | 'workspace-write' | undefined {
    if (session?.header?.cwd === undefined) return undefined
    let policy: SandboxExecutionPolicy | undefined
    try {
      policy = this.ctx.get('sandboxPolicy')?.resolve({ session: session as never }) as SandboxExecutionPolicy | undefined
    } catch { return undefined }
    if (policy?.mode === undefined) return undefined
    return policy.mode === 'read-only' ? 'read-only' : 'workspace-write'
  }

  /**
   * Admit one remote operation at the owner's ordering point, then run its
   * body with a frozen handle that expires when the body settles.
   *
   * Narrowing happens BEFORE any owner call on every Host: a read-only
   * session cannot write, exec, or transfer to a remote root, and a capped
   * tool cannot either — so the owner only ever sees requests the caller's
   * own mode already permits.
   */
  async withRemoteOperation<T>(request: RemoteOperationRequest, body: (operation: RemoteOperation) => T | Promise<T>): Promise<T> {
    return await this.runRemoteOperation(request, body)
  }

  /**
   * The UI admission port for `remoteFiles.list` (ADR-0052 P3): resolves the
   * LIVE session by id, requires its header cwd to be an absolute path (the
   * primary root is host-derived, never client-named), and runs the same
   * ordered read admission as a tool request — with no fake tool name.
   */
  async withRemoteFilesRead<T>(sessionId: string, endpoint: RemoteEndpointRef, body: (operation: RemoteOperation) => T | Promise<T>): Promise<T> {
    const session = this.ctx.get('sessions')?.get(sessionId as SessionId)
    const cwd = session?.header?.cwd
    if (session === undefined || typeof cwd !== 'string' || !isAbsolute(cwd)) {
      throw new RemoteAdmissionError('session-unavailable', 'no live session with an absolute workspace root')
    }
    return await this.runRemoteOperation(
      // The LIVE Session object, not a literal: the policy resolve reads its
      // full identity, while admission still keys on id + header cwd only.
      { consumer: 'files', session: session as unknown as NonNullable<RemoteOperationRequest['session']>, purpose: 'read', endpoints: [endpoint] },
      body,
    )
  }

  /**
   * Admit one remote operation at the owner's ordering point, then run its
   * body with a frozen handle that expires when the body settles.
   *
   * Narrowing happens BEFORE any owner call on every Host: a read-only
   * session cannot write, exec, or transfer to a remote root, and a capped
   * tool cannot either — so the owner only ever sees requests the caller's
   * own mode already permits. UI requests (`consumer: 'files'`) resolve the
   * same live session mode but skip the per-tool cap: a panel read is not a
   * model tool.
   */
  private async runRemoteOperation<T>(
    request: RemoteOperationRequest | {
      readonly consumer: 'files'
      readonly session: NonNullable<RemoteOperationRequest['session']>
      readonly purpose: 'read'
      readonly endpoints: readonly [RemoteEndpointRef]
    },
    body: (operation: RemoteOperation) => T | Promise<T>,
  ): Promise<T> {
    const operationId = randomUUID()
    const isFiles = 'consumer' in request && request.consumer === 'files'
    const trace = (phase: string, detail = '') =>
      this.ctx.logger.debug(`multi-root-workspace remote ${phase}: op=${operationId} epoch=${this.remoteEpoch() ?? '-'}${detail === '' ? '' : ` ${detail}`}`)
    trace('requested', isFiles ? 'consumer=files' : '')
    const deny = (code: string, message: string): never => {
      trace('denied', `code=${code}`)
      throw new RemoteAdmissionError(code, message)
    }
    if (this.disposed) deny('remote-unavailable', 'the registry is disposed')
    await this.ensureAuthority()
    // A deferred Windows tool request cannot admit anything or restart a lost Bridge.
    if (process.platform !== 'win32' || this.remotePlane.status.state !== 'platform-deferred') {
      try { await this.refreshRemotePersonal() } catch { /* a reload failure lands in status.reason below */ }
    }
    if (this.remotePlane.status.state !== 'ready') {
      deny('remote-unavailable', `the remote control plane is ${this.remotePlane.status.state}${this.remotePlane.status.reason === undefined ? '' : `: ${this.remotePlane.status.reason}`}`)
    }
    const effectiveMode = this.remotePolicyMode(request.session)
    if (effectiveMode === undefined) {
      deny('session-policy-unavailable', 'no live sandbox policy could be resolved for this session')
    }
    const toolName = isFiles ? undefined : (request as RemoteOperationRequest).toolName
    const capped = !isFiles && this.ctx.multiRootScope.capsTool(toolName!)
    const key = primaryKey(request.session!.header.cwd)
    const transferToRemote = request.purpose === 'transfer' && request.endpoints[1]?.environmentId !== 'local'
    if (effectiveMode === 'read-only' && (request.purpose === 'write' || request.purpose === 'exec' || transferToRemote)) {
      deny('mode-denies', `a read-only session cannot ${request.purpose === 'transfer' ? 'transfer to a remote root' : `${request.purpose} a remote root`}`)
    }
    if (capped && (request.purpose === 'write' || request.purpose === 'exec' || transferToRemote)) {
      deny('tool-capped', `tool "${toolName}" is capped to read-only and cannot ${request.purpose === 'transfer' ? 'transfer to a remote root' : `${request.purpose} a remote root`}`)
    }
    trace('narrowed')
    const follower = this.client
    const args = { purpose: request.purpose, endpoints: [...request.endpoints], manifestDigest: this.remotePlane.manifestDigest! }
    let followerProofs: import('./remote/plane.ts').WindowsManagedToolProofs | undefined
    if (follower !== undefined && process.platform === 'win32') {
      followerProofs = await this.remotePlane.prepareWindowsManagedToolLinks(args.endpoints.map(({ environmentId }) => environmentId), AbortSignal.timeout(4_000))
      if (this.disposed || this.client !== follower || this.remotePlane.manifestDigest !== args.manifestDigest) {
        deny('config-digest-mismatch', 'the follower remote admission state changed before the owner request')
      }
    }
    const admission = follower !== undefined
      ? remoteAdmitSchema.parse(await this.remotePlane.remoteRequest('remote-admit', [key, args])) as import('./remote/contract.ts').RemoteAdmission
      : await this.admitRemoteOperation(key, args)
    if (admission.epoch !== this.remoteEpoch()) deny('stale-epoch', 'the remote admission epoch does not match the live channel')
    try {
      this.remotePlane.validateWindowsAdmissionCurrent()
      if (follower !== undefined && process.platform === 'win32') {
        if (this.disposed || this.client !== follower || this.remotePlane.manifestDigest !== args.manifestDigest) {
          deny('config-digest-mismatch', 'the follower remote admission state changed before the owner request')
        }
        this.remotePlane.validateWindowsManagedFollowerAdmission(key, args.purpose, admission, followerProofs)
      }
    } catch (error) {
      deny((error as { code?: string }).code ?? 'remote-unavailable', error instanceof Error ? error.message : String(error))
    }
    trace('admitted', 'decision=admit')
    const identity: RemoteOperationIdentity = Object.freeze({
      operationId, purpose: request.purpose,
      ...(isFiles ? { consumer: 'files' as const } : toolName === undefined ? {} : { toolName }),
      sessionId: request.session!.id,
      primaryRoot: key, authorityEpoch: admission.epoch, authorizationFingerprint: admission.authorizationFingerprint, effectiveMode: effectiveMode!,
    })
    let active = true
    const endpoints = Object.freeze([...admission.endpoints])
    const operation: RemoteOperation = Object.freeze({
      identity,
      get endpoints() {
        if (!active) throw new Error('multi-root registry: remote operation admission has expired')
        return endpoints
      },
    })
    try {
      return await body(operation)
    } finally {
      active = false
      trace('expired')
    }
  }

  /**
   * The owner's authoritative local record remote admission binds a `local`
   * endpoint to (ADR-0034): `primary` resolves to the canonical session root,
   * every other id must name an `available` registered root under the live
   * local authority — the state v1 admission revalidates before it answers.
   */
  private admittedLocalRecord(key: string, rootId: string): AdmittedLocalRoot {
    if (rootId === 'primary') return { rootId, path: canonicalRoot(key), access: 'primary', incarnation: key }
    const status = this.available ? this.statusesOf(key).find(entry => entry.aliasId === rootId) : undefined
    if (status === undefined || status.state !== 'available') {
      throw new RemoteAdmissionError('local-root-unavailable', `local root "${rootId}" is not an available registered root of this primary`)
    }
    return { rootId, path: status.path, access: status.access, incarnation: status.id }
  }

  /**
   * Owner-side remote admission at the queue's ordering point: stored roots
   * are reclassified — the live check v1 admission runs — and `local`
   * endpoints resolve through {@link admittedLocalRecord}.
   */
  private async admitRemoteOperation(key: string, args: Parameters<RemoteControlPlane['admit']>[1], signal?: AbortSignal): Promise<import('./remote/contract.ts').RemoteAdmission> {
    const proofSignal = process.platform === 'win32'
      ? AbortSignal.any([AbortSignal.timeout(4_000), ...(signal === undefined ? [] : [signal])])
      : undefined
    const proofs = proofSignal === undefined
      ? undefined
      : await this.remotePlane.prepareWindowsManagedToolLinks(args.endpoints.map(({ environmentId }) => environmentId), proofSignal)
    return await this.serialize(key, async () => {
      if (args.endpoints.some(endpoint => endpoint.environmentId === 'local')) await this.reclassify(key)
      if (proofSignal?.aborted) throw new RemoteAdmissionError('authority-timeout', 'remote admission proof expired before consumption')
      return this.remotePlane.admit(key, args, this.operationEpoch!, rootId => this.admittedLocalRecord(key, rootId), proofs)
    })
  }

  /**
   * Authorize one LOCAL binary write destination for the transfer port
   * (ADR-0034). This is the same fence the filesystem mutations consult, minus
   * the `ctx.fs` call: the named root must be a live `available` registration
   * (or the primary root), its access level must permit a write at the
   * operation's effective session mode, the calling tool must not be capped for
   * additional-root writes, and the returned protected boundaries keep the
   * staging file and the published name out of the DSH home, the storage
   * medium, and the lease directory under every mode.
   *
   * On a follower the local projection is stale by definition, so the
   * authority is issued only against the owner-admitted record carried by
   * the operation's remote admission: the projection must still agree —
   * same path and access, state `available` — or the call fails closed.
   *
   * A transfer must ask again immediately before publication; the authority is
   * a snapshot, never a cached permit.
   * @param primaryRoot - the session's primary root (any spelling).
   * @param rootId - `primary` or the stable alias id of a registered root.
   * @param effectiveMode - the operation's session mode, capped at workspace-write.
   * @param toolName - the dispatching tool, whose per-tool cap narrows additional roots.
   * @param admitted - the owner-admitted local record from the remote admission; required on a follower.
   * @returns the canonical root and the protected boundaries to enforce.
   * @throws {RemoteAdmissionError} with a stable refusal code.
   */
  localTransferDestination(
    primaryRoot: string,
    rootId: string,
    effectiveMode: 'read-only' | 'workspace-write',
    toolName: string,
    admitted?: AdmittedLocalRoot | null,
  ): LocalDestinationAuthority {
    if (this.disposed) throw new RemoteAdmissionError('remote-unavailable', 'the registry is disposed')
    if (typeof rootId !== 'string' || rootId === '') throw new RemoteAdmissionError('invalid-arguments', 'a local transfer destination requires a root id')
    if (admitted !== undefined && admitted !== null && admitted.rootId !== rootId) {
      throw new RemoteAdmissionError('admission-changed', `the admitted local root "${admitted.rootId}" does not match "${rootId}"`)
    }
    if ((admitted === undefined || admitted === null) && this.client !== undefined) {
      throw new RemoteAdmissionError('local-authority-unavailable', 'a follower issues a local transfer authority only against the owner-admitted record')
    }
    if (!this.available) {
      throw new RemoteAdmissionError('local-authority-unavailable', 'the local registry authority is not live; additional roots are not granted here')
    }
    const deny = this.knownProtectedPaths().map(path => path.path)
    if (rootId === 'primary') {
      if (effectiveMode === 'read-only') throw new RemoteAdmissionError('mode-denies', 'a read-only session cannot write into the primary root')
      const root = canonicalRoot(primaryKey(primaryRoot))
      if (admitted !== undefined && admitted !== null && (admitted.access !== 'primary' || !samePath(admitted.path, root))) {
        throw new RemoteAdmissionError('admission-changed', 'the admitted primary root does not match this host\'s authority')
      }
      return { rootId, root: admitted?.path ?? root, access: 'primary', deny }
    }
    const status = this.list(primaryRoot).find(entry => entry.aliasId === rootId)
    if (status === undefined || status.state !== 'available') {
      throw new RemoteAdmissionError('local-root-unavailable', `local root "${rootId}" is not an available registered root of this primary`)
    }
    if (admitted !== undefined && admitted !== null && (!samePath(admitted.path, status.path) || admitted.access !== status.access || admitted.incarnation !== status.id)) {
      throw new RemoteAdmissionError('admission-changed', `the admitted local root "${rootId}" does not match this host's projection`)
    }
    if (effectiveRootAccess(status.access, effectiveMode) === 'read-only') {
      throw new RemoteAdmissionError(
        status.access === 'read-only' ? 'local-destination-read-only' : 'mode-denies',
        status.access === 'read-only'
          ? `local root "${rootId}" is a read-only root and cannot receive a transfer`
          : `a read-only session cannot write into the inherit local root "${rootId}"`,
      )
    }
    if (this.ctx.multiRootScope.capsTool(toolName)) {
      throw new RemoteAdmissionError('tool-capped', `tool "${toolName}" is capped to read-only and cannot write into local root "${rootId}"`)
    }
    return { rootId, root: admitted?.path ?? status.path, access: admitted?.access ?? status.access, deny }
  }

  /** The remote-2 listener's dispatch: same queue, same epoch as v1. */
  private async dispatchRemote(method: RemoteMethod, values: unknown[], manifestDigest?: string, signal?: AbortSignal): Promise<unknown> {
    const args = parseRemoteArguments(method, values)
    if (method === 'hello') return null
    const primary = String(args[0])
    if (!isAbsolute(primary)) throw new RemoteAdmissionError('invalid-arguments', 'remote primary must be absolute')
    // R7: follower-issued requests must see a changed personal file too.
    await this.refreshRemotePersonal()
    this.requireRemote()
    if (this.remotePlane.manifestDigest !== manifestDigest) {
      throw new RemoteAdmissionError('config-digest-mismatch', 'the deployment manifest digest does not match the owner’s')
    }
    const key = primaryKey(primary)
    switch (method) {
      case 'remote-snapshot': return await this.serialize(key, async () => this.remotePlane.snapshot(key, this.operationEpoch!))
      case 'remote-add': return await this.addRemote(primary, args[1] as RemoteEndpointRef, signal)
      case 'remote-remove': return await this.removeRemote(primary, args[1] as RemoteEndpointRef, signal)
      case 'remote-withhold': await this.withholdRemote(primary, args[1] as RemoteEndpointRef, String(args[2]), signal); return null
      case 'remote-admit': return await this.admitRemoteOperation(key, args[1] as Parameters<RemoteControlPlane['admit']>[1], signal)
      default: throw new RemoteAdmissionError('unknown-method', `unsupported remote method ${method}`)
    }
  }

  /**
   * Observe registry changes.
   * @param listener - called with the Registry key (`primaryKey()`, case-folded on Windows) after each durable change.
   * @returns the disposer that stops observing.
   */
  onChange(listener: (primaryRoot: string) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * The scope the registry publishes: only usable roots, in registry order.
   * @param primaryRoot - the session workspace root (any spelling).
   * @returns the canonical paths of every `available` root.
   */
  granted(primaryRoot: string): readonly string[] {
    return this.ctx.multiRootScope.snapshot({ workspaceRoot: primaryRoot, mode: 'workspace-write' }).additionalRoots
  }

  /**
   * The scope the registry publishes: only usable roots, in registry order.
   * @param policy - the per-call policy; its Session origin is the primary root.
   * @returns the granted canonical roots.
   */
  grantedFor(policy: SandboxExecutionPolicy): readonly string[] {
    return this.granted(policyOriginRoot(this.ctx, policy))
  }

  /** Classify one stored record set and cache it. */
  private accept(key: string, record: PersistedPrimaryRoot): readonly RootStatus[] {
    const statuses = this.classify(key, record)
    this.cache.set(key, statuses)
    this.publish(key, statuses)
    return statuses
  }

  /**
   * The pure half of {@link accept}: classification plus the over-limit
   * warning, without writing the cache or the scope. {@link openDomain}
   * staging uses it so a half-opened domain cannot materialize rows.
   */
  private classify(key: string, record: PersistedPrimaryRoot): readonly RootStatus[] {
    const statuses = classifyStoredRoots(canonicalRoot(key), record.roots.map(toRegisteredRoot), process.platform, this.knownProtectedPaths())
    // A historical over-limit store (the limit was lowered, or the document
    // was edited by hand) is never truncated and keeps granting exactly what
    // classification grants; it is reported once per key instead.
    if (statuses.length > this.maxRoots && !this.warnedOverLimit.has(key)) {
      this.warnedOverLimit.add(key)
      this.ctx.logger.warn(
        `multi-root-workspace: ${statuses.length} roots are stored for ${key}, above the configured limit `
        + `of ${this.maxRoots}; all of them stay granted, only new adds are refused`,
      )
    }
    return statuses
  }

  /**
   * The statuses of one key, from memory where possible: the cache, else what
   * storage holds, else empty. A cached answer is never re-checked here — that
   * is {@link MultiRootRegistry.reclassify}, which the read surfaces and
   * {@link MultiRootRegistry.refresh} call deliberately.
   */
  private statusesOf(key: string): readonly RootStatus[] {
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    const found = this.lookupRecords(key)
    if (found === undefined) return []
    return this.accept(key, found.record)
  }

  /**
   * The stored record set of one key: `{ record, migrated: false }` when the
   * spelling key holds it; `{ record, migrated: true }` when only the legacy
   * CANONICAL key does — stores written before the upstream primary spelling
   * became the key (v0.1.14 and earlier). The fallback follows the CURRENT
   * resolution ONLY for such a not-yet-migrated store; the first serialized
   * access copies the record forward under the spelling key (see
   * {@link reclassify}), after which resolution can never re-key a grant.
   * `undefined` when there is no record (or when the store itself could not
   * be read: an unusable store reads as "nothing registered" so reads stay
   * answerable and the surfaces can explain the situation, while every write
   * fails loudly in `requireTable()`).
   */
  private lookupRecords(key: string): { readonly record: PersistedPrimaryRoot; readonly migrated: boolean } | undefined {
    if (this.authorityState.kind !== 'active') return undefined
    try {
      const record = this.table?.get(key)
      if (record !== undefined) return { record, migrated: false }
      // v0.1.14 stored the exact `canonicalRoot()` spelling (not case-folded).
      const legacy = canonicalRoot(key)
      if (legacy === key) return undefined
      const migrated = this.table?.get(legacy)
      return migrated === undefined ? undefined : { record: migrated, migrated: true }
    }
    catch (error) {
      if (unknownStorageState(error)) this.enterStorageFailed('registry storage state cannot be confirmed; restart and reconcile', 'quarantine')
      throw error
    }
  }

  /**
   * Re-classify one key from its stored records: every directory is `stat`ed
   * again and every path is resolved again against its recorded canonical
   * directory. Updates the cache, republishes the scope, and returns the new
   * list — the shared body of the read-path re-checks.
   */
  private async reclassify(key: string): Promise<readonly RootStatus[]> {
    const found = this.lookupRecords(key)
    if (found === undefined) {
      this.cache.set(key, [])
      this.publish(key, [])
      return []
    }
    if (found.migrated) {
      // Copy the legacy canonical-keyed record forward under the spelling
      // key — the migration window closes at this first serialized access.
      // The old entry stays untouched (it may still serve a spelling that
      // resolves to the same canonical); the unknown-result handling is the
      // same as persist().
      try { await this.requireTable().put(key, found.record) }
      catch (error) {
        if (unknownStorageState(error)) this.enterStorageFailed('registry write result is unknown; restart and reconcile durable state', 'quarantine')
        throw error
      }
    }
    return this.accept(key, found.record)
  }

  /**
   * Persist one status list, then republish it into the scope and to listeners.
   * The durable write happens first: a failed write must not leave the running
   * scope granting something storage does not hold.
   */
  private async persist(key: string, statuses: readonly RootStatus[]): Promise<readonly RootStatus[]> {
    const table = this.requireTable()
    const durable = persistedPrimaryRoot.parse({ roots: migrateRootSkills(statuses.map(toPersistedRoot)) })
    try {
      // Keep an empty spelling-keyed record as a durable migration marker.
      // Deleting it would let lookupRecords() restore the legacy canonical
      // entry (which may still serve another primary), reviving removed grants.
      // The complete document is validated above; absent legacy grant fields
      // stay absent rather than becoming schema-invalid empty strings.
      await table.put(key, durable)
    } catch (error) {
      if (unknownStorageState(error)) this.enterStorageFailed('registry write result is unknown; restart and reconcile durable state', 'quarantine')
      throw error
    }
    const classified = statuses.length === 0 ? [] : classifyStoredRoots(canonicalRoot(key), durable.roots.map(toRegisteredRoot), process.platform, this.knownProtectedPaths())
    this.cache.set(key, classified)
    this.publish(key, classified)
    return classified
  }

  /**
   * Run one job after every store job already queued. The whole
   * read → validate → write sequence belongs inside the job:
   * the storage domain serializes individual writes, so without this the loser
   * of a race reads a snapshot that is already stale and writes it back.
   */
  private async serialize<T>(key: string, job: () => T | Promise<T>): Promise<T> {
    const previous = this.operationChain
    const run = previous.then(job)
    // The tail must never reject: a failed operation must not poison the queue
    // for the operations behind it.
    const tail = run.then(() => undefined, () => undefined)
    this.operationChain = tail
    this.chains.set(key, tail)
    try {
      return await run
    } finally {
      // Drop the chain once it is idle, so a long-lived process does not keep
      // one entry per workspace it ever touched.
      if (this.chains.get(key) === tail) this.chains.delete(key)
    }
  }

  /**
   * Push one status list into the scope and notify listeners.
   *
   * What is published is the effective GRANT — membership requires
   * `available`, so a withheld registration can never reach a provider as a
   * grant. Withheld entries still publish for their DENY boundary alone;
   * that includes `membership-conflict` records, whose recorded grant is
   * intact and trustworthy even though their membership cannot stand. When
   * the grant and the withheld set are unchanged (the common case for a
   * read-path refresh on a
   * healthy workspace) the scope is left alone and no listener fires: a refresh
   * exists to keep the two in sync, not to churn on every listing — and, since
   * the scope rebuilds its root table on each call, skipping the no-op write is
   * also what keeps the read path cheap.
   *
   * Available roots keep registry order: instruction discovery consumes them
   * under a shared byte budget, so a move must update the live scope immediately.
   * Aliases and no-op moves still leave the signature unchanged.
   */
  private readonly metadataPublished = new Map<string, string>()

  private publish(key: string, statuses: readonly RootStatus[]): void {
    const withheld = statuses.filter(status => status.state !== 'available')
    // Access AND invalidReason are part of the signature: an access change IS
    // a grant change and must republish, and a flip between structural
    // `invalid` and `membership-conflict` changes whether the recorded
    // boundary still denies — while aliases still produce an identical
    // signature.
    const signature = [
      ...statuses.filter(status => status.state === 'available').map(status => `available:${status.access}:${recordedGrantOf(status)}`),
      ...withheld.map(status => `${status.state}:${status.invalidReason ?? ''}:${status.access}:${status.path}:${recordedGrantOf(status) ?? ''}`),
    ].join('\n')
    // A key with nothing published yet reads as the empty signature: the very
    // first classification of an empty key must not "publish" an empty grant
    // (and fire every listener) for a set that was already empty.
    const previousMetadata = this.metadataPublished.get(key)
    const metadata = JSON.stringify(statuses)
    this.metadataPublished.set(key, metadata)
    if ((this.published.get(key) ?? '') === signature) {
      if (previousMetadata !== metadata && (previousMetadata !== undefined || statuses.length > 0)) {
        this.operationRevision++
        this.deliverNotifications(key)
      }
      return
    }
    // An empty signature is the absent key — `published` maps to scope content.
    if (signature === '') this.published.delete(key)
    else this.published.set(key, signature)
    this.operationRevision++
    const effective = this.projectRoots(statuses)
    this.ctx.multiRootScope.setAdditionalRoots(key, effective)
    if (withheld.length > 0) {
      this.ctx.logger.warn(
        `multi-root-workspace: ${withheld.length} registered root(s) of ${key} are not writable right now`
        + ` (${withheld.map(status => `${status.path}: ${status.state}`).join(', ')});`
        + ' they stay registered and are reported by /workspace-folders',
      )
    }
    this.deliverNotifications(key)
  }

  private projectRoots(statuses: readonly RootStatus[]) {
    return statuses.flatMap(status => {
      const recorded = recordedGrantOf(status)
      // A structurally `invalid` record publishes NOTHING — not even its deny
      // boundary: a record too corrupt to parse cannot state a trustworthy
      // restriction, so under Full-access its former path becomes
      // ambient-writable again. The trustworthy-boundary verdicts are
      // different — `membership-conflict` and `protected-path` both carry an
      // intact recorded grant, so they still publish — withheld, deny-only —
      // and a read-only boundary inside a covering grant stays denied. The
      // tradeoff is recorded in ADR-0017 (失效登记的负授权修订 and its
      // membership-conflict amendment) and ADR-0027.
      if ((status.state === 'invalid' && status.invalidReason === undefined) || recorded === undefined) return []
      return [{
        id: status.id,
        path: status.path,
        recordedPath: recorded,
        access: status.access,
        ...(status.state === 'available' ? {} : { withheld: true }),
        ...(status.alias === undefined ? {} : { alias: status.alias }),
      }]
    })
  }

  private snapshotOf(primary: string): Snapshot {
    return snapshotSchema.parse({ protocol: 1, store: this.medium!.id, epoch: this.operationEpoch!,
      revision: this.operationRevision, primary, roots: this.cache.get(primary) ?? [], available: this.authorityState.kind === 'active' })
  }

  private async captureSnapshot(primary: string): Promise<Snapshot> {
    const key = primaryKey(primary)
    return await this.serialize(key, async () => {
      this.requireActive()
      await this.reclassify(key)
      return this.snapshotOf(key)
    })
  }

  private notifyShared(key: string) {
    if (this.server && this.authorityState.kind === 'active') this.server.changed(this.snapshotOf(key))
  }

  /** Depth of {@link commit}; nested calls share the outer round's buffers. */
  private commitDepth = 0
  /** Keys whose publish inside a commit produced deferred notifications, first-seen order. */
  private readonly commitNotifications = new Set<string>()

  /**
   * Run `body` as one Registry commit: scope writes inside it go through
   * `multiRootScope.batch`, and the `notifyShared` broadcasts plus Registry
   * listener calls `publish()` produces are collected per key instead of
   * delivered. When the OUTERMOST commit ends — also when `body` throws — the
   * scope batch flushes first, then the broadcasts go out in first-seen key
   * order, then the listeners: no synchronous callback can observe a
   * half-committed state.
   */
  private commit<T>(body: () => T): T {
    this.commitDepth++
    try {
      return this.ctx.multiRootScope.batch(body)
    } finally {
      if (--this.commitDepth === 0) {
        const keys = [...this.commitNotifications]
        this.commitNotifications.clear()
        for (const key of keys) this.notifyShared(key)
        for (const key of keys) for (const listener of this.listeners) listener(key)
      }
    }
  }

  /** Deliver one key's notifications now, or collect them inside a commit. */
  private deliverNotifications(key: string): void {
    if (this.commitDepth > 0) { this.commitNotifications.add(key); return }
    this.notifyShared(key)
    for (const listener of this.listeners) listener(key)
  }

  /** Narrow owner rows for this Host, identically for projection and admission. */
  private localSnapshotRoots(snapshot: Snapshot): RootStatus[] {
    return markProtectedPaths(
      snapshotRoots(snapshot),
      // The owner's classification used the OWNER's protected set; this
      // follower re-marks every row against its own, so a row inside the
      // follower's own home is withheld here even when the owner granted it.
      this.knownProtectedPaths(),
    )
  }

  private applySnapshot(snapshot: Snapshot) {
    if (!this.client || snapshot.store !== this.medium?.id || snapshot.epoch !== this.client.epoch) return
    const previous = this.remoteRevisions.get(snapshot.primary) ?? -1
    if (snapshot.revision < previous) return
    this.remoteRevisions.set(snapshot.primary, snapshot.revision)
    const rows = this.localSnapshotRoots(snapshot)
    // One commit per key: the projection and the authority fact land together,
    // so a subscriber never sees roots without their authority (or vice versa).
    this.commit(() => {
      this.cache.set(snapshot.primary, rows)
      this.publish(snapshot.primary, rows)
      this.ctx.multiRootScope.setRegistryAuthority(snapshot.available)
    })
    this.remoteProjectionReady = snapshot.available
    // An owner broadcast carries a complete snapshot too, so it settles the key.
    this.pendingSync.delete(snapshot.primary)
  }

  private remoteUnavailable() {
    try {
      this.connectionGeneration++
      this.client = undefined
      this.remotePlane.dropFollower()
      this.remoteRevisions.clear()
      this.pendingSync.clear()
      this.authorityState = { kind: 'contended' }
      this.ctx.multiRootScope.setRegistryAuthority(false)
      if (!this.remoteProjectionReady) return
      this.remoteProjectionReady = false
      // Keep recorded negative boundaries and Files' lexical deny information.
      for (const [primary, rows] of this.cache) this.withholdScope(primary, rows)
    } finally { this.recovery.arm(); this.noteRecoveryTransition() }
  }

  /**
   * Resynchronize each still-pending tracked primary outside the authority
   * queue: per-key snapshots through the live client. A failed key stays in
   * `pendingSync` for the next tick; a lost connection abandons the round —
   * `remoteUnavailable` already emptied the set.
   */
  private async syncProjection(): Promise<void> {
    for (const key of [...this.pendingSync]) {
      try { await this.remoteSnapshot('snapshot', [key]) }
      catch { if (!this.client) break }
    }
  }

  /**
   * Write one key's withheld-only projection into the scope, keeping
   * `published` truthful: the signature records what the scope HOLDS, never
   * what `publish()` last computed — a withheld signature can never equal a
   * publish signature, so an empty snapshot afterwards really writes the
   * retraction. A repeated write of the same withheld projection is a no-op
   * (the same-signature skip is also the republish gate of a repeated
   * downgrade). `metadataPublished` is untouched: a withheld write announces
   * nothing to the Registry view.
   */
  private withholdScope(key: string, rows: readonly RootStatus[]): void {
    const roots = this.projectRoots(rows).map(root => ({ ...root, withheld: true }))
    const signature = roots.length === 0 ? '' : `\u0000withheld\n${JSON.stringify(roots)}`
    if ((this.published.get(key) ?? '') === signature) return
    if (signature === '') this.published.delete(key)
    else this.published.set(key, signature)
    this.ctx.multiRootScope.setAdditionalRoots(key, roots)
  }

  /** One request whose answer is NOT a snapshot; the caller validates it. */
  private async remoteValue(method: Method, args: unknown[]): Promise<unknown> {
    const client = this.client, generation = this.connectionGeneration
    if (!client) throw new Error('registry authority is unavailable')
    const value = await client.request(method, args)
    if (generation !== this.connectionGeneration || client !== this.client) {
      client.close()
      throw new Error('stale registry connection or authority epoch')
    }
    return value
  }

  private async remoteSnapshot(method: Method, args: unknown[]): Promise<Snapshot> {
    const client = this.client, generation = this.connectionGeneration
    if (!client) throw new Error('registry authority is unavailable')
    const value = await client.request(method, args)
    let snapshot: Snapshot
    try { snapshot = snapshotSchema.parse(value) }
    catch (error) { client.close(); throw error }
    if (generation !== this.connectionGeneration || client !== this.client || snapshot.store !== this.medium?.id || snapshot.epoch !== client.epoch || snapshot.primary !== primaryKey(String(args[0]))) {
      client.close(); throw new Error('stale registry connection or authority epoch')
    }
    this.applySnapshot(snapshot)
    return snapshot
  }

  private async remote(method: Method, args: unknown[]): Promise<readonly RootStatus[]> {
    await this.remoteSnapshot(method, args)
    return this.list(String(args[0]))
  }

  private async dispatchShared(method: Method, values: unknown[]): Promise<unknown> {
    const args = parseArguments(method, values)
    const primary = String(args[0])
    if (!isAbsolute(primary)) throw new Error('registry primary must be absolute')
    if (method === 'snapshot' || method === 'admit') return this.captureSnapshot(primary)
    if (method === 'probeAdd') return await this.probeAdd(primary, String(args[1]))
    if (method === 'addNew') return await this.addNew(primary, args[1] as AddNewRootOptions)
    if (method === 'removeForDeletedWorktree') return await this.removeForDeletedWorktree(primary, args[1] as DeletedWorktreeOptions)
    if (method === 'worktreeSidecar') return await this.worktreeSidecar(primary, args[1] as WorktreeSidecarOperation)
    // Only authenticated Host facades reach this dispatch; browsers still send
    // sessionId to their own Host, never a primary supplied by the browser.
    const ref = args[1] as RootRef
    switch (method) {
      case 'add': await this.add(primary, args[1] as AddRootInput); break
      case 'removeAt': await this.removeAt(primary, ref); break
      case 'setAccess': await this.setAccess(primary, ref, args[2] as RootAccess); break
      case 'setAlias': await this.setAlias(primary, ref, args[2] === null ? undefined : args[2] as string); break
      case 'setSkillsEnabled': await this.setSkillsEnabled(primary, ref, args[2] as boolean); break
      case 'setAliasId': await this.setAliasId(primary, ref, args[2] as string); break
      case 'move': await this.move(primary, ref, args[2] === null ? undefined : args[2] as RootRef); break
      case 'recheck': await this.recheck(primary); break
      default: throw new Error('unsupported registry method')
    }
    return this.captureSnapshot(primary)
  }

  /**
   * The open table.
   * @returns the live table.
   * @throws {RootValidationError} `registry-contended` when another DSH process
   *   owns the store, `storage-unavailable` when the store could not be opened,
   *   or an error when the service has not started.
   */
  private requireTable(): KvTable<string, PersistedPrimaryRoot> {
    if (this.authorityState.kind === 'follower') throw new Error('a follower never opens registry storage')
    if (this.authorityState.kind === 'contended') {
      throw new RootValidationError('registry-contended', REGISTRY_CONTENDED_MESSAGE)
    }
    if (this.authorityState.kind === 'config-invalid') {
      throw new RootValidationError(
        'config-invalid',
        `the root registry configuration is invalid (${this.authorityState.reason}); no additional root is granted`,
      )
    }
    if (this.authorityState.kind === 'storage-failed') {
      throw new RootValidationError(
        'storage-unavailable',
        `the root registry store is unavailable (${this.authorityState.reason}); `
        + 'remove or repair $DSH_HOME/storages/' + DOMAIN_NAME + '.json and restart dsh',
      )
    }
    if (this.table === undefined) throw new Error('multi-root registry is not started yet')
    return this.table
  }

  /**
   * Reject mutations unless this process is the Registry Authority.
   * Called before path validation so a contended process never mis-reports
   * `missing` / `not-absolute` for a directory it is not allowed to register.
   */
  private requireActive(): void {
    this.requireTable()
  }

  /**
   * Acquire the store-wide lease if this process does not already hold it, then
   * open the domain from disk. Idempotent while active. A contended process
   * retries here (the command `list` and the panel Retry button both call
   * {@link MultiRootRegistry.refresh}).
   */
  private async ensureAuthority(options: { background?: boolean } = {}): Promise<void> {
    try { await this.serializeAuthority(async () => {
      // The teardown queues behind any acquisition, so a disposer that ran
      // first must not be followed by a new medium nobody will ever close.
      if (this.disposed) return
      if (this.authorityState.kind === 'active' || this.client !== undefined) return
      // A config-invalid registry is terminally fail-closed: no lease, no domain.
      if (this.authorityState.kind === 'config-invalid') return
      // `config` needs a row change and `quarantine` a restart: neither retries.
      if (this.authorityState.kind === 'storage-failed' && this.authorityState.recovery !== 'retryable') return
      const startup = installedAuthority(this.authorityStorageContext)
      if (startup) {
        // Supervised installation owns this Context even on failure. A legacy
        // caller has no live origin or confirmation port and cannot use it.
        try {
          const failure = await activateInstalledAuthority(this.authorityStorageContext, startup, this.sharedStorageRoot, this.maxRoots)
          this.enterStorageFailed(failure ?? 'legacy registry disabled for managed Authority', 'config')
          if (!failure && startup.host && this.ctx.get('fs') && this.ctx.get('sandbox')) {
            const { getProductionRuntime } = await import('./production/runtime.ts')
            const assembled = await getProductionRuntime(this.authorityStorageContext)
            if (!assembled.ok) this.enterStorageFailed(assembled.error.code, 'config')
          }
        } catch {
          this.enterStorageFailed('managed Authority unavailable', 'config')
        }
        return
      }
      if (this.lease !== undefined) {
        // An opened domain with an unknown durable result is quarantined until
        // restart; reopening in place could grant a different memory snapshot.
        if (this.domain !== undefined) return
        await this.openDomain()
        return
      }
      const leasePath = this.leasePath
      if (leasePath === undefined || leasePath === '') {
        this.enterStorageFailed(
          `${DOMAIN_NAME}: leasePath is not configured; set it next to storage-json.root `
          + `(default $DSH_HOME/storages/${DOMAIN_NAME}.lock)`,
          'config',
        )
        return
      }
      if (!isAbsolute(leasePath)) {
        this.enterStorageFailed(`${DOMAIN_NAME}: leasePath must be an absolute path`, 'config')
        return
      }
      if (this.medium === undefined) {
        try {
          // Absent or empty was refused `config-invalid` in the constructor.
          if (!isAbsolute(this.sharedStorageRoot!)) throw new SharedConfigError('sharedStorageRoot must be absolute')
          const medium = storeIdentity(this.sharedStorageRoot!)
          if (storeIdentity(dirname(leasePath)).id !== medium.id || basename(leasePath) !== `${DOMAIN_NAME}.lock`) throw new SharedConfigError('shared registry requires its canonical medium lock, without alternate lock names')
          this.medium = medium
        } catch (error) { this.enterStorageFailed(String(error), error instanceof SharedConfigError ? 'config' : 'retryable'); return }
      }
      if (legacyWriterBlocked(this.medium.root)) {
        this.enterStorageFailed('managed installation requires supervised startup', 'config')
        return
      }
      try {
        this.lease = await RegistryAuthorityLease.acquire(leasePath)
      } catch (error: unknown) {
        if (error instanceof RegistryLeaseContendedError) {
          this.enterContended()
          if (this.medium !== undefined) {
            // A holder can still be loading its domain. Bound startup waiting;
            // never release/steal its lease or spin from invalidation callbacks.
            for (const delay of options.background ? [0] : [0, 50, 150]) {
              if (delay) await new Promise(resolve => setTimeout(resolve, delay))
              if (this.disposed) return
              const generation = ++this.connectionGeneration
              const controller = new AbortController()
              this.connectionAbort = controller
              let adopted = false
              try {
                const client = await AuthorityClient.connect(this.medium.endpoint, this.medium.id, this.maxRoots,
                  snapshot => { if (adopted && generation === this.connectionGeneration) this.applySnapshot(snapshot) },
                  () => { if (adopted && generation === this.connectionGeneration) this.remoteUnavailable() },
                  controller.signal,
                  this.promptsRoot ?? null)
                if (this.disposed || generation !== this.connectionGeneration) { client.close(); return }
                this.client = client; adopted = true
                this.connectionFailure = undefined
                this.authorityState = { kind: 'follower', epoch: client.epoch! }
                // Recovery completes only after the tracked projections sync;
                // with nothing to sync the connection alone is enough.
                this.pendingSync = new Set(this.cache.keys())
                if (this.pendingSync.size === 0) {
                  this.ctx.multiRootScope.setRegistryAuthority(true)
                  this.remoteProjectionReady = true
                }
                // The remote-2 channel shares the v1 epoch; it dies with it.
                await this.remotePlane.connectFollower(this.medium, client.epoch!, () => this.notifyRemoteChange())
                // Remote tools can mount when the follower plane becomes ready.
                this.notifyRemoteChange()
                this.recovery.kick()
                break
              } catch (error) { this.connectionFailure = String(error) /* Never open a follower domain. */ }
              finally { if (this.connectionAbort === controller) this.connectionAbort = undefined }
            }
          }
          return
        }
        this.enterStorageFailed(
          `${DOMAIN_NAME}: cannot acquire the registry lease: `
          + `${error instanceof Error ? error.message : String(error)}`,
          'retryable',
        )
        return
      }
      await this.openDomain()
    })
    } finally { this.recovery.arm(); this.noteRecoveryTransition() }
  }

  /**
   * Open the domain under an already-held lease and publish every stored root.
   * On failure the lease is kept so a later refresh can retry the open without
   * letting a second process grant from a stale snapshot.
   */
  private async openDomain(): Promise<void> {
    // The installer creates its reservation under this same lock. Recheck
    // after acquisition, including retries of a previously failed open.
    if (legacyWriterBlocked(this.medium!.root)) {
      const lease = this.lease
      this.lease = undefined
      await lease?.release()
      this.enterStorageFailed('managed installation requires supervised startup', 'config')
      return
    }
    let domain
    try {
      domain = await openAuthorityStorage(this.authorityStorageContext, this.medium!.root, multiRootDomainSpec)
    } catch (error: unknown) {
      const reason = `${DOMAIN_NAME}: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}`
      if (this.lastOpenFailure !== reason) {
        this.lastOpenFailure = reason
        this.ctx.logger.error(
          `multi-root-workspace: cannot open the root registry store (${DOMAIN_NAME});`
          + ' no additional root is granted until it is repaired or removed:'
          + ` ${reason}`,
        )
      }
      this.enterStorageFailed(reason, 'retryable')
      return
    }
    const epoch = randomUUID()
    // This attempt's private staging: the migrate + classify results stay in
    // local state so a failed attempt moves no cache entry, scope row, or
    // notification away from the last committed projection.
    const staged = new Map<string, readonly RootStatus[]>()
    let table: KvTable<string, PersistedPrimaryRoot>
    try {
      table = domain.table(TABLE_NAME)
      // Skills migrations serialize here without `serialize`: nobody can hold
      // the table yet — local callers queue behind `authorityChain`, and the
      // listener serving IPC does not exist until the commit below.
      for (const [primaryRoot, record] of table.entries()) {
        const migrated = { roots: migrateRootSkills(record.roots) }
        let accepted = record
        if (JSON.stringify(migrated) !== JSON.stringify(record)) {
          try { await table.put(primaryRoot, migrated); accepted = migrated }
          catch (error: unknown) {
            // An opened domain with an unknown durable result is quarantined
            // until restart; reopening could grant a different snapshot.
            if (unknownStorageState(error)) { this.domain = domain; this.enterStorageFailed('Skills migration result is unknown; restart and reconcile', 'quarantine'); return }
            this.ctx.logger.warn(`multi-root skills: metadata migration failed; Skills remain withheld: ${String(error)}`)
          }
        }
        // Stored keys are themselves upstream spellings — re-keyed, never re-resolved.
        const key = primaryKey(primaryRoot)
        staged.set(key, this.classify(key, accepted))
      }
    } catch (error) {
      if (unknownStorageState(error)) { this.domain = domain; this.enterStorageFailed('registry storage state cannot be confirmed; restart and reconcile', 'quarantine'); return }
      try { await domain.close() } catch { /* a failed attempt still releases the medium */ }
      throw error
    }
    let server: AuthorityServer | undefined
    if (this.medium !== undefined) {
      try {
        server = await AuthorityServer.listen(this.medium.endpoint, this.medium.id, epoch, this.maxRoots,
          (method, args) => this.dispatchShared(method, args),
          { promptsRoot: this.promptsRoot ?? null })
      } catch (error) {
        await domain.close()
        this.enterStorageFailed(`cannot start shared registry: ${String(error)}`, 'retryable')
        return
      }
    }
    const openRemoteOwner = async (): Promise<void> => {
      if (this.medium === undefined) return
      // The remote-2 entry is a SECOND listener on the derived endpoint: an
      // owner that never enables remote simply has no `.r1.sock`, which is
      // exactly what a remote-capable follower reports as
      // `owner-without-remote-protocol`. Remote failures degrade only remote.
      await this.remotePlane.openOwner(this.authorityStorageContext, this.medium, epoch,
        (method, args, digest, signal) => this.dispatchRemote(method as RemoteMethod, args, digest, signal),
        () => !this.disposed && this.authorityState.kind === 'active' && this.operationEpoch === epoch && this.lease !== undefined)
      // Remote tools can mount when the owner plane becomes ready.
      this.notifyRemoteChange()
    }
    if (process.platform !== 'win32') await openRemoteOwner()
    // One synchronous commit: the domain/table/epoch/authority assignments,
    // the cache swap, the per-key publishes over the OLD ∪ NEW key union
    // (a key deleted from disk is published empty), and the authority fact
    // all land before any subscriber, broadcast, or listener runs.
    this.commit(() => {
      this.domain = domain
      this.table = table
      this.operationEpoch = epoch
      this.operationRevision = 0
      this.authorityState = { kind: 'active' }
      this.loggedContended = false
      this.server = server
      const earlier = new Set(this.cache.keys())
      this.cache.clear()
      for (const [key, statuses] of staged) this.cache.set(key, statuses)
      for (const key of new Set([...earlier, ...staged.keys()])) this.publish(key, staged.get(key) ?? [])
      // Authority is published only AFTER every stored root reached the scope:
      // between acquisition and this line the scope must still read
      // `unavailable`, so a Full-access call can never race a half-published
      // registry into an ambient grant.
      this.ctx.multiRootScope.setRegistryAuthority(true)
      this.lastOpenFailure = undefined
    })
    // Windows admission proves the committed v1 epoch. Opening it before
    // publication leaves a promoted follower waiting for an unrelated refresh.
    if (process.platform === 'win32' && !this.disposed) await openRemoteOwner()
  }

  /** Fail closed: empty scope, no table, contended state. */
  private enterContended(): void {
    this.operationEpoch = undefined
    this.remoteUnavailable()
    this.ctx.multiRootScope.setRegistryAuthority(false)
    this.table = undefined
    this.authorityState = { kind: 'contended' }
    if (!this.loggedContended) {
      this.loggedContended = true
      this.ctx.logger.warn(
        'multi-root-workspace: registry lease is held by another DSH process;'
        + ' additional roots are not granted here until it exits and this process refreshes',
      )
    }
  }

  /** Fail closed: empty scope, no table, storage-failed state. The lease, if held, stays. */
  private enterStorageFailed(reason: string, recovery: StorageFailureRecovery): void {
    reason = sanitizeDiagnosticText(reason)
    this.operationEpoch = undefined
    this.ctx.multiRootScope.setRegistryAuthority(false)
    // Retain negative boundaries and cached lexical paths on uncertainty.
    for (const [key, rows] of this.cache) this.withholdScope(key, rows)
    this.server?.close(); this.server = undefined
    this.remotePlane.ownerFailed(reason)
    this.table = undefined
    this.authorityState = { kind: 'storage-failed', reason, recovery }
    this.noteRecoveryTransition()
  }

  /** Drop every grant this process has published. Idempotent. */
  private withdrawPublished(): void {
    for (const key of this.published.keys()) {
      this.ctx.multiRootScope.setAdditionalRoots(key, [])
    }
    this.published.clear()
    this.metadataPublished.clear()
    this.cache.clear()
  }

  /**
   * Drain every queued mutation, close the domain, then release the kernel
   * lease — in that order, and inside the authority-transition queue.
   *
   * The order is the invariant, not a detail. The lease is what makes "the
   * store is mine" true, so it must outlive every write this process will ever
   * make, including the queued writes `close()` itself drains: a successor that
   * acquired the lease and opened the medium in the window between a release
   * and a `put()` would read a snapshot missing that mutation. Running the
   * whole teardown through {@link MultiRootRegistry.serializeAuthority} is the
   * other half: a `refresh()` that is mid-flight when the fiber disposes must
   * not finish by opening a domain and a lease that nothing will ever close.
   */
  private async releaseAuthority(): Promise<void> {
    this.disposed = true
    if (process.platform === 'win32') {
      // Invalidate any queued initiator resolution and retire a published
      // identity so a bound runtime does not outlive this Host.
      const published = this.remotePlane.initiator !== undefined
      this.remotePlane.configure({ enabled: false, mode: 'personal' })
      if (published) this.notifyRemoteChange()
    }
    this.connectionGeneration++
    this.recovery.dispose()
    // Aborted BEFORE queueing behind `authorityChain`: the in-flight handshake
    // this teardown would otherwise wait out ends immediately.
    this.connectionAbort?.abort()
    this.client?.close(); this.client = undefined
    this.remotePlane.dropFollower()
    await this.serializeAuthority(async () => {
      if (installedAuthority(this.authorityStorageContext)?.host) {
        const { disposeProductionRuntime } = await import('./production/runtime.ts')
        await disposeProductionRuntime(this.authorityStorageContext)
      }
      await disposeInstalledAuthority(this.authorityStorageContext)
      // An in-flight open may create its listener after disposal starts. Wait
      // for that acquisition, then retire its endpoint before storage/lease.
      this.server?.close(); this.server = undefined
      // Fail closed first, so no further mutation is admitted while teardown
      // runs (a mutation admitted later would fail in `requireTable()`, by
      // design) — and so enforcement immediately stops treating the empty
      // scope as proof that nothing is denied.
      this.table = undefined
      this.operationEpoch = undefined
      this.authorityState = { kind: 'contended' }
      this.ctx.multiRootScope.setRegistryAuthority(false)
      await this.drainMutations()
      // After the drain, so a grant a finishing mutation just published is
      // dropped instead of outliving the teardown.
      this.withdrawPublished()
      const domain = this.domain
      this.domain = undefined
      if (domain !== undefined) {
        try {
          await domain.close()
        } catch {
          // Dispose must not throw through the fiber.
        }
      }
      await this.remotePlane.closeOwner()
      const lease = this.lease
      this.lease = undefined
      if (lease !== undefined) {
        try {
          await lease.release()
        } catch {
          // Kernel release on process death is the fallback.
        }
      }
    })
  }

  /**
   * Wait until no store work is queued or running (operation I/O is outside).
   *
   * One pass is enough, and only because the authority state has already been
   * flipped: no further mutation can be admitted (it would fail in
   * `requireTable()`), and every mutation admitted earlier put its own tail in
   * `chains` before it ran.
   */
  private async drainMutations(): Promise<void> {
    await Promise.allSettled([...this.chains.values()])
  }

  /**
   * Run one authority-transition job after every job already queued. Acquire,
   * open, and release never interleave with each other.
   */
  private async serializeAuthority<T>(job: () => T | Promise<T>): Promise<T> {
    const previous = this.authorityChain
    const run = previous.then(job)
    this.authorityChain = run.then(() => undefined, () => undefined)
    return await run
  }
}


/** Whether a stored spelling still resolves to the canonical candidate. */
function sameResolvedPath(stored: string, canonical: string): boolean {
  try {
    return samePath(canonicalRoot(stored), canonical)
  } catch {
    return false
  }
}

/** Decode owner rows without applying the follower's local projection. */
function snapshotRoots(snapshot: Snapshot): RootStatus[] {
  return snapshot.roots.map(row =>
    Object.fromEntries(Object.entries({ ...row, id: additionalRootId(row.id) }).filter(([, value]) => value !== undefined))) as unknown as RootStatus[]
}

/** Whether one path is confirmed missing, present, or not inspectable. */
function pathMissing(path: string): true | false | 'inaccessible' {
  try {
    return lstatEntry(path) === undefined
  } catch (error) {
    return error instanceof SafeIoError && error.reason === 'not-directory' ? true : 'inaccessible'
  }
}

/** Build one sidecar projection. */
function sidecarViewOf(document: WorktreeSidecarDocument, epoch: string | undefined, revision: number, available: boolean): WorktreeSidecarView {
  return {
    ignored: document.ignored,
    worktreeRoots: document.worktreeRoots,
    snoozes: document.snoozes ?? [],
    revision: document.revision,
    epoch,
    registryRevision: revision,
    available,
  }
}

/** Copy one document without its pending delays (a `reset` drops them). */
function withoutSnoozes(document: WorktreeSidecarDocument): WorktreeSidecarDocument {
  const { snoozes: _snoozes, ...rest } = document
  return rest
}

/** Parse the owner's `addNew` answer on a follower. */
function parseAddedRoot(value: unknown): AddedRoot {
  const entry = typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
  if (entry === undefined || typeof entry.id !== 'string' || typeof entry.path !== 'string'
    || typeof entry.addedAt !== 'string' || typeof entry.registryEpoch !== 'string' || typeof entry.registryRevision !== 'number') {
    throw new Error('the registry answered addNew with an unreadable result')
  }
  return {
    id: entry.id,
    path: entry.path,
    addedAt: entry.addedAt,
    registryEpoch: entry.registryEpoch,
    registryRevision: entry.registryRevision,
  }
}

/** Parse the owner's cleanup answer on a follower. */
function parseDeletedResult(value: unknown): DeletedWorktreeResult {
  const entry = typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
  if (entry === undefined || entry.removed !== true) throw new Error('the registry answered removeForDeletedWorktree with an unreadable result')
  return { removed: true }
}

/** Parse the owner's sidecar projection on a follower. */
function parseSidecarView(value: unknown): WorktreeSidecarView {
  const entry = typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
  if (entry === undefined || !Array.isArray(entry.ignored) || !Array.isArray(entry.worktreeRoots)
    || typeof entry.revision !== 'number' || typeof entry.registryRevision !== 'number' || typeof entry.available !== 'boolean') {
    throw new Error('the registry answered worktreeSidecar with an unreadable result')
  }
  const ignored = entry.ignored.map(item => {
    const row = typeof item === 'object' && item !== null ? item as Record<string, unknown> : undefined
    if (row === undefined || typeof row.key !== 'string' || typeof row.path !== 'string' || typeof row.addedAt !== 'string'
      || (row.kind !== 'worktree' && row.kind !== 'main-checkout' && row.kind !== 'git-common')) throw new Error('the registry answered worktreeSidecar with an unreadable ignore entry')
    return {
      key: row.key,
      kind: row.kind === 'worktree' ? 'worktree' as const : 'main-checkout' as const,
      path: row.path,
      addedAt: row.addedAt,
    }
  })
  const worktreeRoots = entry.worktreeRoots.map(item => {
    const row = typeof item === 'object' && item !== null ? item as Record<string, unknown> : undefined
    if (row === undefined || typeof row.rootId !== 'string' || typeof row.adminId !== 'string' || typeof row.common !== 'string'
      || typeof row.path !== 'string' || typeof row.rootAddedAt !== 'string' || typeof row.addedAt !== 'string'
      || typeof row.mapRevision !== 'number') throw new Error('the registry answered worktreeSidecar with an unreadable mapping')
    return {
      rootId: row.rootId,
      adminId: row.adminId,
      common: row.common,
      path: row.path,
      rootAddedAt: row.rootAddedAt,
      addedAt: row.addedAt,
      mapRevision: row.mapRevision,
      ...(typeof row.registryEpoch === 'string' ? { registryEpoch: row.registryEpoch } : {}),
      ...(typeof row.registryRevision === 'number' ? { registryRevision: row.registryRevision } : {}),
    }
  })
  // A corrupt UI-only projection must not make the whole owner answer
  // unreadable: the lenient parser drops bad entries and keeps
  // ignores/mappings intact.
  const snoozes = parseSidecarSnoozes(entry.snoozes, entry.snooze)
  return {
    ignored,
    worktreeRoots,
    snoozes,
    revision: entry.revision,
    epoch: typeof entry.epoch === 'string' ? entry.epoch : undefined,
    registryRevision: entry.registryRevision,
    available: entry.available,
  }
}

/** The recorded canonical directory a record was granted for, whichever grant field holds it. */
function recordedGrantOf(record: {
  readonly recordedPath?: string
  readonly readOnlyRecordedPath?: string
  readonly readWriteRecordedPath?: string
}): string | undefined {
  return record.recordedPath ?? record.readOnlyRecordedPath ?? record.readWriteRecordedPath
}

/** The grant fields one access level persists: exactly one key, always. */
function grantFields(access: RootAccess, recorded: string): { readonly recordedPath: string } | { readonly readOnlyRecordedPath: string } | { readonly readWriteRecordedPath: string } {
  if (access === 'read-only') return { readOnlyRecordedPath: recorded }
  if (access === 'read-write') return { readWriteRecordedPath: recorded }
  return { recordedPath: recorded }
}

/** Strip every grant field so a re-write can set exactly the right one back. */
function dropGrantFields<T extends { readonly recordedPath?: string; readonly readOnlyRecordedPath?: string; readonly readWriteRecordedPath?: string }>(
  status: T,
): Omit<T, 'recordedPath' | 'readOnlyRecordedPath' | 'readWriteRecordedPath'> {
  const { recordedPath: _inherit, readOnlyRecordedPath: _read, readWriteRecordedPath: _write, ...rest } = status
  return rest
}

/** Project one status back to the durable record shape. */
function toPersistedRoot(status: RootStatus): PersistedRoot {
  const grants = [status.recordedPath, status.readOnlyRecordedPath, status.readWriteRecordedPath]
    .filter((grant): grant is string => grant !== undefined && grant !== '')
  // A record that somehow carries MORE THAN ONE grant field is kept verbatim:
  // it classifies `invalid` every time it is read, but rewriting it under one
  // field would silently heal the ambiguity into a real grant.
  const grant = grants.length > 1
    ? {
      ...(status.recordedPath === undefined ? {} : { recordedPath: status.recordedPath }),
      ...(status.readOnlyRecordedPath === undefined ? {} : { readOnlyRecordedPath: status.readOnlyRecordedPath }),
      ...(status.readWriteRecordedPath === undefined ? {} : { readWriteRecordedPath: status.readWriteRecordedPath }),
    }
    // Exactly one field present: re-emit it ONLY when it already names the
    // status's access. A record whose single field contradicts its access is
    // inconsistent memory state — rewriting it under the access's field would
    // silently heal the mismatch into a real grant, so the grant is dropped
    // instead and the record classifies `invalid` on the next read.
    : status.access === 'read-only'
      ? (status.readOnlyRecordedPath === undefined || status.readOnlyRecordedPath === '' ? {} : { readOnlyRecordedPath: status.readOnlyRecordedPath })
      : status.access === 'read-write'
        ? (status.readWriteRecordedPath === undefined || status.readWriteRecordedPath === '' ? {} : { readWriteRecordedPath: status.readWriteRecordedPath })
        : (status.recordedPath === undefined || status.recordedPath === '' ? {} : { recordedPath: status.recordedPath })
  return {
    id: status.id,
    path: status.path,
    ...grant,
    ...(status.alias === undefined ? {} : { alias: status.alias }),
    ...(status.aliasId === undefined ? {} : { aliasId: status.aliasId }),
    ...(status.skillsEnabled === undefined ? {} : { skillsEnabled: status.skillsEnabled }),
    addedAt: status.addedAt,
  }
}

/**
 * Recover the registered-root view of a stored record entry.
 *
 * Access is derived from WHICH grant field is present, never read from a
 * stored `access` key: the persisted layout carries no such key on purpose.
 * That is the downgrade safety in action — an older plugin version parses the
 * same document with a schema that strips unknown keys, so a read-only record
 * (no `recordedPath`) reaches the old classifier as "no grant recorded" and is
 * reported `invalid`: downgrading can never escalate a read-only registration
 * into a writable grant.
 */
function toRegisteredRoot(entry: PersistedRoot): RegisteredRoot {
  const hasInheritGrant = entry.recordedPath !== undefined && entry.recordedPath !== ''
  const hasReadGrant = entry.readOnlyRecordedPath !== undefined && entry.readOnlyRecordedPath !== ''
  const hasWriteGrant = entry.readWriteRecordedPath !== undefined && entry.readWriteRecordedPath !== ''
  // Exactly one grant field names the access. Zero or several still resolves
  // to a value — the in-memory type requires one — but the record classifies
  // `invalid` on the grant-field count before `access` is ever read.
  const access: RootAccess = hasWriteGrant && !hasInheritGrant && !hasReadGrant
    ? 'read-write'
    : hasReadGrant && !hasInheritGrant && !hasWriteGrant
      ? 'read-only'
      : 'inherit'
  return {
    id: additionalRootId(entry.id),
    path: entry.path,
    access,
    // A record written before these fields existed (or by hand) keeps whatever
    // it has: classification needs to SEE the absence to report it as invalid,
    // rather than have it papered over here.
    ...(entry.recordedPath === undefined ? {} : { recordedPath: entry.recordedPath }),
    ...(entry.readOnlyRecordedPath === undefined ? {} : { readOnlyRecordedPath: entry.readOnlyRecordedPath }),
    ...(entry.readWriteRecordedPath === undefined ? {} : { readWriteRecordedPath: entry.readWriteRecordedPath }),
    ...(entry.alias === undefined ? {} : { alias: entry.alias }),
    ...(entry.aliasId === undefined ? {} : { aliasId: entry.aliasId }),
    ...(entry.skillsEnabled === undefined ? {} : { skillsEnabled: entry.skillsEnabled }),
    addedAt: entry.addedAt,
  }
}

/**
 * Validate and normalize an optional display alias.
 * @param alias - the operator input; empty means "no alias".
 * @returns the trimmed alias, or `undefined`.
 * @throws {RootValidationError} `invalid-alias` for control characters or an over-long value.
 */
function normalizeAlias(alias: string | undefined): string | undefined {
  const normalized = normalizeRootAlias(alias)
  if (!normalized.ok) throw new RootValidationError('invalid-alias', normalized.error.message)
  return normalized.value
}

/** Validate one access input with the application rule; bad values fail closed. */
function validateAccessInput(value: unknown): RootAccess {
  const validated = validateAccessValue(value)
  if (!validated.ok) throw new RootValidationError('invalid-ref', validated.error.message)
  return validated.value
}

export type { AdditionalRootId, RegisteredRoot, RootRef, RootStatus }
export default MultiRootRegistry

/** Structural across storage releases; older versions do not expose this code. */
function unknownStorageState(error: unknown, seen = new Set<unknown>()): boolean {
  if (error === null || typeof error !== 'object' || seen.has(error)) return false
  seen.add(error)
  const value = error as { code?: unknown; cause?: unknown; errors?: unknown[] }
  return value.code === 'unknown-state' || unknownStorageState(value.cause, seen)
    || (Array.isArray(value.errors) && value.errors.some(item => unknownStorageState(item, seen)))
}
