/**
 * Enhanced dual Provider: multi-root filesystem effects and kernel-dialect
 * profile adaptation. Every public mutation enters one operation frame and
 * shares one frozen scope with the process dialects.
 */

import { randomUUID } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import type {
  Admission,
  Budget,
  Invocation,
  Opaque,
  Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Hash, Id, Platform, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import {
  brandEnhancedProvider,
  enhancedBrandMeta,
  validateEnhancedPair,
  type EnhancedProviderPair,
} from './internal/brand.ts'
import {
  denyProfileArgs,
  DialectUnrecognizedError,
  detectDialect,
  graftProfileArgs,
  restrictProfileArgs,
  splitConfined,
  widenProfileArgs,
  type ConfinedShape,
  type SandboxPolicy,
} from './internal/dialects.ts'
import {
  classifyFsError,
  DialectUnrecognizedError as DialectError,
  errorMessage,
  ExecutionError,
  FsExecutionError,
  SandboxUnavailableError,
} from './internal/errors.ts'
import {
  authorizeWritePath,
  type ExecutionScope,
} from './internal/scope.ts'
import {
  assertStableRoot,
  assertTrustedParentChain,
  canonicalPath,
  freshTargetPath,
} from './internal/path.ts'
import {
  createFileEffectEngine,
  type ApplyHunks,
  type FileEffectEngine,
  type DeleteOutcome,
  type EditOutcome,
  type FileEffectHooks,
  type FileIntent,
  type FsEditRequest,
  type MoveOptions,
  type MoveOutcome,
  type ObservedVersion,
  type PatchHunkLike,
  type WriteOutcome,
} from './internal/file-effects.ts'
import { currentFrame, rememberProfile, setDenyPrefix } from './internal/frame.ts'
import type { ExecutionEnforcement } from './runtime.ts'
import {
  parseWindowsProfile,
  restrictWindowsProfile,
  rootDenySid,
  widenWindowsProfile,
  windowsRunnerPath,
  workspaceScopeSid,
} from './internal/windows-profile.ts'

export {
  canonicalPath,
  denyProfileArgs,
  detectDialect,
  graftProfileArgs,
  parseWindowsProfile,
  restrictProfileArgs,
  restrictWindowsProfile,
  rootDenySid,
  splitConfined,
  widenProfileArgs,
  widenWindowsProfile,
  workspaceScopeSid,
  windowsRunnerPath,
  validateEnhancedPair,
}
export type { EnhancedProviderPair } from './internal/brand.ts'
export type { FileIntent, FileIntentGuard, FileBinding, FileEffectHooks, FsEditRequest, PatchHunkLike, MoveOptions, ObservedVersion } from './internal/file-effects.ts'
export type { SandboxPolicy, SandboxMode, RunnerDialect } from './internal/dialects.ts'
export { DialectUnrecognizedError, SandboxUnavailableError }

/* -------------------------------------------------------------------------- */
/* Shared mutation plumbing                                                  */
/* -------------------------------------------------------------------------- */

export type FileMutationOperation =
  | 'writeText'
  | 'writeBytes'
  | 'editText'
  | 'patchText'
  | 'deleteFile'
  | 'moveFile'
  | 'applyPatch'

export type FileMutationRequest = {
  readonly operation: FileMutationOperation
  readonly tool: string
  readonly paths: readonly {
    readonly displayPath: string
    readonly action?: 'write' | 'source' | 'destination'
    readonly targetKey?: string
  }[]
  readonly details?: Readonly<Record<string, unknown>>
}

export type FileMutationControl = {
  readonly budget?: Budget
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export type FileBaseWriteIntent =
  | { readonly kind: 'createIfAbsent' }
  | { readonly kind: 'replaceIfVersion'; readonly version: string }

export type FileBaseWriteOutcome = {
  readonly operation: 'create' | 'update'
  readonly version: string
  readonly before: string | null
  readonly after?: string
}

export type FileBaseWriteBytesOutcome = {
  readonly operation: 'create' | 'update'
  readonly version: string
}

export type FileBaseEditOutcome = {
  readonly version: string
  readonly before: string
  readonly after: string
}

export type FileBaseDeleteOutcome = {
  readonly before: string | null
}

export type FileBaseMoveOutcome = {
  readonly sourceBefore: string | null
  readonly destination: FileBaseWriteOutcome
  readonly sourceDeleted: boolean
  readonly sourceFailure?: Readonly<{ code: string; message: string }>
}

export type FileBaseTarget = {
  readonly displayPath: string
  readonly canonical: string
}

/**
 * Structural host filesystem ports. When supplied, the provider still owns
 * admission, one frozen scope, target re-resolution, deny/redirect/symlink
 * checks, mutation locking and intent conversion; the host performs only the
 * checked atomic effect on the canonical target it was handed.
 */
export type FileBasePorts = {
  readonly writeText?: (input: {
    readonly target: FileBaseTarget
    readonly content: string
    readonly expected?: FileBaseWriteIntent
    readonly signal?: AbortSignal
  }) => Promise<FileBaseWriteOutcome>
  readonly writeBytes?: (input: {
    readonly target: FileBaseTarget
    readonly data: Uint8Array
    readonly expected?: FileBaseWriteIntent
    readonly signal?: AbortSignal
  }) => Promise<FileBaseWriteBytesOutcome>
  readonly editText?: (input: {
    readonly target: FileBaseTarget
    readonly edit: FsEditRequest
    readonly expectedVersion?: string
    readonly signal?: AbortSignal
  }) => Promise<FileBaseEditOutcome>
  readonly patchText?: (input: {
    readonly target: FileBaseTarget
    readonly hunks?: readonly PatchHunkLike[]
    readonly expectedVersion?: string
    readonly signal?: AbortSignal
  }) => Promise<FileBaseEditOutcome>
  readonly deleteFile?: (input: {
    readonly target: FileBaseTarget
    readonly expectedVersion?: string
    readonly signal?: AbortSignal
  }) => Promise<FileBaseDeleteOutcome>
  readonly moveFile?: (input: {
    readonly source: FileBaseTarget
    readonly destination: FileBaseTarget
    readonly options?: {
      readonly hunks?: readonly PatchHunkLike[]
      readonly expectedSourceVersion?: string
      readonly expectedDestination?: FileBaseWriteIntent
    }
    readonly signal?: AbortSignal
  }) => Promise<FileBaseMoveOutcome>
}

export type EnhancedFileSystemOptions = {
  readonly applyHunks?: ApplyHunks
  readonly enforcement: ExecutionEnforcement
  readonly resolveInvocation: (input: FileMutationRequest) => Result<Invocation>
  readonly base?: FileBasePorts
  readonly resolveCanonical?: (displayPath: string) => Promise<string>
  /** Host-owned backends may serialize effects themselves; default keeps package locking. */
  readonly lockMutations?: boolean
  readonly hooks?: FileEffectHooks
  readonly maxBasisBytes?: number
  readonly platform?: Platform
  readonly nowMonoMs?: () => number
  readonly boot?: object
  readonly activation?: Id
  readonly generation?: U64
  readonly artifact?: Hash
}

export type FileWriteInput = {
  readonly displayPath: string
  readonly content: string
  readonly intent?: FileIntent
  readonly tool?: string
}

export type FileWriteBytesInput = {
  readonly displayPath: string
  readonly data: Uint8Array
  readonly intent?: FileIntent
  readonly tool?: string
}

export type FileEditInput = {
  readonly displayPath: string
  readonly edit: FsEditRequest
  readonly expectedVersion?: string
  readonly tool?: string
}

export type FilePatchInput = {
  readonly displayPath: string
  readonly hunks?: readonly PatchHunkLike[]
  readonly expectedVersion?: string
  readonly tool?: string
}

export type FileDeleteInput = {
  readonly displayPath: string
  readonly expectedVersion?: string
  readonly tool?: string
}

export type FileMoveInput = {
  readonly source: string
  readonly destination: string
  readonly options?: MoveOptions
  readonly tool?: string
}

export type PatchAction =
  | { readonly kind: 'add'; readonly path: string; readonly content: string }
  | { readonly kind: 'update'; readonly path: string; readonly hunks?: readonly PatchHunkLike[]; readonly moveTo?: string; readonly expectedVersion?: string }
  | { readonly kind: 'delete'; readonly path: string; readonly expectedVersion?: string }

export type PatchActionOutcome = {
  readonly action: PatchAction
  readonly status: 'completed' | 'skipped' | 'unknown'
  readonly code?: string
  readonly message?: string
  readonly outcome?: unknown
}

export type PatchBatchOutcome = {
  readonly completed: readonly PatchActionOutcome[]
  readonly skipped: readonly PatchActionOutcome[]
  readonly unknown: readonly PatchActionOutcome[]
  readonly results: readonly PatchActionOutcome[]
}

export type EnhancedWriteOutcome = WriteOutcome & { readonly after?: string }
export type EnhancedMoveOutcome = MoveOutcome & { readonly after?: string }

export interface EnhancedFileSystem {
  readonly platform: Platform
  writeText(input: FileWriteInput, control?: FileMutationControl): Promise<Result<EnhancedWriteOutcome>>
  writeBytes(input: FileWriteBytesInput, control?: FileMutationControl): Promise<Result<WriteOutcome>>
  editText(input: FileEditInput, control?: FileMutationControl): Promise<Result<EditOutcome>>
  patchText(input: FilePatchInput, control?: FileMutationControl): Promise<Result<EditOutcome>>
  deleteFile(input: FileDeleteInput, control?: FileMutationControl): Promise<Result<DeleteOutcome>>
  moveFile(input: FileMoveInput, control?: FileMutationControl): Promise<Result<EnhancedMoveOutcome>>
  applyPatch(actions: readonly PatchAction[], control?: FileMutationControl): Promise<Result<PatchBatchOutcome>>
  observeVersion(displayPath: string): Promise<ObservedVersion | null>
}

function nowOf(options: { nowMonoMs?: () => number }): () => number {
  return options.nowMonoMs ?? (() => Date.now())
}

function budgetFor(
  options: { nowMonoMs?: () => number },
  control: FileMutationControl | undefined,
): Budget {
  if (control?.budget !== undefined) return control.budget
  const now = nowOf(options)
  const controller = new AbortController()
  if (control?.signal?.aborted === true) controller.abort(control.signal.reason)
  else if (control?.signal !== undefined) control.signal.addEventListener('abort', () => controller.abort(control.signal?.reason), { once: true })
  return { signal: controller.signal, deadlineMonoMs: now() + (control?.timeoutMs ?? 300_000) }
}

function platformOf(options: { platform?: Platform }): Platform {
  if (options.platform !== undefined) return options.platform
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

function denialError(error: { code: string; message: string }): FsExecutionError {
  return new FsExecutionError(error.code, error.message)
}

function targetGuard(
  scope: ExecutionScope,
  admission: Admission,
  platform: Platform,
  resolveCanonical: (displayPath: string) => Promise<string>,
): (displayPath: string, action: 'write' | 'source' | 'destination' | 'parent') => Promise<{ canonical: string; root?: string }> {
  return async (displayPath, action) => {
    const canonical = await resolveCanonical(displayPath)
    const authorized = authorizeWritePath({
      scope,
      canonicalTarget: canonical,
      admission,
      ...(action === 'parent' ? { allowAncestorForParentCreation: true } : {}),
    })
    if (!authorized.ok) throw denialError(authorized.error)
    const location = authorized.value.location
    if (location.kind === 'member') {
      assertStableRoot(location.root.path, platform)
      assertTrustedParentChain(location.root.path, canonical, platform)
      return { canonical, root: location.root.path }
    }
    if (location.kind === 'primary') {
      assertStableRoot(scope.primaryRoot, platform)
      assertTrustedParentChain(scope.primaryRoot, canonical, platform)
      return { canonical, root: scope.primaryRoot }
    }
    if (location.kind === 'temp') return { canonical, root: location.root }
    return { canonical }
  }
}

function verifyRoots(scope: ExecutionScope, platform: Platform): void {
  for (const root of scope.roots) assertStableRoot(root.path, platform)
}

function baseWriteIntentOf(intent: FileIntent | undefined): FileBaseWriteIntent | undefined {
  const guard = intent?.guard
  if (guard === undefined || guard.kind === 'unconditional') return undefined
  if (guard.kind === 'createIfAbsent') return { kind: 'createIfAbsent' }
  return { kind: 'replaceIfVersion', version: guard.versionDigest }
}

type MutationLocks = {
  run<T>(keys: readonly string[], body: () => Promise<Result<T>>): Promise<Result<T>>
}

function createMutationLocks(): MutationLocks {
  const tails = new Map<string, Promise<void>>()
  return {
    async run<T>(keys: readonly string[], body: () => Promise<Result<T>>): Promise<Result<T>> {
      const order = [...new Set(keys.filter(key => key.length > 0))].sort()
      const held: { key: string; release: () => void; tail: Promise<void> }[] = []
      const releaseHeld = (): void => {
        for (const item of held.reverse()) {
          item.release()
          if (tails.get(item.key) === item.tail) tails.delete(item.key)
        }
      }
      for (const key of order) {
        const previous = tails.get(key) ?? Promise.resolve()
        let resolveCurrent!: () => void
        const current = new Promise<void>(resolve => { resolveCurrent = resolve })
        const tail = previous.then(() => current)
        tails.set(key, tail)
        await previous
        held.push({ key, release: resolveCurrent, tail })
      }
      try {
        return await body()
      } finally {
        releaseHeld()
      }
    },
  }
}

function lockKeyOf(displayPath: string, targetKey: string | undefined, platform: Platform): string {
  const normalized = resolvePath(targetKey ?? displayPath)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

async function runMutation<T>(
  options: EnhancedFileSystemOptions,
  request: FileMutationRequest,
  control: FileMutationControl | undefined,
  locks: MutationLocks,
  body: (input: {
    scope: ExecutionScope
    admission: Admission
    invocation: Invocation
    engine: FileEffectEngine
    guard: ReturnType<typeof targetGuard>
    signal: AbortSignal
    handle: Opaque
    platform: Platform
  }) => Promise<T>,
): Promise<Result<T>> {
  const prepared = options.resolveInvocation(request)
  if (!prepared.ok) return prepared
  const invocation = prepared.value
  const budget = budgetFor(options, control)
  const platform = platformOf(options)
  const resolveCanonical = options.resolveCanonical ?? freshTargetPath
  const lockKeys = request.paths.map(path => lockKeyOf(path.displayPath, path.targetKey, platform))
  const perform = async () => await options.enforcement.withOperation(invocation, budget, async handle => {
    const view = options.enforcement.assertActive(handle)
    verifyRoots(view.scope, platform)
    const guard = targetGuard(view.scope, view.admission, platform, resolveCanonical)
    const engine = createFileEffectEngine({
      guard,
      signal: budget.signal,
      ...(options.applyHunks === undefined ? {} : { applyHunks: options.applyHunks }),
      ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
      platform,
      ...(options.maxBasisBytes === undefined ? {} : { maxBasisBytes: options.maxBasisBytes }),
    })
    try {
      const value = await body({ scope: view.scope, admission: view.admission, invocation, engine, guard, signal: budget.signal, handle, platform })
      return ok(value)
    } catch (error) {
      if (error instanceof ExecutionError) return fail(error.code, error.message)
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (typeof code === 'string' && code.startsWith('FS_')) return fail(code, errorMessage(error))
      if (typeof code === 'string') {
        const classified = classifyFsError(request.operation, request.paths[0]?.displayPath ?? '', error)
        if (classified instanceof ExecutionError) return fail(classified.code, classified.message)
        return fail('FS_IO_ERROR', errorMessage(classified))
      }
      return fail('FS_IO_ERROR', errorMessage(error))
    }
  })
  return options.lockMutations === false ? await perform() : await locks.run(lockKeys, perform)
}

/** Create the Enhanced filesystem provider. */
export function createEnhancedFileSystem(options: EnhancedFileSystemOptions): EnhancedFileSystem {
  const platform = platformOf(options)
  const boot = options.boot ?? {}
  const locks = createMutationLocks()
  const fs: EnhancedFileSystem = {
    platform,
    async writeText(input, control) {
      return await runMutation(options, {
        operation: 'writeText',
        tool: input.tool ?? 'write',
        paths: [{ displayPath: input.displayPath, action: 'write' }],
      }, control, locks, async ({ engine, guard, signal }) => {
        if (options.base?.writeText !== undefined) {
          const checked = await guard(input.displayPath, 'write')
          const expected = baseWriteIntentOf(input.intent)
          const outcome = await options.base.writeText({
            target: { displayPath: input.displayPath, canonical: checked.canonical },
            content: input.content,
            ...(expected === undefined ? {} : { expected }),
            signal,
          })
          return {
            operation: outcome.operation,
            version: outcome.version,
            path: checked.canonical,
            before: outcome.before,
            ...(outcome.after === undefined ? {} : { after: outcome.after }),
            residue: [],
          }
        }
        return await engine.writeText(input.displayPath, input.content, input.intent)
      })
    },
    async writeBytes(input, control) {
      return await runMutation(options, {
        operation: 'writeBytes',
        tool: input.tool ?? 'write',
        paths: [{ displayPath: input.displayPath, action: 'write' }],
      }, control, locks, async ({ engine, guard, signal }) => {
        if (options.base?.writeBytes !== undefined) {
          const checked = await guard(input.displayPath, 'write')
          const expected = baseWriteIntentOf(input.intent)
          const outcome = await options.base.writeBytes({
            target: { displayPath: input.displayPath, canonical: checked.canonical },
            data: input.data,
            ...(expected === undefined ? {} : { expected }),
            signal,
          })
          return { operation: outcome.operation, version: outcome.version, path: checked.canonical, before: null, residue: [] }
        }
        return await engine.writeBytes(input.displayPath, input.data, input.intent)
      })
    },
    async editText(input, control) {
      return await runMutation(options, {
        operation: 'editText',
        tool: input.tool ?? 'edit',
        paths: [{ displayPath: input.displayPath, action: 'write' }],
      }, control, locks, async ({ engine, guard, signal }) => {
        if (options.base?.editText !== undefined) {
          const checked = await guard(input.displayPath, 'write')
          const outcome = await options.base.editText({
            target: { displayPath: input.displayPath, canonical: checked.canonical },
            edit: input.edit,
            ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
            signal,
          })
          return { version: outcome.version, before: outcome.before, after: outcome.after, path: checked.canonical, residue: [] }
        }
        return await engine.editText(input.displayPath, input.edit, input.expectedVersion)
      })
    },
    async patchText(input, control) {
      return await runMutation(options, {
        operation: 'patchText',
        tool: input.tool ?? 'edit',
        paths: [{ displayPath: input.displayPath, action: 'write' }],
      }, control, locks, async ({ engine, guard, signal }) => {
        if (options.base?.patchText !== undefined) {
          const checked = await guard(input.displayPath, 'write')
          const outcome = await options.base.patchText({
            target: { displayPath: input.displayPath, canonical: checked.canonical },
            ...(input.hunks === undefined ? {} : { hunks: input.hunks }),
            ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
            signal,
          })
          return { version: outcome.version, before: outcome.before, after: outcome.after, path: checked.canonical, residue: [] }
        }
        return await engine.patchText(input.displayPath, input.hunks, input.expectedVersion)
      })
    },
    async deleteFile(input, control) {
      return await runMutation(options, {
        operation: 'deleteFile',
        tool: input.tool ?? 'delete',
        paths: [{ displayPath: input.displayPath, action: 'source' }],
      }, control, locks, async ({ engine, guard, signal }) => {
        if (options.base?.deleteFile !== undefined) {
          const checked = await guard(input.displayPath, 'source')
          const outcome = await options.base.deleteFile({
            target: { displayPath: input.displayPath, canonical: checked.canonical },
            ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
            signal,
          })
          return { before: outcome.before, path: checked.canonical, residue: [] }
        }
        return await engine.deleteFile(input.displayPath, input.expectedVersion)
      })
    },
    async moveFile(input, control) {
      return await runMutation(options, {
        operation: 'moveFile',
        tool: input.tool ?? 'move',
        paths: [
          { displayPath: input.source, action: 'source' },
          { displayPath: input.destination, action: 'destination' },
        ],
      }, control, locks, async ({ engine, guard, signal }) => {
        if (options.base?.moveFile !== undefined) {
          const source = await guard(input.source, 'source')
          const destination = await guard(input.destination, 'destination')
          const moveOptions = input.options
          const expectedDestination = baseWriteIntentOf(moveOptions?.expectedDestination)
          const optionsOut = moveOptions === undefined ? undefined : {
            ...(moveOptions.hunks === undefined ? {} : { hunks: moveOptions.hunks }),
            ...(moveOptions.expectedSourceVersion === undefined ? {} : { expectedSourceVersion: moveOptions.expectedSourceVersion }),
            ...(expectedDestination === undefined ? {} : { expectedDestination }),
          }
          const outcome = await options.base.moveFile({
            source: { displayPath: input.source, canonical: source.canonical },
            destination: { displayPath: input.destination, canonical: destination.canonical },
            ...(optionsOut === undefined ? {} : { options: optionsOut }),
            signal,
          })
          return {
            sourceBefore: outcome.sourceBefore,
            operation: outcome.destination.operation,
            version: outcome.destination.version,
            path: destination.canonical,
            before: outcome.destination.before,
            ...(outcome.destination.after === undefined ? {} : { after: outcome.destination.after }),
            sourceDeleted: outcome.sourceDeleted,
            status: outcome.sourceDeleted ? 'complete' : 'source-kept',
            ...(outcome.sourceFailure === undefined
              ? {}
              : { sourceFailure: { code: outcome.sourceFailure.code, message: outcome.sourceFailure.message } }),
            residue: [],
          }
        }
        return await engine.moveFile(input.source, input.destination, input.options)
      })
    },
    async applyPatch(actions, control) {
      const results: PatchActionOutcome[] = []
      let failed = false
      for (const action of actions) {
        if (failed) {
          results.push({ action, status: 'skipped', code: 'not-attempted', message: 'earlier patch action did not complete' })
          continue
        }
        let result: Result<unknown>
        if (action.kind === 'add') {
          result = await this.writeText({ displayPath: action.path, content: action.content, tool: 'apply_patch' }, control)
        } else if (action.kind === 'update') {
          if (action.moveTo !== undefined) {
            result = await this.moveFile({
              source: action.path,
              destination: action.moveTo,
              options: {
                ...(action.hunks === undefined ? {} : { hunks: action.hunks }),
                ...(action.expectedVersion === undefined ? {} : { expectedSourceVersion: action.expectedVersion }),
              },
              tool: 'apply_patch',
            }, control)
          } else {
            result = await this.patchText({
              displayPath: action.path,
              tool: 'apply_patch',
              ...(action.hunks === undefined ? {} : { hunks: action.hunks }),
              ...(action.expectedVersion === undefined ? {} : { expectedVersion: action.expectedVersion }),
            }, control)
          }
        } else {
          result = await this.deleteFile({
            displayPath: action.path,
            tool: 'apply_patch',
            ...(action.expectedVersion === undefined ? {} : { expectedVersion: action.expectedVersion }),
          }, control)
        }
        if (result.ok) {
          const outcome = result.value as { status?: unknown } | null | undefined
          if (outcome !== null && typeof outcome === 'object' && outcome.status === 'unknown') {
            results.push({ action, status: 'unknown', outcome: result.value })
            failed = true
          } else {
            results.push({ action, status: 'completed', outcome: result.value })
          }
        } else {
          const status = result.error.code === 'outcome-unknown' ? 'unknown' : 'skipped'
          results.push({ action, status, code: result.error.code, message: result.error.message })
          failed = true
        }
      }
      return ok({
        completed: results.filter(row => row.status === 'completed'),
        skipped: results.filter(row => row.status === 'skipped'),
        unknown: results.filter(row => row.status === 'unknown'),
        results,
      })
    },
    async observeVersion(displayPath) {
      try {
        const resolveCanonical = options.resolveCanonical ?? freshTargetPath
        const guard = async (path: string) => ({ canonical: await resolveCanonical(path) })
        const engine = createFileEffectEngine({
          guard,
          ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
          platform,
          ...(options.maxBasisBytes === undefined ? {} : { maxBasisBytes: options.maxBasisBytes }),
        })
        return await engine.observeVersion(displayPath)
      } catch {
        return null
      }
    },
  }
  brandEnhancedProvider(fs, enhancedBrandMeta({
    boot,
    activation: options.activation ?? randomUUID() as Id,
    generation: options.generation ?? '1' as U64,
    artifact: options.artifact ?? ('0'.repeat(64)) as Hash,
  }, 'fs'))
  return fs
}

/* -------------------------------------------------------------------------- */
/* Enhanced sandbox Provider                                                 */
/* -------------------------------------------------------------------------- */

export type ConfinedArgvLike = {
  readonly argv: readonly string[]
  readonly enforcement?: string
  readonly denialSignatures?: readonly string[]
  readonly runnerFailureRules?: readonly unknown[]
  readonly [key: string]: unknown
}

export type BaseConfine = (
  argv: readonly string[],
  policy: SandboxPolicy,
  signal?: AbortSignal,
) => ConfinedArgvLike | Promise<ConfinedArgvLike>

export type EnhancedConfinementErrorKind = 'widen' | 'restrict' | 'clamp' | 'probe'

export type EnhancedConfinementErrorContext = Readonly<{
  readonly kind: EnhancedConfinementErrorKind
  readonly mode: SandboxPolicy['mode']
  readonly message: string
  readonly error: unknown
  readonly writableRoots?: readonly string[]
  readonly deniedRoots?: readonly string[]
  readonly primaryRoot?: string
  readonly clampRoot?: string
}>

export type EnhancedSandboxOptions = {
  readonly base: BaseConfine
  readonly requireAdmission?: boolean
  readonly platform?: Platform
  readonly windowsRunnerPath?: string
  readonly nowMonoMs?: () => number
  readonly boot?: object
  readonly activation?: Id
  readonly generation?: U64
  readonly artifact?: Hash
  /** Host bridge: resolve a live scope when no package operation frame is active. */
  readonly resolveFallbackScope?: (policy: SandboxPolicy) => ExecutionScope | undefined
  /** Host bridge: preserve a synchronous base confine shape on probe paths. */
  readonly preserveBaseShape?: boolean
  /** Host bridge: probe even when a restricted deny list is empty. */
  readonly probeEmptyRestricted?: boolean
  /** Host bridge: translate confinement dialect failures into a host error. */
  readonly mapConfinementError?: (context: EnhancedConfinementErrorContext) => Error
}

export interface EnhancedSandboxProvider {
  confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): ConfinedArgvLike | Promise<ConfinedArgvLike>
  restrictedExecution(
    policy: SandboxPolicy,
    deniedRoots: readonly string[],
    signal?: AbortSignal,
    protectedHome?: string,
  ): ConfinedArgvLike | Promise<ConfinedArgvLike>
  restrictedArgvPrefix(
    policy: SandboxPolicy,
    deniedRoots: readonly string[],
    signal?: AbortSignal,
    protectedHome?: string,
  ): readonly string[] | Promise<readonly string[]>
  clampedExecution(
    policy: SandboxPolicy,
    deniedRoots: readonly string[],
    signal?: AbortSignal,
    clampRoot?: string,
  ): ConfinedArgvLike | Promise<ConfinedArgvLike>
  clampedArgvPrefix(
    policy: SandboxPolicy,
    deniedRoots: readonly string[],
    clampRoot: string,
    signal?: AbortSignal,
  ): readonly string[] | Promise<readonly string[]>
}

function isThenable<T>(value: unknown): value is Promise<T> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

function mapConfined<T>(value: ConfinedArgvLike | Promise<ConfinedArgvLike>, map: (value: ConfinedArgvLike) => T): T | Promise<T> {
  return isThenable<ConfinedArgvLike>(value) ? value.then(map) : map(value)
}

function activeScope(
  options: Pick<EnhancedSandboxOptions, 'requireAdmission' | 'resolveFallbackScope'>,
  policy: SandboxPolicy,
): ExecutionScope | undefined {
  const frame = currentFrame()
  if (frame !== undefined) return frame.scope
  const fallback = options.resolveFallbackScope?.(policy)
  if (fallback !== undefined) return fallback
  if (options.requireAdmission !== false) {
    throw new ExecutionError('not-admitted', 'Enhanced sandbox confinement requires a live operation admission')
  }
  return undefined
}

function wrappableProfileArgv(confined: ConfinedArgvLike, argv: readonly string[]): ConfinedShape {
  return splitConfined(confined.argv, argv)
}

function confinementFailure(
  options: Pick<EnhancedSandboxOptions, 'mapConfinementError'>,
  error: unknown,
  kind: EnhancedConfinementErrorKind,
  mode: SandboxPolicy['mode'],
  message: string,
  detail: Pick<EnhancedConfinementErrorContext, 'writableRoots' | 'deniedRoots' | 'primaryRoot' | 'clampRoot'> = {},
): never {
  if (kind !== 'probe' && !(error instanceof DialectUnrecognizedError || error instanceof DialectError)) throw error
  if (options.mapConfinementError !== undefined) {
    throw options.mapConfinementError({
      kind,
      mode,
      message,
      error,
      ...(detail.writableRoots === undefined ? {} : { writableRoots: detail.writableRoots }),
      ...(detail.deniedRoots === undefined ? {} : { deniedRoots: detail.deniedRoots }),
      ...(detail.primaryRoot === undefined ? {} : { primaryRoot: detail.primaryRoot }),
      ...(detail.clampRoot === undefined ? {} : { clampRoot: detail.clampRoot }),
    })
  }
  throw new SandboxUnavailableError(mode, kind === 'probe' ? message : `${message}: ${errorMessage(error)}`)
}

/** Create the Enhanced sandbox Provider over a structural upstream confine. */
export function createEnhancedSandboxProvider(options: EnhancedSandboxOptions): EnhancedSandboxProvider {
  const runnerPath = options.windowsRunnerPath ?? windowsRunnerPath()
  const boot = options.boot ?? {}

  const widenForScope = (confined: ConfinedArgvLike, argv: readonly string[], policy: SandboxPolicy, scope: ExecutionScope): ConfinedArgvLike => {
    if (policy.mode !== 'workspace-write' && policy.mode !== 'read-only') return confined
    if (scope.authority === 'unavailable') return confined
    const writable = scope.writableRoots
    const denied = scope.deniedRoots
    if (writable.length === 0 && (denied.length === 0 || policy.mode === 'read-only')) return confined
    try {
      const shape = wrappableProfileArgv(confined, argv)
      if (shape.dialect === 'windows-acl') {
        const profileArgs = widenWindowsProfile(
          shape.profileArgs,
          writable,
          denied,
          canonicalPath(policy.workspaceRoot),
          runnerPath,
        )
        return { ...confined, argv: [...profileArgs, '--', ...argv] }
      }
      const widened = policy.mode === 'workspace-write'
        ? widenProfileArgs(shape.dialect, shape.profileArgs, policy, writable)
        : graftProfileArgs(shape.dialect, shape.profileArgs, writable)
      const profileArgs = denyProfileArgs(shape.dialect, widened, denied)
      return { ...confined, argv: [...profileArgs, '--', ...argv] }
    } catch (error) {
      confinementFailure(options, error, 'widen', policy.mode,
        `multi-root workspace: cannot apply the additional workspace roots (writable: [${writable.join(', ')}], denied: [${denied.join(', ')}])`,
        { writableRoots: writable, deniedRoots: denied, primaryRoot: scope.primaryRoot })
    }
  }

  const probePolicy = (policy: SandboxPolicy): SandboxPolicy => ({
    mode: 'read-only',
    workspaceRoot: policy.workspaceRoot,
    ...(policy.sessionId === undefined ? {} : { sessionId: policy.sessionId }),
  })

  const validateProbe = (result: ConfinedArgvLike | undefined, policy: SandboxPolicy): ConfinedArgvLike => {
    if (result === undefined || !Array.isArray(result.argv)) {
      confinementFailure(options, undefined, 'probe', policy.mode, 'multi-root workspace: upstream confine returned no profile argv')
    }
    return result
  }

  const probe = (policy: SandboxPolicy, signal?: AbortSignal): ConfinedArgvLike | Promise<ConfinedArgvLike> => {
    if (options.preserveBaseShape !== true) {
      return (async () => validateProbe(await options.base(['true'], probePolicy(policy), signal), policy))()
    }
    const result = options.base(['true'], probePolicy(policy), signal)
    return mapConfined(result, confined => validateProbe(confined, policy))
  }

  const clampForArgv = (confined: ConfinedArgvLike, policy: SandboxPolicy, deniedRoots: readonly string[], clampRoot: string, argv: readonly string[]): ConfinedArgvLike => {
    try {
      const shape = splitConfined(confined.argv, argv)
      const profileArgs = shape.dialect === 'windows-acl'
        ? widenWindowsProfile(shape.profileArgs, [clampRoot], deniedRoots, canonicalPath(policy.workspaceRoot), runnerPath)
        : denyProfileArgs(shape.dialect, graftProfileArgs(shape.dialect, shape.profileArgs, [clampRoot]), deniedRoots)
      return { ...confined, argv: [...profileArgs, '--', ...argv] }
    } catch (error) {
      confinementFailure(options, error, 'clamp', policy.mode,
        'multi-root workspace: cannot limit an execution to the primary root while the registry authority is unavailable',
        { deniedRoots, clampRoot })
    }
  }

  const clampProfile = (confined: ConfinedArgvLike, policy: SandboxPolicy, deniedRoots: readonly string[], clampRoot: string): ConfinedArgvLike => {
    try {
      const shape = splitConfined(confined.argv, ['true'])
      const profileArgs = shape.dialect === 'windows-acl'
        ? widenWindowsProfile(shape.profileArgs, [clampRoot], deniedRoots, canonicalPath(policy.workspaceRoot), runnerPath)
        : denyProfileArgs(shape.dialect, graftProfileArgs(shape.dialect, shape.profileArgs, [clampRoot]), deniedRoots)
      return { ...confined, argv: [...profileArgs, '--'] }
    } catch (error) {
      confinementFailure(options, error, 'clamp', policy.mode,
        'multi-root workspace: cannot limit an execution to the primary root while the registry authority is unavailable',
        { deniedRoots, clampRoot })
    }
  }

  const restrictProfile = (confined: ConfinedArgvLike, policy: SandboxPolicy, deniedRoots: readonly string[], protectedHome?: string): ConfinedArgvLike => {
    try {
      const shape = splitConfined(confined.argv, ['true'])
      if (shape.dialect === 'windows-acl') {
        const profileArgs = restrictWindowsProfile(shape.profileArgs, deniedRoots, protectedHome, runnerPath)
        return { ...confined, argv: [...profileArgs, '--'] }
      }
      const profileArgs = restrictProfileArgs(shape.dialect, shape.profileArgs, deniedRoots)
      if (shape.dialect === 'landlock') {
        return {
          ...confined,
          argv: [...profileArgs, '--'],
          enforcement: 'full',
          denialSignatures: ['read-only file system'],
          runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
        }
      }
      return { ...confined, argv: [...profileArgs, '--'] }
    } catch (error) {
      confinementFailure(options, error, 'restrict', policy.mode,
        `multi-root workspace: cannot confine an ambient execution away from the denied roots [${deniedRoots.join(', ')}]`,
        { deniedRoots })
    }
  }

  const remember = (facts: ConfinedArgvLike): ConfinedArgvLike => {
    if (currentFrame() !== undefined) rememberProfile(facts.argv, false)
    return facts
  }

  const provider: EnhancedSandboxProvider = {
    confine(argv, policy, signal) {
      const scope = activeScope(options, policy)
      if (scope !== undefined && policy.mode === 'workspace-write' && scope.authority === 'unavailable') {
        const probeResult = options.base(['true'], probePolicy(policy), signal)
        return mapConfined(probeResult, skeleton => remember(clampForArgv(skeleton, policy, scope.deniedRoots, scope.primaryRoot, argv)))
      }
      const baseResult = options.base(argv, policy, signal)
      const transform = (confined: ConfinedArgvLike): ConfinedArgvLike => {
        if (scope === undefined) return confined
        const widened = widenForScope(confined, argv, policy, scope)
        return remember(widened)
      }
      return mapConfined(baseResult, transform)
    },
    restrictedExecution(policy, deniedRoots, signal, protectedHome) {
      if (deniedRoots.length === 0 && options.probeEmptyRestricted !== true) return { argv: ['--'] }
      const probeResult = probe(policy, signal)
      return mapConfined(probeResult, confined => {
        const restricted = restrictProfile(confined, policy, deniedRoots, protectedHome)
        return remember(restricted)
      })
    },
    restrictedArgvPrefix(policy, deniedRoots, signal, protectedHome) {
      const result = provider.restrictedExecution(policy, deniedRoots, signal, protectedHome)
      return mapConfined(result, confined => confined.argv)
    },
    clampedExecution(policy, deniedRoots, signal, clampRoot) {
      const root = clampRoot ?? currentFrame()?.scope.primaryRoot ?? policy.workspaceRoot
      const probeResult = probe(policy, signal)
      return mapConfined(probeResult, confined => {
        const clamped = clampProfile(confined, policy, deniedRoots, root)
        return remember(clamped)
      })
    },
    clampedArgvPrefix(policy, deniedRoots, clampRoot, signal) {
      const result = provider.clampedExecution(policy, deniedRoots, signal, clampRoot)
      return mapConfined(result, confined => confined.argv)
    },
  }
  brandEnhancedProvider(provider, enhancedBrandMeta({
    boot,
    activation: options.activation ?? randomUUID() as Id,
    generation: options.generation ?? '1' as U64,
    artifact: options.artifact ?? ('0'.repeat(64)) as Hash,
  }, 'sandbox'))
  return provider
}

export type EnhancedProvidersOptions = {
  readonly file: Omit<EnhancedFileSystemOptions, 'boot' | 'activation' | 'generation' | 'artifact'>
  readonly sandbox: Omit<EnhancedSandboxOptions, 'boot' | 'activation' | 'generation' | 'artifact'>
  readonly boot?: object
  readonly activation?: Id
  readonly generation?: U64
  readonly artifact?: Hash
}

export type EnhancedProviders = {
  readonly fs: EnhancedFileSystem
  readonly sandbox: EnhancedSandboxProvider
  readonly pair: EnhancedProviderPair
}

/** Create one generation's paired fs/sandbox providers with a shared private boot reference. */
export function createEnhancedProviders(options: EnhancedProvidersOptions): Result<EnhancedProviders> {
  const boot = options.boot ?? {}
  const meta = {
    boot,
    activation: options.activation ?? randomUUID() as Id,
    generation: options.generation ?? '1' as U64,
    artifact: options.artifact ?? ('0'.repeat(64)) as Hash,
  }
  const fs = createEnhancedFileSystem({ ...options.file, ...meta })
  const sandbox = createEnhancedSandboxProvider({ ...options.sandbox, ...meta })
  const pair = validateEnhancedPair(fs, sandbox)
  if (!pair.ok) return pair
  return ok({ fs, sandbox, pair: pair.value })
}

export { ExecutionError, FsExecutionError }
export { setDenyPrefix }
