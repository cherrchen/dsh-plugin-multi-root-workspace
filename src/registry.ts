/**
 * `MultiRootRegistry`: the retired public form of the additional-root registry.
 *
 * The durable multi-process JSON authority this service used to implement is
 * retired from the shipped graph (G/I retirement): the historical class and
 * its tests live in `tests/support/historical-registry.ts` and run only inside
 * a scratch-only fixture build — never inside this package's published
 * module. What remains here is the Cordis service identity the
 * `multi-root-registry` row mounts, with the SAME static `inject`, the SAME
 * constructor signature and the SAME export identity, but only the supervised
 * startup path:
 *
 * - **Config validation is unchanged.** A row without `sharedStorageRoot` or
 *   with an invalid `maxAdditionalRoots` is still fail-closed `config-invalid`.
 * - **No installed authority means a stable unavailable.** When
 *   `installedAuthority(ctx)` was never staged — every ordinary composition —
 *   the service reports `storage-failed` (`recovery: 'config'`) forever: no
 *   lease is acquired, no domain is opened, no IPC is attempted, no recovery
 *   is scheduled, and nothing is ever written to `ctx.multiRootScope`.
 *   `refresh()` returns the empty list; every mutation rejects with the same
 *   structured `RootValidationError` the unavailable registry always
 *   produced; the remote control plane stays `disabled`.
 * - **A staged installation is activated, never fallen back from.** With a
 *   staged `installedAuthority` the service consumes it through
 *   `activateInstalledAuthority` and assembles the production runtime through
 *   `getProductionRuntime`, then still reports itself `storage-failed`
 *   (`legacy registry disabled for managed Authority`) — the managed
 *   Authority owns the store, never this JSON path. Disposal runs the
 *   original order: production runtime first, installed authority last.
 *
 * The module keeps owning the shared contracts the historical class and the
 * rest of the package are written against: the domain name and spec, the
 * persisted record shapes, the row `Config`, the operator-facing state and
 * diagnostics types, and every request/result type.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/registry
 */

import {
  DEFAULT_MAX_ADDITIONAL_ROOTS,
  MAX_ADDITIONAL_ROOTS,
  MAX_ALIAS_LENGTH,
  parseRootLimit,
  validateRootSkillsEnabled,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { activateInstalledAuthority, disposeInstalledAuthority, installedAuthority } from './production/installed-authority.ts'
import { stageInheritedAuthority } from './production/launcher.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import { policyOriginRoot } from './compat/session-directory.ts'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type {} from './compat.ts'
import { domainZod, type DomainValueSchema } from './compat/storage-zod.ts'
import type {} from './providers.ts'
import { freezeOperationScope, runRegistryOperation, runPrimaryOperation } from './registry-operation.ts'
import type { RegistryOperation, RegistryOperationKind } from './registry-operation.ts'
import { RemoteAdmissionError, type RemoteOperation, type RemoteOperationRequest, type RemoteStatus } from './remote/contract.ts'
import type { LocalDestinationAuthority } from './remote/local-sink.ts'
import { inspectSshProfile } from './compat/ssh-profile.ts'
import type { RemoteConfig, RemoteControlPlane } from './remote/plane.ts'
import { loadWindowsBridgeDeployments } from './remote/personal/windows-bridge-deployment.ts'
import { enumerateWslDistributions } from './remote/initiator/wsl-runtime.ts'
import { WindowsScanTokens } from './remote/personal/windows-management-environments.ts'
import type { loadDeploymentManifest } from './remote/manifest.ts'
import type { AdmittedLocalRoot, RemoteEndpointRef, RemoteSnapshotReply } from './remote/contract.ts'
import { sanitizeDiagnosticText } from './registry-diagnostics.ts'
import { RootValidationError } from './roots.ts'
import type { AdditionalRootId, RegisteredRoot, RootAccess, RootRef, RootStatus } from './roots.ts'
// Type-only: publishes the `ctx.multiRootScope` augmentation. The scope service
// is injected, never constructed here.
import type {} from './scope.ts'
import { WorktreeError } from './worktrees/errors.ts'
import type {
  IgnoredCandidate,
  WorktreeMapping,
  WorktreeSnooze,
} from './worktrees/sidecar.ts'
import type { PromptExpected } from './worktrees/types.ts'

/** Operator/test capability diagnostics; never bypasses peer authentication. */
export { nativeHostAvailability } from './authority/native.ts'

/** The domain name; also the store file stem (`$DSH_HOME/storages/<name>.json`). */
export const DOMAIN_NAME = 'multi_root_workspace'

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

/**
 * The registry service: `ctx.multiRootRegistry`.
 *
 * The supervised form mounts the same inject and constructor the historical
 * class exposed, but owns no JSON authority of its own: it only consumes a
 * staged installed authority, and without one it is a permanently
 * unavailable, fully denying service.
 */
export class MultiRootRegistry extends Service {
  // `multiRootCompat` is the compatibility gate, not a collaborator: this
  // service is what decides which directories become writable roots, so it must
  // not run on a release the contract has not verified (see src/compat.ts).
  // `multiRootProviders` is the provider-conflict gate: with a foreign `ctx.fs`
  // or `ctx.sandbox` it never starts, so this registry stays unmounted and the
  // scope keeps granting nothing (see src/providers.ts).
  static inject = ['multiRootCompat', 'multiRootProviders', 'storage', 'multiRootScope']

  private readonly sharedStorageRoot: string | undefined
  private readonly authorityStorageContext: Context
  /** Host-local scan tokens survive Cordis request proxies, never a Registry replacement. */
  readonly windowsScanTokens = new WindowsScanTokens()
  private readonly operationProof = Object.freeze({})
  /** Whether this process currently owns the store. */
  private authorityState: RegistryAuthorityState = { kind: 'contended' }
  /** Change listeners, keyed by their own disposer identity. */
  private readonly listeners = new Set<(primaryRoot: string) => void>()
  /** True once the fiber disposer has run: no further acquisition may happen. */
  private disposed = false
  /** The validated per-primary-root cap (the default when the row omits it). */
  private readonly maxRoots: number
  /** The live worktree switch, published by the worktree row (owner-side gate). */
  private worktreeGate: (() => boolean) | undefined
  /** The remote control plane configuration, kept for the read-only path getters. */
  private readonly remoteConfig: RemoteConfig | undefined
  /** TEST-ONLY seam: the enumeration the Settings picker reads. */
  private readonly listWslDistributions: (() => Promise<readonly string[]>) | undefined
  /** TEST-ONLY seam: the packaged Bridge installer. */
  private readonly wslBridgeInitializer: typeof import('./remote/initiator/wsl-deployment.ts').initializeWslBridge | undefined
  /**
   * The authority startup THIS row owns, pinned at construction: a launch
   * staged by `stageInheritedAuthority` or already staged but not yet
   * activated. A startup marked `supervisedEntry`, already consumed, already
   * bound to a host, or retired belongs to the supervised runtime (or to
   * another owner) — this row must never activate it, mutate the scope for
   * it, or dispose it, no matter what `installedAuthority` answers later.
   */
  private readonly ownedStartup: NonNullable<ReturnType<typeof installedAuthority>> | undefined
  private readonly remoteListeners = new Set<() => void>()
  private remoteFilesServiceValue: import('./remote/files-service.ts').RemoteFilesService | undefined

  /**
   * @param ctx - the host context; `storage` and `multiRootScope` are injected.
   * @param config - the patch row's `sharedStorageRoot`, `leasePath`, and `maxAdditionalRoots`.
   */
  constructor(ctx: Context, config: Config = {}, internals: { loadRemoteManifest?: typeof loadDeploymentManifest; wslInitiatorFactory?: typeof import('./remote/initiator/wsl-bridge-runtime.ts').createWslInitiator; windowsOpenSshFactory?: typeof import('./remote/initiator/windows-openssh-runtime.ts').createWindowsOpenSshInitiator; listWslDistributions?: () => Promise<readonly string[]>; wslBridgeInitializer?: typeof import('./remote/initiator/wsl-deployment.ts').initializeWslBridge } = {}) {
    stageInheritedAuthority(ctx)
    super(ctx, 'multiRootRegistry')
    this.authorityStorageContext = ctx
    this.sharedStorageRoot = config.sharedStorageRoot
    this.remoteConfig = config.remoteEnvironments
    const staged = installedAuthority(ctx)
    this.ownedStartup = staged !== undefined && !staged.retired && !staged.consumed
      && staged.host === undefined && staged.launch.supervisedEntry !== true ? staged : undefined
    // Test-only remote seams exist only for the row that owns the authority:
    // a competing or unsupervised row must never run them.
    this.listWslDistributions = this.ownedStartup === undefined ? undefined : internals.listWslDistributions
    this.wslBridgeInitializer = this.ownedStartup === undefined ? undefined : internals.wslBridgeInitializer
    // Declaring the admission proof mutates the shared scope; only the row
    // that owns the startup may do it — a competing row must leave the
    // existing protection untouched.
    if (config.sharedStorageRoot !== undefined && this.ownedStartup !== undefined) {
      this.ctx.multiRootScope.requireAdmission(this.operationProof)
    }
    if (this.sharedStorageRoot === undefined || this.sharedStorageRoot.trim() === '') {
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
      // harness from starting, and it must never silently widen the cap.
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
   * Activate the staged installed authority, or pin the retired refusal.
   *
   * Without a staged `installedAuthority` the JSON authority never opens: no
   * lease, no domain, no IPC, no recovery scheduler and no scope publication —
   * the state is a stable `storage-failed` of class `config`, and every
   * mutation keeps rejecting with the structured errors below. With one, the
   * service consumes it exactly like the historical path did — activation,
   * then the production runtime — and still reports `storage-failed`
   * afterwards, because the managed Authority, never this store, owns roots.
   */
  protected async [Service.init](): Promise<void> {
    this.ctx.effect(() => () => this.releaseAuthority(), 'multi-root-registry: authority release')
    // An invalid row config is fail-closed like an unreadable store: loud, and
    // nothing is ever granted — but activation itself does not fail.
    if (this.authorityState.kind === 'config-invalid') {
      this.ctx.logger.error(`multi-root-workspace: ${this.authorityState.reason}; no additional root is granted`)
      return
    }
    const startup = this.ownedStartup
    if (startup === undefined) {
      this.authorityState = {
        kind: 'storage-failed',
        reason: 'managed installation requires supervised startup',
        recovery: 'config',
      }
      this.ctx.logger.error('multi-root-workspace: the root registry requires a supervised managed installation; no additional root is granted')
      return
    }
    // Supervised installation owns this Context even on failure. A legacy
    // caller has no live origin or confirmation port and cannot use it.
    try {
      const failure = await activateInstalledAuthority(this.authorityStorageContext, startup, this.sharedStorageRoot, this.maxRoots)
      this.enterStorageFailed(failure ?? 'legacy registry disabled for managed Authority')
      if (!failure && startup.host && this.ctx.get('fs') && this.ctx.get('sandbox')) {
        const { getProductionRuntime } = await import('./production/runtime.ts')
        const assembled = await getProductionRuntime(this.authorityStorageContext)
        if (!assembled.ok) this.enterStorageFailed(assembled.error.code)
      }
    } catch {
      this.enterStorageFailed('managed Authority unavailable')
    }
  }

  /**
   * Why the registry is not granting, when it is not. Surfaces show this
   * instead of a silently empty list, so an operator can tell "no roots
   * configured" from "the store requires a managed installation".
   * @returns the recorded failure text, or `undefined` while this process is the authority.
   */
  get unavailable(): string | undefined {
    switch (this.authorityState.kind) {
      case 'active':
      case 'follower':
        return undefined
      case 'contended':
        return REGISTRY_CONTENDED_MESSAGE
      case 'storage-failed':
      case 'config-invalid':
        return sanitizeDiagnosticText(this.authorityState.reason)
    }
  }

  get epoch(): string | undefined { return undefined }

  get shared(): boolean { return this.sharedStorageRoot !== undefined }
  get available(): boolean { return false }

  get authority(): RegistryAuthorityState {
    return this.authorityState
  }

  /** The class a degraded authority belongs to; `undefined` when healthy. */
  private get recoveryClass(): RecoveryClass | undefined {
    switch (this.authorityState.kind) {
      case 'contended': return 'retryable'
      case 'storage-failed': return this.authorityState.recovery
      case 'config-invalid': return 'config'
      default: return undefined
    }
  }

  /**
   * Read-only diagnostics for operators: the authority state and what the
   * recovery scheduler is doing. `requires-restart` marks classes no timer
   * will ever fix — a `config` row or a `quarantine`d store must NOT read as
   * "retrying". There is no scheduler on this build of the service: a
   * retryable-shaped state can only be the pre-init `contended`, which reads
   * `disabled` rather than a retry that will never run.
   */
  get diagnostics(): RegistryDiagnostics {
    const recoveryClass = this.recoveryClass
    return {
      authorityState: this.authorityState,
      epoch: this.epoch,
      connectionFailure: undefined,
      recoveryClass,
      recovery: {
        phase: recoveryClass === 'config' || recoveryClass === 'quarantine' ? 'requires-restart' : 'disabled',
        attempts: 0,
        nextRetryAt: undefined,
        pendingSync: 0,
      },
    }
  }

  /**
   * The configured cap on stored additional-root records per primary root.
   * Surfaces show it next to the count so "N of LIMIT" is always explainable.
   */
  get limit(): number {
    return this.maxRoots
  }

  /**
   * Whether one primary root's stored record count exceeds {@link limit}.
   * The retired store is never opened, so nothing is ever over the limit.
   * @param primaryRoot - the session workspace root (any spelling).
   */
  overLimit(_primaryRoot: string): boolean {
    return false
  }

  /**
   * Every registration of one primary root as last classified. The retired
   * store is never opened, so the classified list is always empty.
   * @param primaryRoot - the session workspace root (any spelling).
   * @returns the statuses; empty when nothing is registered.
   */
  list(_primaryRoot: string): readonly RootStatus[] {
    return []
  }

  /**
   * Advisory pre-check for one candidate directory: would `add()` accept it?
   *
   * The retired authority can never accept a root, so this answers the same
   * structured `registry-unavailable` the unavailable historical class did.
   * @param primaryRoot - the session workspace root the candidate would join.
   * @param path - the candidate directory.
   * @returns whether the candidate passes every rule right now.
   */
  async probeAdd(_primaryRoot: string, _path: string): Promise<ProbeAddResult> {
    return { ok: false, code: 'registry-unavailable', message: this.unavailable ?? 'the root registry is unavailable' }
  }

  /**
   * The owner-complete snapshot a worktree mapping prune may consume. An
   * unavailable authority returns `available: false` with an empty list,
   * which must NOT be read as "the store is empty".
   * @param primaryRoot - the workspace root.
   */
  async snapshotView(_primaryRoot: string): Promise<RegistrySnapshotView> {
    return { roots: [], available: false, epoch: '', revision: 0 }
  }

  /**
   * Register one root a worktree prompt confirmed. The retired authority owns
   * no store, so this keeps rejecting with the same structured refusal the
   * unavailable historical class produced.
   */
  async addNew(_primaryRoot: string, _options: AddNewRootOptions, _beforeSubmit?: () => void): Promise<AddedRoot> {
    this.requireActive()
  }

  /**
   * Remove one tracked B root only when its directory is CONFIRMED missing.
   * The retired authority owns no store, so this keeps rejecting with the same
   * structured refusal.
   */
  async removeForDeletedWorktree(_primaryRoot: string, _options: DeletedWorktreeOptions, _beforeSubmit?: () => void): Promise<DeletedWorktreeResult> {
    this.requireActive()
  }

  /**
   * Read or mutate one workspace's sidecar. Reads answer even while the
   * authority is unavailable; mutations refuse exactly as before.
   * @param primaryRoot - the workspace root.
   * @param operation - the strict sidecar operation.
   * @param beforeSubmit - local Host guard for a pending mutation.
   * @returns the owner's projection.
   */
  async worktreeSidecar(_primaryRoot: string, operation: WorktreeSidecarOperation, _beforeSubmit?: () => void): Promise<WorktreeSidecarView> {
    if (operation.op !== 'read') throw new WorktreeError('worktree/registry-unavailable', REGISTRY_CONTENDED_MESSAGE)
    return { ignored: [], worktreeRoots: [], snoozes: [], revision: 0, epoch: undefined, registryRevision: 0, available: false }
  }

  /**
   * Publish the live worktree switch to the owner's write path.
   * @param provider - the live predicate, or `undefined` to clear it.
   */
  setWorktreeGateProvider(provider: (() => boolean) | undefined): void {
    this.worktreeGate = provider
  }

  /**
   * Re-examine every registration of one primary root. The retired authority
   * never re-opens the store: this is the same empty answer an unavailable
   * registry gave, and it never acquires the lease or publishes anything.
   * @param primaryRoot - the session workspace root to re-check.
   * @returns the refreshed status list.
   */
  async refresh(_primaryRoot: string): Promise<readonly RootStatus[]> {
    return []
  }

  /**
   * Admit one fs invocation in the same order as mutations, then run its I/O
   * OUTSIDE the queue. The retired authority admits every call with an
   * empty root set marked unavailable — the same primary-root-only narrowing
   * the unavailable historical registry produced.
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
    // policy root (ADR-0012).
    const origin = policyOriginRoot(this.ctx, capturedPolicy)
    const scope = freezeOperationScope(this.ctx.multiRootScope.resolveSnapshot(capturedPolicy.mode, origin, [], false))
    return await runRegistryOperation(scope, kind, undefined, 0, body, this.operationProof, capturedPolicy)
  }

  withPrimaryOperation<T>(policy: SandboxExecutionPolicy, body: () => T): T {
    // No additional grant and no shared temp authority — the compatibility
    // fallback for a public entry that must stay synchronous.
    const origin = policyOriginRoot(this.ctx, policy)
    const scope = this.ctx.multiRootScope.resolveSnapshot(policy.mode, origin, [], false)
    return runPrimaryOperation(freezeOperationScope(scope), policy, this.operationProof, body)
  }

  /**
   * Register one root. The retired authority owns no store, so this keeps
   * rejecting with the same structured refusal the unavailable historical
   * class produced.
   */
  async add(_primaryRoot: string, _input: AddRootInput): Promise<readonly RootStatus[]> {
    this.requireActive()
  }

  /** Change one registration's access level; rejects like every mutation. */
  async setAccess(_primaryRoot: string, _ref: RootRef, _access: RootAccess): Promise<readonly RootStatus[]> {
    this.requireActive()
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
   * @throws {RootValidationError} the unavailable-authority refusal.
   */
  async removeAt(_primaryRoot: string, _ref: RootRef): Promise<readonly RootStatus[]> {
    this.requireActive()
  }

  /**
   * Set or clear one registration's display alias.
   * @throws {RootValidationError} the unavailable-authority refusal.
   */
  async setAlias(_primaryRoot: string, _ref: RootRef, _alias: string | undefined): Promise<readonly RootStatus[]> {
    this.requireActive()
  }

  /** Change a Skill switch without changing any grant field. */
  async setSkillsEnabled(_primaryRoot: string, _ref: RootRef, skillsEnabled: boolean): Promise<readonly RootStatus[]> {
    const validated = validateRootSkillsEnabled(skillsEnabled)
    if (!validated.ok) throw new RootValidationError('invalid-ref', validated.error.message)
    this.requireActive()
  }

  async setAliasId(_primaryRoot: string, _ref: RootRef, _aliasId: string): Promise<readonly RootStatus[]> {
    this.requireActive()
  }

  /**
   * Move one registration within the display order.
   * @throws {RootValidationError} the unavailable-authority refusal.
   */
  async move(_primaryRoot: string, _ref: RootRef, _beforeRef?: RootRef): Promise<readonly RootStatus[]> {
    this.requireActive()
  }

  /**
   * Re-examine every registration and persist what it produced — the one
   * read-shaped operation allowed to touch the store. The retired authority
   * owns no store, so it rejects like every other mutation.
   * @param primaryRoot - the session workspace root to re-check.
   * @returns the refreshed status list.
   */
  async recheck(_primaryRoot: string): Promise<readonly RootStatus[]> {
    this.requireActive()
  }

  /**
   * The remote control plane's state. The retired registry owns no plane:
   * `disabled` is the honest answer and the only state it will ever report.
   */
  get remoteStatus(): RemoteStatus {
    return { state: 'disabled' }
  }

  /** The validated deployment manifest; the retired registry never loads one. */
  get remoteManifest(): import('./remote/manifest.ts').DeploymentManifest | undefined {
    return undefined
  }

  /** TEST-ONLY: the injected installer, or `undefined` in production. */
  get deployWslBridge(): typeof import('./remote/initiator/wsl-deployment.ts').initializeWslBridge | undefined {
    return this.wslBridgeInitializer
  }

  get remoteEnabled(): boolean {
    return false
  }

  /** The live custody mode (ADR-0049); the disabled plane keeps its default. */
  get remoteMode(): import('./remote/plane.ts').RemoteMode {
    return 'personal'
  }

  /** The loaded manifest digest; the retired registry never loads one. */
  get remoteManifestDigest(): string | undefined {
    return undefined
  }

  get remoteInitiator(): RemoteControlPlane['initiator'] {
    return undefined
  }

  /** The current ACKed WSL initiator runtime; the retired registry owns none. */
  get remoteWslInitiatorRuntime(): RemoteControlPlane['wslInitiatorRuntime'] {
    return undefined
  }

  /** The current bound Windows OpenSSH initiator runtime; the retired registry owns none. */
  get remoteWindowsOpenSshInitiatorRuntime(): RemoteControlPlane['windowsOpenSshInitiatorRuntime'] {
    return undefined
  }

  get remoteWindowsPersonalManagementDigest(): string | undefined {
    return undefined
  }

  /** The live Host SSH capability gate; re-inspected for every protected use rather than pinned by the plane. */
  get remotePersonalSshCapability(): ReturnType<typeof inspectSshProfile>['gate'] {
    return inspectSshProfile(this.ctx).gate
  }

  /** Subscribe to remote plane rebinds and grant removals. The disabled plane never rebinds. */
  onRemoteChange(listener: () => void): () => void {
    this.remoteListeners.add(listener)
    return () => { this.remoteListeners.delete(listener) }
  }

  private notifyRemoteChange(): void {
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
   * trusted rows that declare one.
   */
  get remoteWslBridgeDistributions(): readonly string[] {
    const fromConfig = Object.entries(this.remoteConfig?.wslRuntimePaths ?? {})
      .filter(([, row]) => row.bridge !== undefined)
      .map(([distribution]) => distribution)
    const path = this.remoteConfig?.personalPath
    // The deployments file is Host state: only a row that owns a trusted
    // staged startup may read it — a competing or retired row must not.
    if (this.ownedStartup === undefined || process.platform !== 'win32' || path === undefined) return fromConfig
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
    // Enumerating live WSL distributions is Host work: only a row that owns
    // a trusted staged startup may run it — a competing or retired row must not.
    if (this.ownedStartup === undefined || process.platform !== 'win32') return []
    try {
      return this.listWslDistributions === undefined ? await enumerateWslDistributions() : await this.listWslDistributions()
    } catch {
      return []
    }
  }

  /**
   * Re-evaluate the remote plane against new live facts. The retired registry
   * owns no plane: only a disabled-shaped request is a no-op; asking for a
   * live remote fails loudly instead of conjuring a control plane.
   */
  async configureRemote(request: import('./remote/plane.ts').RemoteLiveConfig): Promise<void> {
    if (request?.enabled === true) {
      throw new RemoteAdmissionError('remote-unavailable', 'the remote control plane is disabled')
    }
  }

  /** Personal-mode re-stat; the disabled plane has nothing to refresh. */
  async refreshRemotePersonal(): Promise<void> {
  }

  /** Owner-side injection point for endpoint verification; the retired registry owns none. */
  setRemoteEndpointVerifier(_verifier: import('./remote/contract.ts').RemoteEndpointVerifier): () => void {
    return () => {}
  }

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

  /**
   * List one primary's remote grants. The retired registry owns no remote
   * plane: every remote operation refuses with `remote-unavailable`.
   */
  async remoteList(_primaryRoot: string): Promise<RemoteSnapshotReply> {
    this.requireRemote()
  }

  /** Register one deployment-authorized remote endpoint; refuses. */
  async addRemote(_primaryRoot: string, _ref: RemoteEndpointRef, _signal?: AbortSignal): Promise<RemoteSnapshotReply> {
    this.requireRemote()
  }

  /** Remove one remote grant; refuses. */
  async removeRemote(_primaryRoot: string, _ref: RemoteEndpointRef, _signal?: AbortSignal): Promise<RemoteSnapshotReply> {
    this.requireRemote()
  }

  /** Persist a verified redirect without touching a replacement registration; refuses. */
  async withholdRemote(_primaryRoot: string, _ref: RemoteEndpointRef, _incarnation: string, _signal?: AbortSignal): Promise<void> {
    this.requireRemote()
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
   * Admit one remote operation at the owner's ordering point. The retired
   * registry owns no remote plane: admission refuses with
   * `remote-unavailable`.
   */
  async withRemoteOperation<T>(_request: RemoteOperationRequest, _body: (operation: RemoteOperation) => T | Promise<T>): Promise<T> {
    this.requireRemote()
  }

  /**
   * The UI admission port for `remoteFiles.list` (ADR-0052 P3). The retired
   * registry owns no remote plane: admission refuses with
   * `remote-unavailable`.
   */
  async withRemoteFilesRead<T>(_sessionId: string, _endpoint: RemoteEndpointRef, _body: (operation: RemoteOperation) => T | Promise<T>): Promise<T> {
    this.requireRemote()
  }

  /**
   * Authorize one LOCAL binary write destination for the transfer port
   * (ADR-0034). A live local registry authority is required for the deny
   * boundary and the registered-root lookup, so the retired service fails
   * closed for every destination, the primary root included.
   */
  localTransferDestination(
    _primaryRoot: string,
    rootId: string,
    _effectiveMode: 'read-only' | 'workspace-write',
    _toolName: string,
    admitted?: AdmittedLocalRoot | null,
  ): LocalDestinationAuthority {
    if (this.disposed) throw new RemoteAdmissionError('remote-unavailable', 'the registry is disposed')
    if (typeof rootId !== 'string' || rootId === '') throw new RemoteAdmissionError('invalid-arguments', 'a local transfer destination requires a root id')
    if (admitted !== undefined && admitted !== null && admitted.rootId !== rootId) {
      throw new RemoteAdmissionError('admission-changed', `the admitted local root "${admitted.rootId}" does not match "${rootId}"`)
    }
    throw new RemoteAdmissionError('local-authority-unavailable', 'the local registry authority is not live; additional roots are not granted here')
  }

  /**
   * Observe registry changes.
   * @param listener - called with the Registry key after each durable change.
   *   The retired registry never produces one.
   * @returns the disposer that stops observing.
   */
  onChange(listener: (primaryRoot: string) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * The scope THIS row publishes: the retired row never publishes, and it must
   * not surface what a different owner's registry row granted through the
   * shared scope — so it always answers empty.
   * @param primaryRoot - the session workspace root (any spelling).
   * @returns the canonical paths of every `available` root — none.
   */
  granted(_primaryRoot: string): readonly string[] {
    return []
  }

  /**
   * The scope this row publishes under one call policy; see {@link granted}.
   * @param policy - the per-call policy; its Session origin is the primary root.
   * @returns the granted canonical roots — none.
   */
  grantedFor(_policy: SandboxExecutionPolicy): readonly string[] {
    return []
  }

  /**
   * Reject mutations while the registry is not the Registry Authority —
   * which, on this build of the service, is always.
   * @throws {RootValidationError} `registry-contended` before init, or the
   *   `storage-unavailable`/`config-invalid` refusal the state recorded.
   */
  private requireActive(): never {
    if (this.authorityState.kind === 'contended') {
      throw new RootValidationError('registry-contended', REGISTRY_CONTENDED_MESSAGE)
    }
    if (this.authorityState.kind === 'config-invalid') {
      throw new RootValidationError(
        'config-invalid',
        `the root registry configuration is invalid (${this.authorityState.reason}); no additional root is granted`,
      )
    }
    const reason = this.authorityState.kind === 'storage-failed' ? this.authorityState.reason : 'the registry is not started yet'
    throw new RootValidationError(
      'storage-unavailable',
      `the root registry store is unavailable (${reason}); `
      + 'use the trusted installation status and recovery controls; preserve legacy data',
    )
  }

  private requireRemote(): never {
    throw new RemoteAdmissionError('remote-unavailable', 'the remote control plane is disabled')
  }

  private enterStorageFailed(reason: string): void {
    this.authorityState = { kind: 'storage-failed', reason, recovery: 'config' }
  }

  /**
   * The original teardown order for the supervised path — production runtime
   * first, installed authority last — without the JSON-store steps this build
   * of the service never performs: there is no domain to close, no lease to
   * release, and nothing was ever published to withdraw.
   */
  private async releaseAuthority(): Promise<void> {
    this.disposed = true
    // Only the startup THIS row pinned at construction may be torn down: a
    // competing row mounting over the same context must leave whatever the
    // owner staged — and whatever it activated — untouched. The pinned
    // identity, not a fresh `installedAuthority` lookup, decides; when the
    // lookup answers a different startup nothing here belongs to this row.
    const owned = this.ownedStartup
    if (owned === undefined || installedAuthority(this.authorityStorageContext) !== owned || !owned.consumed) return
    if (owned.host !== undefined) {
      const { disposeProductionRuntime } = await import('./production/runtime.ts')
      await disposeProductionRuntime(this.authorityStorageContext)
    }
    await disposeInstalledAuthority(this.authorityStorageContext)
  }
}

export type { AdditionalRootId, RegisteredRoot, RootRef, RootStatus }
export default MultiRootRegistry
