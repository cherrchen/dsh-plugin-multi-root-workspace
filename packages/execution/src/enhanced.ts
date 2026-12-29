/**
 * Enhanced dual Provider: multi-root filesystem effects and kernel-dialect
 * profile adaptation. Every public mutation enters one operation frame and
 * shares one frozen scope with the process dialects.
 */

import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { isProxy } from 'node:util/types'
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
  lstatOrNull,
} from './internal/path.ts'
import {
  checkFileDeadline,
  createFileEffectEngine,
  fileBudget,
  validateIntent,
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

function budgetFor(options: EnhancedFileSystemOptions, control?: FileMutationControl): Budget {
  return fileBudget(options.nowMonoMs, control?.budget, control?.signal, control?.timeoutMs)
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

function baseWriteIntentOf(intent: FileIntent | undefined, display: string): FileBaseWriteIntent | undefined {
  validateIntent(intent, display)
  const guard = intent?.guard
  if (guard === undefined || guard.kind === 'unconditional') return undefined
  if (guard.kind === 'createIfAbsent') return { kind: 'createIfAbsent' }
  return { kind: 'replaceIfVersion', version: guard.versionDigest }
}

// structuredClone and object spread omit non-enumerable guards. Copy the
// request's data properties, including nested move conditions and patch rows,
// before queuing. Do not evaluate accessors or flatten inherited conditions.
function snapshotMutation<T>(request: T): Result<T> {
  function copy(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'function') throw new TypeError()
      return value
    }
    if (isProxy(value)) throw new TypeError()
    const array = Array.isArray(value)
    const prototype = Object.getPrototypeOf(value)
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new TypeError()
    const result = array ? [] : {}
    for (const key of Object.getOwnPropertyNames(value)) {
      if (array && key === 'length') continue
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !('value' in descriptor)) throw new TypeError()
      const field = descriptor.value
      const captured = key === 'data' && field instanceof Uint8Array ? Uint8Array.from(field) : copy(field)
      Object.defineProperty(result, key, { value: captured, enumerable: true })
    }
    if (array && (!Array.isArray(result) || result.length !== value.length)) throw new TypeError()
    return result
  }
  try {
    return ok(copy(request) as T)
  } catch {
    return fail('native-contract-unsupported', 'the file mutation arguments could not be captured')
  }
}

// A missing leaf has no stored spelling yet. On macOS a case variant of
// the nearest existing directory can establish volume folding without a
// write. A different directory, symlink or mount is never evidence. This
// additional queue key is not used for path authorization.
async function aliasKey(path: string): Promise<string | undefined> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return undefined
  // Uppercasing after decomposition and lowercasing joins both contextual
  // forms of sigma and other case variants. This is only a scheduling key.
  const folded = '\0alias:' + path.normalize('NFD').toLowerCase().toUpperCase().normalize('NFD')
  const swapCase = (c: string) => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()
  if (process.platform === 'win32') {
    // Windows may select sensitivity per directory. Preserve the conservative
    // missing-name key and use the actual stored spelling for existing names.
    if (!await lstatOrNull(path)) return folded
    const other = join(dirname(path), basename(path).replace(/[\p{Lu}\p{Ll}]/u, swapCase))
    return other !== path && canonicalPath(other) === path ? folded : undefined
  }
  // Keep the same additional key across a missing -> present transition,
  // including waiters that resolved a different spelling before publication.
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    const entry = await lstatOrNull(parent)
    if (!entry) continue
    if (!entry.isDirectory()) return undefined
    if ((await lstatOrNull(dirname(parent)))?.dev !== entry.dev) return folded
    const name = basename(parent)
    // A Unicode case mapping need not be a filesystem alias. Only probe a
    // simple ASCII pair, walking up on this device if the name has none.
    const alternate = name.replace(/[A-Za-z]/u, swapCase)
    if (alternate === name) continue
    const other = await lstatOrNull(join(dirname(parent), alternate)).catch(() => undefined)
    // If the lookup is inconclusive, keep the conservative scheduling key.
    if (other === undefined) return folded
    return other?.isDirectory() && other.dev === entry.dev && other.ino === entry.ino ? folded : undefined
  }
  return folded
}

// Reserve every key synchronously, but chain it only to its own predecessor.
// An abandoned move then releases the free endpoint immediately while the
// busy endpoint stays queued behind the earlier operation.
function createMutationLocks() {
  const tails = new Map<string, Promise<void>>()
  return async function run<T>(
    keys: readonly string[],
    budget: Budget,
    now: () => number,
    body: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const order = [...new Set(keys)].sort()
    const pending: Promise<void>[] = []
    const held = Promise.withResolvers<void>()
    for (const key of order) {
      const previous = tails.get(key)
      if (previous) pending.push(previous)
      const tail = previous ? previous.then(() => held.promise) : held.promise
      tails.set(key, tail)
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key)
      })
    }
    try {
      if (pending.length > 0) await waitForLocks(Promise.all(pending), budget, now)
      return await body()
    } finally {
      held.resolve()
    }
  }
}

async function waitForLocks(previous: Promise<unknown>, budget: Budget, now: () => number): Promise<void> {
  const waiting = Promise.withResolvers<void>()
  const cancel = () => waiting.reject(new FsExecutionError('cancelled', 'file mutation cancelled while queued'))
  let timer: ReturnType<typeof setTimeout> | undefined
  const check = () => {
    const left = budget.deadlineMonoMs - now()
    if (!(left > 0)) waiting.reject(new FsExecutionError('timeout', 'file mutation expired while queued'))
    else if (Number.isFinite(left)) timer = setTimeout(check, Math.min(Math.ceil(left), 2_147_483_647))
  }
  budget.signal.addEventListener('abort', cancel, { once: true })
  try {
    if (budget.signal.aborted) cancel()
    else check()
    await Promise.race([previous, waiting.promise])
  } finally {
    clearTimeout(timer)
    budget.signal.removeEventListener('abort', cancel)
  }
}

async function runMutation<T>(
  options: EnhancedFileSystemOptions,
  request: FileMutationRequest,
  control: FileMutationControl | undefined,
  locks: ReturnType<typeof createMutationLocks>,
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
  const budget = budgetFor(options, control)
  if (budget.signal.aborted) return fail('cancelled', 'the file mutation was cancelled')
  const prepared = options.resolveInvocation(request)
  if (!prepared.ok) return prepared
  const invocation = prepared.value
  const platform = platformOf(options)
  const resolveCanonical = options.resolveCanonical ?? freshTargetPath
  // Resolution here only identifies the queue. Authorize again inside the
  // operation, including both endpoints after waiting for an earlier writer.
  const locked = new Map<string, { canonical: string; alias: string | undefined }>()
  const perform = async () => {
    if (budget.signal.aborted) return fail<T>('cancelled', 'the file mutation was cancelled')
    checkFileDeadline(options.nowMonoMs, budget)
    return await execute()
  }
  const execute = async () => await options.enforcement.withOperation(invocation, budget, async handle => {
    const view = options.enforcement.assertActive(handle)
    verifyRoots(view.scope, platform)
    const authorize = targetGuard(view.scope, view.admission, platform, resolveCanonical)
    const guard: typeof authorize = async (displayPath, action) => {
      const result = await authorize(displayPath, action)
      const key = locked.get(displayPath)
      if (key && key.canonical !== result.canonical) {
        // A missing name may now have a stored spelling. Require the backend
        // to confirm that spelling independently of the queue's case folding.
        if (!key.alias || await aliasKey(result.canonical) !== key.alias ||
          !(await lstatOrNull(key.canonical))?.isFile() ||
          await freshTargetPath(key.canonical) !== result.canonical) {
          throw new FsExecutionError('FS_STALE_VERSION', 'the queued file target changed')
        }
      }
      return result
    }
    const engine = createFileEffectEngine({
      guard,
      signal: budget.signal,
      checkDeadline: () => checkFileDeadline(options.nowMonoMs, budget),
      ...(options.applyHunks === undefined ? {} : { applyHunks: options.applyHunks }),
      ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
      platform,
      ...(options.maxBasisBytes === undefined ? {} : { maxBasisBytes: options.maxBasisBytes }),
    })
    const baseGuard: typeof guard = async (path, action) => {
      const target = await guard(path, action)
      if (budget.signal.aborted) throw new FsExecutionError('FS_ABORTED', 'file mutation aborted')
      checkFileDeadline(options.nowMonoMs, budget)
      return target
    }
    try {
      const value = await body({ scope: view.scope, admission: view.admission, invocation, engine, guard: baseGuard, signal: budget.signal, handle, platform })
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
  try {
    checkFileDeadline(options.nowMonoMs, budget)
    if (options.lockMutations === false) return await perform()
    const keys = await Promise.all(request.paths.map(async ({ displayPath }) => {
      const canonical = await resolveCanonical(displayPath)
      const alias = options.resolveCanonical ? undefined : await aliasKey(canonical)
      locked.set(displayPath, { canonical, alias })
      return alias === undefined ? [canonical] : [canonical, alias]
    }))
    return await locks(keys.flat(), budget, options.nowMonoMs ?? (() => performance.now()), perform)
  } catch (error) {
    if (error instanceof ExecutionError) return fail(error.code, error.message)
    return fail('FS_IO_ERROR', errorMessage(error))
  }
}

/** Create the Enhanced filesystem provider. */
export function createEnhancedFileSystem(options: EnhancedFileSystemOptions): EnhancedFileSystem {
  const platform = platformOf(options)
  const boot = options.boot ?? {}
  const locks = createMutationLocks()
  // Take the mutation arguments before resolving the invocation or waiting on
  // either target key. The caller may retain the original object while queued.
  const fs: EnhancedFileSystem = {
    platform,
    async writeText(request, control) {
      const captured = snapshotMutation(request)
      if (!captured.ok) return captured
      const input = captured.value
      return await runMutation(options, {
        operation: 'writeText',
        tool: input.tool ?? 'write',
        paths: [{ displayPath: input.displayPath, action: 'write' }],
      }, control, locks, async ({ engine, guard, signal }) => {
        if (options.base?.writeText !== undefined) {
          const checked = await guard(input.displayPath, 'write')
          const expected = baseWriteIntentOf(input.intent, input.displayPath)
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
    async writeBytes(request, control) {
      const captured = snapshotMutation(request)
      if (!captured.ok) return captured
      const input = captured.value
      return await runMutation(options, {
        operation: 'writeBytes',
        tool: input.tool ?? 'write',
        paths: [{ displayPath: input.displayPath, action: 'write' }],
      }, control, locks, async ({ engine, guard, signal }) => {
        if (options.base?.writeBytes !== undefined) {
          const checked = await guard(input.displayPath, 'write')
          const expected = baseWriteIntentOf(input.intent, input.displayPath)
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
    async editText(request, control) {
      const captured = snapshotMutation(request)
      if (!captured.ok) return captured
      const input = captured.value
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
    async patchText(request, control) {
      const captured = snapshotMutation(request)
      if (!captured.ok) return captured
      const input = captured.value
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
    async deleteFile(request, control) {
      const captured = snapshotMutation(request)
      if (!captured.ok) return captured
      const input = captured.value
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
    async moveFile(request, control) {
      const captured = snapshotMutation(request)
      if (!captured.ok) return captured
      const input = captured.value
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
          const expectedDestination = baseWriteIntentOf(moveOptions?.expectedDestination, input.destination)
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
            status: outcome.sourceDeleted ? 'complete'
              : !outcome.sourceFailure || ['outcome-unknown', 'FS_NOT_FOUND'].includes(outcome.sourceFailure.code) ? 'unknown' : 'source-kept',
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
      const batch = { budget: budgetFor(options, control) }
      const results: PatchActionOutcome[] = []
      let failed = false
      const captured = snapshotMutation(actions)
      if (!captured.ok) return captured
      for (const action of captured.value) {
        if (failed) {
          results.push({ action, status: 'skipped', code: 'not-attempted', message: 'earlier patch action did not complete' })
          continue
        }
        let result: Result<unknown>
        if (action.kind === 'add') {
          result = await this.writeText({ displayPath: action.path, content: action.content, tool: 'apply_patch' }, batch)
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
            }, batch)
          } else {
            result = await this.patchText({
              displayPath: action.path,
              tool: 'apply_patch',
              ...(action.hunks === undefined ? {} : { hunks: action.hunks }),
              ...(action.expectedVersion === undefined ? {} : { expectedVersion: action.expectedVersion }),
            }, batch)
          }
        } else {
          result = await this.deleteFile({
            displayPath: action.path,
            tool: 'apply_patch',
            ...(action.expectedVersion === undefined ? {} : { expectedVersion: action.expectedVersion }),
          }, batch)
        }
        if (result.ok) {
          const outcome = result.value as Partial<MoveOutcome> | undefined
          if (outcome?.status === 'unknown' || outcome?.status === 'source-kept') {
            // Count the published destination. The nested outcome and error
            // distinguish a retained source from a fully completed move.
            results.push({ action, status: outcome.status === 'unknown' ? 'unknown' : 'completed',
              ...outcome.sourceFailure, outcome })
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
