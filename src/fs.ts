/**
 * `MultiRootFileSystem`: the multi-root filesystem provider mounted as `ctx.fs`.
 *
 * The provider extends the local filesystem backend (atomic writes, locking,
 * reads, target identity) and routes every public mutation through the
 * execution package's Enhanced filesystem provider. The package owns admission,
 * one frozen operation scope, fresh target resolution, denied-root/redirect and
 * symlink-parent checks, while the inherited local backend performs the checked
 * atomic effect on the canonical target. The root Registry operation remains the
 * admission boundary and the pinned `FsError` codes/messages stay unchanged.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/fs
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type {
  FsEditOutcome,
  FsEditRequest,
  FsErrorCode,
  FsTarget,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type { Config as LocalConfig } from '@deepseek-ai/dsh-fs-local'
import { canonicalPath, writableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import {
  createWorkspaceKey,
  effectiveAccess,
  type Hash as DomainHash,
  type Id as DomainId,
  type Platform as DomainPlatform,
  type ScopeRow as DomainScopeRow,
  type StoreId as DomainStoreId,
  type WorkspaceKey as DomainWorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import {
  fail,
  ok,
  type Budget,
  type Invocation,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createEnforcement,
  createExecutionScope,
  locateTarget,
  type ExecutionEnforcement,
  type ExecutionScope,
} from '@dsh-plugin-multi-root-workspace/execution/runtime'
import {
  createEnhancedFileSystem,
  type EnhancedFileSystem,
  type FileBasePorts,
  type FileBaseTarget,
  type FileBaseWriteIntent,
  type FileIntent,
  type FileMutationControl,
  type MoveOptions as PackageMoveOptions,
  type PatchHunkLike,
} from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import type {} from './compat.ts'
import { installAdditionalMutations, type AdditionalMutation } from './compat/fs-patch.ts'
import { brandMultiRootProvider } from './providers.ts'
import type { FilesystemScope, ScopeRoot } from './scope.ts'
import type {} from './registry.ts'
import type { RegistryOperationKind } from './registry-operation.ts'

/** Plugin config: the local backend's knobs verbatim (see `dsh-fs-local`). */
export type Config = LocalConfig

const INTENT_ANCHOR = '0'.repeat(64) as DomainHash

const SCOPE_DENIAL_CODES: Readonly<Record<string, true>> = {
  FS_SANDBOX_DENIED: true,
  'read-only-root': true,
  'tool-access-capped': true,
  'protected-home': true,
  'read-only-session': true,
  'authority-unavailable': true,
  'admission-denied': true,
  'stale-authorization': true,
}

// Newer supported dsh-fs releases export FS_ERROR_CODES and additional outcome
// types, while older supported releases only expose the subset the baseline
// provider used. Keep the root adapter type/value-compatible across the whole
// allowlist by spelling the stable code vocabulary and outcome shapes locally;
// `installAdditionalMutations` still installs new methods only when present.
const KNOWN_FS_ERROR_CODES: ReadonlySet<string> = new Set([
  'FS_NOT_FOUND',
  'FS_NOT_DIRECTORY',
  'FS_NOT_TEXT',
  'FS_NOT_REGULAR_FILE',
  'FS_TOO_LARGE',
  'FS_PERMISSION_DENIED',
  'FS_SANDBOX_DENIED',
  'FS_IO_ERROR',
  'FS_STALE_VERSION',
  'FS_NOT_OBSERVED',
  'FS_AMBIGUOUS_EDIT',
  'FS_EDIT_NOT_FOUND',
  'FS_ABORTED',
  'FS_PATCH_MISMATCH',
  'FS_SAME_TARGET',
  'FS_ALREADY_EXISTS',
])

type WriteBytesOutcomeLike = {
  operation: 'create' | 'update'
  version: FsVersion
}

type DeleteOutcomeLike = {
  before: string | null
}

type MoveOutcomeLike = {
  sourceBefore: string | null
  destination: FsWriteOutcome
  sourceDeleted: true
} | {
  sourceBefore: string | null
  destination: FsWriteOutcome
  sourceDeleted: false
  sourceFailure: { code: FsErrorCode; message: string }
}

function fsCodeOf(code: string): FsErrorCode {
  return KNOWN_FS_ERROR_CODES.has(code) ? code as FsErrorCode : 'FS_IO_ERROR'
}

function executionPlatform(): DomainPlatform {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

/** A valid workspace key for one fence check; the key is never persisted. */
function executionKey(primaryRoot: string): DomainWorkspaceKey {
  const store = 'multi-root-fs-fence' as DomainStoreId
  const created = createWorkspaceKey(store, primaryRoot)
  if (created.ok) return created.value
  const fallback = createWorkspaceKey(store, '/')
  return fallback.ok ? fallback.value : { store, primarySpelling: '/' }
}

/** Project root scope members into the execution package's scope rows. */
function executionRows(
  roots: readonly ScopeRoot[],
  sessionMode: SandboxMode,
  allowed?: ReadonlySet<string>,
): DomainScopeRow[] {
  return roots
    .filter(root => allowed === undefined || allowed.has(root.path))
    .map(root => ({
      id: root.id as unknown as DomainId,
      path: root.path,
      access: root.access,
      effective: effectiveAccess(root.access, 'enhanced', sessionMode),
      ...(root.alias === undefined ? {} : { alias: root.alias }),
    }))
}

/** Convert the public write guard into the package's file-intent vocabulary. */
function fileIntentOf(expected: FsWriteIntent | undefined): FileIntent | undefined {
  if (expected === undefined) return undefined
  if (expected.kind === 'createIfAbsent') {
    return { unit: 'absent', anchor: INTENT_ANCHOR, guard: { kind: 'createIfAbsent' } }
  }
  return {
    unit: 'path',
    anchor: INTENT_ANCHOR,
    guard: { kind: 'replaceIfVersion', versionDigest: String(expected.version) as DomainHash },
  }
}

/** Convert the package's base-port guard back to the local backend's intent. */
function fsWriteIntentOf(expected: FileBaseWriteIntent | undefined): FsWriteIntent | undefined {
  if (expected === undefined) return undefined
  if (expected.kind === 'createIfAbsent') return { kind: 'createIfAbsent' }
  return { kind: 'replaceIfVersion', version: FsVersion(expected.version) }
}

/**
 * Structural package invocation for the root filesystem's translated
 * admission. The root Registry operation remains the one authorization source.
 */
function fileInvocation(tool: string, kind: string, sessionId?: string): Invocation {
  const session = (sessionId !== undefined && sessionId.length > 0 ? sessionId : 'fs-fence') as unknown as DomainId
  const zero = INTENT_ANCHOR
  return {
    call: randomUUID() as unknown as DomainId,
    origin: { session, epoch: session, hostRun: 'fs-fence' as unknown as DomainId },
    env: { kind: 'local', namespace: zero },
    tool,
    kind,
    args: zero,
    policy: zero,
    limits: zero,
    targets: [],
  }
}

type FileCallState = {
  readonly policy: SandboxExecutionPolicy
  readonly kind: RegistryOperationKind
  readonly tool: string
  scope?: FilesystemScope
  effectiveMode?: SandboxMode
  roots?: readonly string[]
  executionScope?: ExecutionScope
}

/**
 * Sandbox-enforcing filesystem backend over the multi-root scope. Registers as
 * `ctx.fs`; `ctx.sandboxPolicy` still owns the mode and the primary root, and
 * this class only widens the writable root set with the scope's additional
 * roots.
 */
export class MultiRootFileSystem extends LocalFileSystem {
  // `multiRootCompat` is deliberately absent: widening is scope-driven, and on
  // a release the contract has not verified the gated registry can never
  // populate the scope, so this provider degenerates to the upstream one.
  // Injecting the gate here would instead leave `ctx.fs` unprovided — and take
  // `ctx.shell`, `permissionPresets` and every fs-dependent row down with it —
  // which is a far louder failure than the documented "plugin not installed"
  // degradation (see src/compat.ts).
  static inject = ['sandboxPolicy', 'multiRootScope']

  // Only the newer backend has these methods. Install wrappers by capability,
  // rather than naming absent methods in the old backend's TypeScript surface.
  static {
    installAdditionalMutations(this.prototype, (receiver, method, args, invoke) =>
      receiver.additionalMutation(method, args, invoke))
  }

  private readonly defaultMode: SandboxMode
  private readonly calls = new AsyncLocalStorage<FileCallState>()
  private readonly enhanced: EnhancedFileSystem

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    // The conflict gate (`multiRootProviders`) verifies this brand rather than
    // `instanceof`, so a duplicated install still identifies the provider.
    brandMultiRootProvider(this, 'fs')
    this.defaultMode = ctx.sandboxPolicy.defaultMode

    const service = this
    const inner = createEnforcement({
      authority: {
        async admit(invocation) {
          const state = service.calls.getStore()
          const rights = (state?.executionScope?.roots ?? []).map(root => ({
            target: { member: root.id, components: [] },
            access: 'write' as const,
          }))
          return ok({
            call: invocation.call,
            stamps: [],
            snapshot: INTENT_ANCHOR,
            rights,
            deny: [],
          })
        },
      },
      resolveScope: () => {
        const state = this.calls.getStore()
        if (state?.executionScope === undefined) {
          return fail('stale-authorization', 'the filesystem operation has no admitted scope')
        }
        return ok(state.executionScope)
      },
    })
    const enforcement: ExecutionEnforcement = {
      ...inner,
      async withOperation<T>(
        invocation: Invocation,
        budget: Budget,
        body: Parameters<ExecutionEnforcement['withOperation']>[2],
      ): Promise<Result<T>> {
        const state = service.calls.getStore()
        if (state === undefined) return fail('stale-authorization', 'the filesystem mutation requires a live call context')
        return await service.withOperation(state.policy, state.kind, async filesystemScope => {
          state.scope = filesystemScope
          service.prepareExecution(state, filesystemScope)
          return await inner.withOperation(invocation, budget, body) as Result<T>
        })
      },
    }
    this.enhanced = createEnhancedFileSystem({
      enforcement,
      base: this.basePorts(),
      // The inherited LocalFileSystem owns the upstream atomic effect lock.
      // Keeping admission/target checks ahead of it preserves revocation order.
      lockMutations: false,
      platform: executionPlatform(),
      nowMonoMs: () => performance.now(),
      resolveCanonical: async displayPath => String((await this.resolve(displayPath)).targetKey),
      resolveInvocation: request => {
        const state = this.calls.getStore()
        return ok(fileInvocation(request.tool, request.operation, state?.policy.sessionId))
      },
    })
  }

  /** The deployment default mode — the capability fact the tool layer reads to advertise escalation. */
  override get sandboxMode(): SandboxMode {
    return this.defaultMode
  }

  /**
   * Fence the write by the per-call policy through the package provider, then
   * delegate the checked canonical target to the inherited atomic write.
   * @param target - the resolved target to write.
   * @param content - the full new file content.
   * @param expected - the write intent guarding the write; omit for unconditional.
   * @param signal - aborts before atomic publication takes effect.
   * @param sandboxPolicy - the per-call mode and workspace root; omit to use
   *   the deployment fallback.
   * @returns the write outcome from the inherited backend.
   */
  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const policy = structuredClone(sandboxPolicy ?? this.ctx.sandboxPolicy.resolve())
    const state = this.callState(policy, 'fs-write', 'write')
    return await this.calls.run(state, async () => {
      const control = signal === undefined ? undefined : { signal }
      const intent = fileIntentOf(expected)
      const result = await this.enhanced.writeText({
        displayPath: target.displayPath,
        content,
        tool: 'write',
        ...(intent === undefined ? {} : { intent }),
      }, control)
      const outcome = await this.unwrap(state, [target], result)
      return {
        operation: outcome.operation,
        version: FsVersion(outcome.version),
        before: outcome.before,
        after: outcome.after ?? content.replaceAll('\r\n', '\n'),
      }
    })
  }

  /**
   * Fence the edit by the per-call policy through the package provider, then
   * delegate the checked canonical target to the inherited atomic edit.
   * @param target - the resolved target to edit.
   * @param edit - the literal search/replace request.
   * @param expected - the version guard; omit for an unconditional edit.
   * @param signal - aborts before atomic publication takes effect.
   * @param sandboxPolicy - the per-call mode and workspace root; omit to use
   *   the deployment fallback.
   * @returns the edit outcome from the inherited backend.
   */
  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const policy = structuredClone(sandboxPolicy ?? this.ctx.sandboxPolicy.resolve())
    const state = this.callState(policy, 'fs-edit', 'edit')
    return await this.calls.run(state, async () => {
      const control = signal === undefined ? undefined : { signal }
      const result = await this.enhanced.editText({
        displayPath: target.displayPath,
        edit: { oldString: edit.oldString, newString: edit.newString, replaceAll: edit.replaceAll ?? false },
        tool: 'edit',
        ...(expected === undefined ? {} : { expectedVersion: String(expected.version) }),
      }, control)
      const outcome = await this.unwrap(state, [target], result)
      return { version: FsVersion(outcome.version), before: outcome.before, after: outcome.after }
    })
  }

  /** Fence every endpoint of a patch, delete, move or byte write under one admission. */
  private async additionalMutation(
    method: AdditionalMutation, args: unknown[], _invoke: (args: unknown[]) => unknown,
  ): Promise<unknown> {
    const policyIndex = method === 'deleteFile' ? 3 : 4
    const policy = structuredClone((args[policyIndex] as SandboxExecutionPolicy | undefined) ?? this.ctx.sandboxPolicy.resolve())
    const kind: RegistryOperationKind = method === 'patchText' ? 'fs-edit' : 'fs-write'
    const tool = method === 'patchText' ? 'patch' : method === 'deleteFile' ? 'delete' : method === 'moveFile' ? 'move' : 'write'
    const state = this.callState(policy, kind, tool)
    return await this.calls.run(state, async () => {
      if (method === 'writeBytes') {
        const target = args[0] as FsTarget
        const data = args[1] as Uint8Array
        const expected = args[2] as FsWriteIntent | undefined
        const signal = args[3] as AbortSignal | undefined
        const intent = fileIntentOf(expected)
        const result = await this.enhanced.writeBytes({
          displayPath: target.displayPath,
          data,
          tool,
          ...(intent === undefined ? {} : { intent }),
        }, this.controlOf(signal))
        const outcome = await this.unwrap(state, [target], result)
        return { operation: outcome.operation, version: FsVersion(outcome.version) } satisfies WriteBytesOutcomeLike
      }
      if (method === 'patchText') {
        const target = args[0] as FsTarget
        const hunks = args[1] as readonly PatchHunkLike[]
        const expected = args[2] as { version: FsVersion } | undefined
        const signal = args[3] as AbortSignal | undefined
        const result = await this.enhanced.patchText({
          displayPath: target.displayPath,
          hunks,
          tool,
          ...(expected === undefined ? {} : { expectedVersion: String(expected.version) }),
        }, this.controlOf(signal))
        const outcome = await this.unwrap(state, [target], result)
        return { version: FsVersion(outcome.version), before: outcome.before, after: outcome.after } satisfies FsEditOutcome
      }
      if (method === 'deleteFile') {
        const target = args[0] as FsTarget
        const expected = args[1] as { version: FsVersion } | undefined
        const signal = args[2] as AbortSignal | undefined
        const result = await this.enhanced.deleteFile({
          displayPath: target.displayPath,
          tool,
          ...(expected === undefined ? {} : { expectedVersion: String(expected.version) }),
        }, this.controlOf(signal))
        const outcome = await this.unwrap(state, [target], result)
        return { before: outcome.before } satisfies DeleteOutcomeLike
      }
      const source = args[0] as FsTarget
      const destination = args[1] as FsTarget
      const options = args[2] as {
        hunks?: readonly PatchHunkLike[]
        expectedSource?: { version: FsVersion }
        expectedDestination?: FsWriteIntent
      } | undefined
      const signal = args[3] as AbortSignal | undefined
      const expectedDestination = fileIntentOf(options?.expectedDestination)
      const moveOptions: PackageMoveOptions | undefined = options === undefined ? undefined : {
        ...(options.hunks === undefined ? {} : { hunks: options.hunks }),
        ...(options.expectedSource === undefined ? {} : { expectedSourceVersion: String(options.expectedSource.version) }),
        ...(expectedDestination === undefined ? {} : { expectedDestination }),
      }
      const result = await this.enhanced.moveFile({
        source: source.displayPath,
        destination: destination.displayPath,
        tool,
        ...(moveOptions === undefined ? {} : { options: moveOptions }),
      }, this.controlOf(signal))
      const outcome = await this.unwrap(state, [source, destination], result)
      const destinationOutcome: FsWriteOutcome = {
        operation: outcome.operation,
        version: FsVersion(outcome.version),
        before: outcome.before,
        after: outcome.after ?? '',
      }
      if (outcome.sourceDeleted) {
        return { sourceBefore: outcome.sourceBefore, destination: destinationOutcome, sourceDeleted: true } satisfies MoveOutcomeLike
      }
      const failure = outcome.sourceFailure ?? {
        code: 'FS_IO_ERROR',
        message: `cannot delete source "${source.displayPath}": source removal did not complete`,
      }
      return {
        sourceBefore: outcome.sourceBefore,
        destination: destinationOutcome,
        sourceDeleted: false,
        sourceFailure: { code: fsCodeOf(failure.code), message: failure.message },
      } satisfies MoveOutcomeLike
    })
  }

  private callState(policy: SandboxExecutionPolicy, kind: RegistryOperationKind, tool: string): FileCallState {
    return { policy, kind, tool }
  }

  private controlOf(signal: AbortSignal | undefined): FileMutationControl | undefined {
    return signal === undefined ? undefined : { signal }
  }

  /** Re-resolve and map a package failure back into the root's pinned FsError contract. */
  private async unwrap<T>(
    state: FileCallState,
    targets: readonly FsTarget[],
    result: Result<T>,
  ): Promise<T> {
    if (result.ok) return result.value
    const error = result.error
    if (SCOPE_DENIAL_CODES[error.code] === true && state.scope !== undefined && state.executionScope !== undefined) {
      const candidates = await Promise.all(targets.map(async target => ({
        target,
        fresh: await this.freshTargetKey(target),
      })))
      for (const candidate of candidates) {
        if (locateTarget(state.executionScope, candidate.fresh).kind === 'denied') {
          this.throwExecutionDenial(
            candidate.target, state.scope, state.executionScope, candidate.fresh,
            state.effectiveMode!, state.roots!,
          )
        }
      }
      const matched = candidates.find(candidate =>
        error.message.includes(candidate.fresh) || error.message.includes(candidate.target.displayPath))
      const chosen = matched ?? candidates[0]
      if (chosen !== undefined) {
        this.throwExecutionDenial(
          chosen.target, state.scope, state.executionScope, chosen.fresh,
          state.effectiveMode!, state.roots!,
        )
      }
    }
    if (error.code === 'cancelled') {
      throw new FsError(`${state.tool} aborted`, 'FS_ABORTED')
    }
    throw new FsError(error.message, fsCodeOf(error.code))
  }

  private async freshTargetKey(target: FsTarget): Promise<string> {
    try {
      return String((await this.resolve(target.displayPath)).targetKey)
    } catch {
      return String(target.targetKey)
    }
  }

  private prepareExecution(state: FileCallState, scope: FilesystemScope): void {
    const effectiveMode: SandboxMode = scope.authority === 'unavailable' && state.policy.mode === 'danger-full-access'
      ? 'workspace-write'
      : state.policy.mode
    const roots = effectiveMode === 'danger-full-access' ? [] : this.rootsFor({ ...state.policy, mode: effectiveMode }, scope)
    state.effectiveMode = effectiveMode
    state.roots = roots
    state.executionScope = this.executionScope(state.policy, scope, effectiveMode, roots)
  }

  /** The provider must also work without the gated registry (ADR-0009). */
  private async withOperation<T>(policy: SandboxExecutionPolicy, kind: RegistryOperationKind, body: (scope: FilesystemScope) => Promise<T>): Promise<T> {
    const registry = this.ctx.get('multiRootRegistry')
    if (registry !== undefined) return registry.withOperation(policy, kind, operation => body(operation.scope))
    return body(this.ctx.multiRootScope.resolve(policy))
  }

  /**
   * The writable roots of one confined call: the upstream derivation (primary
   * root plus the platform temp areas, canonical and deduplicated — empty
   * under `read-only`) widened by the scope's EFFECTIVE writable members.
   * Under `read-only` that is exactly the fixed `read-write` roots (the tool
   * cap may already have emptied the scope's list), so an explicit grant
   * survives a globally read-only session. An unavailable registry authority
   * never contributes members: a process that cannot read the store grants
   * only the primary root (and no shared temp grant).
   * @param policy - the per-call policy.
   * @param scope - the scope resolved once for this call; both the fence and
   *   the denial message below share it instead of re-resolving.
   * @returns the canonical writable roots; possibly empty.
   */
  private rootsFor(policy: SandboxExecutionPolicy, scope: FilesystemScope): string[] {
    // Unknown registrations may deny any shared temp subtree. Only the primary
    // root is provably disjoint from this primary's additional registrations.
    if (scope.authority === 'unavailable') return policy.mode === 'read-only' ? [] : [scope.primaryRoot]
    const roots = writableRoots(policy)
    for (const root of scope.writableRoots) {
      // Admission permits in-flight effects, never following a replaced path.
      try { if (canonicalPath(root) !== root || !statSync(root).isDirectory()) continue } catch { continue }
      if (!roots.includes(root)) roots.push(root)
    }
    return roots
  }

  /**
   * Build the package execution scope for one fence check. The root scope has
   * already resolved the session mode, tool cap, escalation, and protected-home
   * facts; this projection preserves its exact deny set and allow-list so the
   * package's write authorization is the one decision point.
   */
  private executionScope(
    policy: SandboxExecutionPolicy,
    scope: FilesystemScope,
    effectiveMode: SandboxMode,
    roots: readonly string[],
  ): ExecutionScope {
    const key = executionKey(scope.primaryRoot)
    const deniedRoots = [...scope.deniedRoots]
    if (scope.authority === 'unavailable') {
      // The clamp: only the Session origin stays writable under writable
      // modes; no shared temp or member grant is trusted.
      return createExecutionScope({
        key,
        primaryRoot: scope.primaryRoot,
        roots: [],
        writableRoots: [],
        deniedRoots,
        authority: 'unavailable',
        mode: 'enhanced',
        sessionMode: effectiveMode,
        platform: executionPlatform(),
        tempRoots: [],
      })
    }
    if (effectiveMode === 'danger-full-access') {
      // Full-access with a deny boundary: the package authorizes every
      // non-denied path; explicit denies are checked first.
      return createExecutionScope({
        key,
        primaryRoot: scope.primaryRoot,
        roots: executionRows(scope.roots, effectiveMode),
        writableRoots: scope.roots.map(root => root.path),
        deniedRoots,
        authority: 'available',
        mode: 'enhanced',
        sessionMode: effectiveMode,
        platform: executionPlatform(),
        tempRoots: [],
      })
    }
    const allowed = new Set(roots)
    const allowedRows = executionRows(scope.roots, effectiveMode, allowed)
    if (effectiveMode === 'read-only') {
      // Only fixed read-write members remain writable in a read-only session.
      return createExecutionScope({
        key,
        primaryRoot: canonicalPath(policy.workspaceRoot),
        roots: allowedRows,
        writableRoots: allowedRows.map(root => root.path),
        deniedRoots,
        authority: 'available',
        mode: 'enhanced',
        sessionMode: effectiveMode,
        platform: executionPlatform(),
        tempRoots: [],
      })
    }
    const primaryRoot = canonicalPath(policy.workspaceRoot)
    const memberPaths = new Set(allowedRows.map(root => root.path))
    return createExecutionScope({
      key,
      primaryRoot,
      roots: allowedRows,
      writableRoots: allowedRows.map(root => root.path),
      deniedRoots,
      authority: 'available',
      mode: 'enhanced',
      sessionMode: effectiveMode,
      platform: executionPlatform(),
      tempRoots: roots.filter(root => root !== primaryRoot && !memberPaths.has(root)),
    })
  }

  /** Translate a package write denial back into the fence's pinned FsError. */
  private throwExecutionDenial(
    target: FsTarget,
    scope: FilesystemScope,
    executionScope: ExecutionScope,
    canonicalTarget: string,
    effectiveMode: SandboxMode,
    roots: readonly string[],
  ): never {
    const location = locateTarget(executionScope, canonicalTarget)
    if (location.kind === 'denied') {
      const boundary = location.boundary
      const root = scope.roots.find(candidate => candidate.path === boundary)
      const reason = boundary === scope.protectedHome
        ? `${boundary} is the DSH home directory, which is protected under danger-full-access while workspace restrictions apply`
        : root?.access === 'read-only' || root === undefined
          ? `${boundary} is a read-only additional root`
          : `${boundary} is an additional root this call may not write`
      throw new FsError(`cannot write "${target.displayPath}": ${reason}`, 'FS_SANDBOX_DENIED')
    }
    let denial = `cannot write "${target.displayPath}": file access denied under ${effectiveMode} mode`
    if (scope.additionalRoots.length > 0) denial += `; allowed roots: ${roots.join(', ')}`
    throw new FsError(denial, 'FS_SANDBOX_DENIED')
  }

  /**
   * Route each checked effect to the inherited local backend. The package
   * provider has already re-resolved and authorized the canonical target; the
   * base port reuses that exact target identity without re-resolving a stale
   * display path, and keeps the local backend's locks, version guards, staging
   * and error vocabulary.
   */
  private basePorts(): FileBasePorts {
    const targetOf = (target: FileBaseTarget): FsTarget => ({
      targetKey: FsTargetKey(target.canonical),
      displayPath: target.displayPath,
    })
    const versionGuard = (version: string | undefined): { version: FsVersion } | undefined =>
      version === undefined ? undefined : { version: FsVersion(version) }
    return {
      writeText: async input => {
        const result = await this.callBase<FsWriteOutcome>('writeText', [
          targetOf(input.target), input.content, fsWriteIntentOf(input.expected), input.signal,
        ])
        return {
          operation: result.operation,
          version: String(result.version),
          before: result.before,
          after: result.after,
        }
      },
      writeBytes: async input => {
        const result = await this.callBase<WriteBytesOutcomeLike>('writeBytes', [
          targetOf(input.target), input.data, fsWriteIntentOf(input.expected), input.signal,
        ])
        return { operation: result.operation, version: String(result.version) }
      },
      editText: async input => {
        const result = await this.callBase<FsEditOutcome>('editText', [
          targetOf(input.target),
          { ...input.edit, replaceAll: input.edit.replaceAll ?? false },
          versionGuard(input.expectedVersion),
          input.signal,
        ])
        return { version: String(result.version), before: result.before, after: result.after }
      },
      patchText: async input => {
        const result = await this.callBase<FsEditOutcome>('patchText', [
          targetOf(input.target), input.hunks ?? [], versionGuard(input.expectedVersion), input.signal,
        ])
        return { version: String(result.version), before: result.before, after: result.after }
      },
      deleteFile: async input => {
        const result = await this.callBase<DeleteOutcomeLike>('deleteFile', [
          targetOf(input.target), versionGuard(input.expectedVersion), input.signal,
        ])
        return { before: result.before }
      },
      moveFile: async input => {
        const options = input.options === undefined ? undefined : {
          ...(input.options.hunks === undefined ? {} : { hunks: input.options.hunks }),
          ...(input.options.expectedSourceVersion === undefined
            ? {}
            : { expectedSource: { version: FsVersion(input.options.expectedSourceVersion) } }),
          ...(input.options.expectedDestination === undefined
            ? {}
            : { expectedDestination: fsWriteIntentOf(input.options.expectedDestination) ?? { kind: 'createIfAbsent' } }),
        }
        const result = await this.callBase<MoveOutcomeLike>('moveFile', [
          targetOf(input.source), targetOf(input.destination), options, input.signal,
        ])
        const destination = {
          operation: result.destination.operation,
          version: String(result.destination.version),
          before: result.destination.before,
          after: result.destination.after,
        }
        if (result.sourceDeleted) {
          return { sourceBefore: result.sourceBefore, destination, sourceDeleted: true }
        }
        return {
          sourceBefore: result.sourceBefore,
          destination,
          sourceDeleted: false,
          sourceFailure: { code: String(result.sourceFailure.code), message: result.sourceFailure.message },
        }
      },
    }
  }

  private async callBase<T>(method: string, args: unknown[]): Promise<T> {
    const inherited: unknown = Reflect.get(LocalFileSystem.prototype, method)
    if (typeof inherited !== 'function') {
      throw new Error(`multi-root workspace: the local filesystem backend has no ${method} method`)
    }
    return await Reflect.apply(inherited, this, args) as T
  }
}

export default MultiRootFileSystem
