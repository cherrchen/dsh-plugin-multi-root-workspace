/**
 * Enhanced file effects (X03–X08).
 *
 * One public mutation owns one operation frame. Inside it, parent creation,
 * private staging, exclusive publication, version-checked overwrite, edits,
 * deletes, moves and owned cleanup share the single admitted scope and never
 * request a second authority decision. At every real path action the caller's
 * guard re-resolves and re-checks the fresh canonical target (see E-04).
 */

import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  type BigIntStats,
} from 'node:fs'
import { chmod, link, mkdir, open, readdir, readFile, realpath, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Budget } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Hash, Platform } from '@dsh-plugin-multi-root-workspace/domain'
import { classifyFsError, errorMessage, ExecutionError, FsExecutionError } from './errors.ts'
import { assertTrustedParentChain, describeLstat, freshTargetPath, lstatOrNull, statOrNull, stagingName, tempFileName, versionOf } from './path.ts'

export type FileBinding = Readonly<{
  unit: 'absent' | 'path' | 'object'
  anchor: Hash
}>

export type FileIntentGuard =
  | Readonly<{ kind: 'createIfAbsent' }>
  | Readonly<{ kind: 'replaceIfVersion' | 'expectedVersion'; versionDigest: Hash }>
  | Readonly<{ kind: 'unconditional' }>

export type FileIntent = FileBinding & Readonly<{ guard: FileIntentGuard }>

export type FsEditRequest = Readonly<{
  oldString: string
  newString: string
  replaceAll?: boolean
}>

export interface PatchHunk {
  lineNumber: number
  context?: string
  oldLines: string[]
  newLines: string[]
  isEndOfFile: boolean
}

export type PatchHunkLike = PatchHunk

export interface FileEffectHooks {
  readonly signal?: AbortSignal
  readonly inspectBeforeMutation?: (path: string) => void | Promise<void>
  readonly inspectTemp?: (paths: { stagingDir: string; tempPath: string }) => void | Promise<void>
  readonly beforePublish?: (path: string, kind: 'write' | 'move') => void | Promise<void>
  readonly linkFile?: (existingPath: string, newPath: string) => Promise<void>
  readonly removeFile?: (path: string) => Promise<void>
  readonly removeStagingDir?: (stagingDir: string) => Promise<void>
  readonly inspectPublicationTarget?: (path: string) => Promise<BigIntStats | undefined>
  readonly platform?: Platform
}

/** Resolves and authorizes one fresh canonical target; throws on denial. */
export type TargetGuard = (displayPath: string, action: 'write' | 'source' | 'destination' | 'parent') => Promise<{
  readonly canonical: string
  readonly root?: string
}>

export type ApplyHunks = (content: string, hunks: readonly PatchHunkLike[]) =>
  | { ok: true; after: string }
  | { ok: false; failure: { hunkLineNumber: number; stage: 'context' | 'oldLines' } }

export type FileEffectContext = Readonly<{
  readonly applyHunks?: ApplyHunks
  readonly signal?: AbortSignal
  readonly checkDeadline?: () => void
  readonly guard: TargetGuard
  readonly hooks?: FileEffectHooks
  readonly platform?: Platform
  readonly maxBasisBytes?: number
}>

export type WriteOutcome = {
  readonly operation: 'create' | 'update'
  readonly version: string
  readonly path: string
  readonly before: string | null
  readonly residue: readonly string[]
}

export type EditOutcome = {
  readonly version: string
  readonly before: string
  readonly after: string
  readonly path: string
  readonly residue: readonly string[]
}

export type DeleteOutcome = {
  readonly before: string | null
  readonly path: string
  readonly residue: readonly string[]
}

export type MoveStatus = 'complete' | 'source-kept' | 'unknown'

export type MoveOutcome = {
  readonly operation: 'create' | 'update'
  readonly version: string
  readonly before: string | null
  readonly path: string
  readonly sourceBefore: string | null
  readonly sourceDeleted: boolean
  readonly status: MoveStatus
  readonly sourceFailure?: Readonly<{ code: string; message: string }>
  readonly residue: readonly string[]
}

export type ObservedVersion = Readonly<{
  version: string
  type: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  mode: number
}>

export type MoveOptions = Readonly<{
  expectedSourceVersion?: string
  expectedDestination?: FileIntent
  hunks?: readonly PatchHunkLike[]
}>

type Staging = {
  readonly parent: BigIntStats
  created?: boolean
  directory?: BigIntStats
  file?: BigIntStats
}

// Both providers and every action in a patch share the runtime's monotonic
// time base. Preserve the installed signal identity when there is only one.
export function fileBudget(
  nowMonoMs: (() => number) | undefined,
  budget: Budget | undefined,
  caller: AbortSignal | undefined,
  timeoutMs: number | undefined,
): Budget {
  const signal = caller && budget && caller !== budget.signal
    ? AbortSignal.any([caller, budget.signal]) : caller ?? budget?.signal ?? new AbortController().signal
  const deadline = budget?.deadlineMonoMs ?? Infinity
  const local = timeoutMs === undefined && budget ? Infinity : (nowMonoMs?.() ?? performance.now()) + (timeoutMs ?? 300_000)
  return Object.freeze({ signal, deadlineMonoMs: Math.min(deadline, local) })
}

export function checkFileDeadline(nowMonoMs: (() => number) | undefined, budget: Budget): void {
  if (!((nowMonoMs?.() ?? performance.now()) < budget.deadlineMonoMs)) {
    throw new FsExecutionError('timeout', 'file operation deadline elapsed')
  }
}

function abortIfNeeded(signal: AbortSignal | undefined, verb: string): void {
  if (signal?.aborted === true) throw new FsExecutionError('FS_ABORTED', `${verb} aborted`)
}

function platformOf(hooks: FileEffectHooks | undefined): Platform {
  if (hooks?.platform === 'win32' || hooks?.platform === 'darwin' || hooks?.platform === 'linux') return hooks.platform
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

export function validateIntent(intent: FileIntent | undefined, displayPath: string): void {
  if (intent === undefined) return
  if (intent.unit !== 'absent' && intent.unit !== 'path' && intent.unit !== 'object') {
    throw new FsExecutionError('FS_IO_ERROR', `cannot write "${displayPath}": invalid file binding unit`)
  }
  if (typeof intent.anchor !== 'string' || intent.anchor.length === 0) {
    throw new FsExecutionError('FS_IO_ERROR', `cannot write "${displayPath}": file binding requires an anchor`)
  }
  const guard = intent.guard
  if (intent.unit === 'object') {
    throw new FsExecutionError('native-contract-unsupported', 'object-bound writes require a verified object condition')
  }
  if (!guard || !['createIfAbsent', 'replaceIfVersion', 'expectedVersion', 'unconditional'].includes(guard.kind)
    || (guard.kind === 'createIfAbsent') !== (intent.unit === 'absent')) {
    throw new FsExecutionError('FS_IO_ERROR', `cannot write "${displayPath}": invalid file intent`)
  }
  if ((guard.kind === 'replaceIfVersion' || guard.kind === 'expectedVersion')
    && (typeof guard.versionDigest !== 'string' || guard.versionDigest.length === 0)) {
    throw new FsExecutionError('FS_IO_ERROR', `cannot write "${displayPath}": version guard requires versionDigest`)
  }
}

function writeFailure(displayPath: string, error: unknown): unknown {
  if (error instanceof ExecutionError) return error
  return classifyFsError('write', displayPath, error)
}

function normalizeText(text: string): string {
  return text.replaceAll('\r\n', '\n')
}

function detectCrlf(text: string): boolean {
  let crlf = 0
  let lf = 0
  for (let index = 0; index < Math.min(text.length, 4096); index += 1) {
    if (text[index] !== '\n') continue
    if (index > 0 && text[index - 1] === '\r') crlf += 1
    else lf += 1
  }
  return crlf > lf
}

function decodeText(bytes: Buffer, verb: string, path: string): string {
  if (bytes.includes(0)) {
    throw new FsExecutionError('FS_NOT_TEXT', `cannot ${verb} "${path}": binary content`)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new FsExecutionError('FS_NOT_TEXT', `cannot ${verb} "${path}": invalid UTF-8 text`)
  }
}

function restoreCrlf(text: string, crlf: boolean): string {
  return crlf ? normalizeText(text).replaceAll('\n', '\r\n') : text
}

function literalEdit(content: string, edit: FsEditRequest, displayPath: string): string {
  const oldString = normalizeText(edit.oldString)
  if (oldString.length === 0) throw new FsExecutionError('FS_EDIT_NOT_FOUND', 'old_string must be a non-empty string')
  let matches = 0
  for (let index = content.indexOf(oldString); index !== -1; index = content.indexOf(oldString, index + oldString.length)) matches += 1
  if (matches === 0) throw new FsExecutionError('FS_EDIT_NOT_FOUND', `old_string was not found in "${displayPath}"`)
  if (!edit.replaceAll && matches > 1) {
    throw new FsExecutionError('FS_AMBIGUOUS_EDIT', `old_string matched ${matches} times in "${displayPath}"; provide a more specific old_string or set replace_all to true`)
  }
  return content.split(oldString).join(normalizeText(edit.newString))
}

function patchedText(apply: ApplyHunks | undefined, content: string, hunks: readonly PatchHunkLike[], displayPath: string): string {
  if (apply === undefined) throw new FsExecutionError('native-contract-unsupported', 'the public DSH patch algorithm is unavailable')
  const result = apply(content, hunks)
  if (result.ok) return result.after
  const { hunkLineNumber, stage } = result.failure
  throw new FsExecutionError('FS_PATCH_MISMATCH', `cannot patch "${displayPath}": hunk at patch line ${hunkLineNumber} (${stage}) does not match`, { hunkLineNumber, stage })
}

async function syncDirectory(path: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Directory fsync is unsupported on some platforms/filesystems; the file
    // itself was already synced before publication.
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function sameEntry(record: BigIntStats | undefined, entry: BigIntStats | null): entry is BigIntStats {
  return !!record && !!entry && record.dev === entry.dev && record.ino === entry.ino
}

async function ownsDirectory(stagingDir: string, stage: Staging): Promise<boolean> {
  const parent = dirname(stagingDir)
  if (await realpath(parent) !== parent || !sameEntry(stage.parent, await lstatOrNull(parent))) return false
  const entry = await lstatOrNull(stagingDir)
  return sameEntry(stage.directory, entry) && entry.isDirectory() && entry.mode === stage.directory?.mode
}

// A restrictive umask can remove even owner search/write permission. Only a
// successful mkdir may enter this path. Never chmod a pre-existing directory.
async function createPrivateDirectory(path: string, stage: Staging): Promise<void> {
  await mkdir(path, { mode: 0o700 })
  stage.created = true
  const info = await lstatOrNull(path)
  if (!info?.isDirectory() || info.dev !== stage.parent.dev) {
    throw new FsExecutionError('FS_STALE_VERSION', 'private directory changed')
  }
  stage.directory = info
  if (process.platform === 'win32' || (info.mode & 0o777n) === 0o700n) return
  const uid = process.geteuid?.()
  if (uid === undefined || info.uid !== BigInt(uid) || !await ownsDirectory(path, stage)) {
    throw new FsExecutionError('FS_STALE_VERSION', 'private directory changed before chmod')
  }
  if (info.mode & 0o400n) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
    try {
      if (!sameEntry(info, await handle.stat({ bigint: true }))) {
        throw new FsExecutionError('FS_STALE_VERSION', 'private directory changed while opening')
      }
      await handle.chmod(0o700)
    } finally {
      await handle.close()
    }
  } else {
    // No readable handle is available when the mask also removed owner read.
    await chmod(path, 0o700)
  }
  const restored = await lstatOrNull(path)
  if (!sameEntry(info, restored) || (restored.mode & 0o777n) !== 0o700n) {
    throw new FsExecutionError('FS_STALE_VERSION', 'private directory mode could not be restored')
  }
  stage.directory = restored
  if (!await ownsDirectory(path, stage)) {
    throw new FsExecutionError('FS_STALE_VERSION', 'private directory could not be verified')
  }
}

async function writeStagedFile(
  stagingDir: string,
  tempPath: string,
  content: string | Uint8Array,
  mode: number,
  stage: Staging,
  beforePublish: (handle: FileHandle) => Promise<void>,
): Promise<void> {
  await createPrivateDirectory(stagingDir, stage)
  const handle = await open(tempPath, 'wx+', 0o600)
  try {
    stage.file = await handle.stat({ bigint: true })
    await handle.chmod(0o600)
    await handle.writeFile(content)
    await handle.chmod(mode)
    await handle.sync()
    stage.file = await handle.stat({ bigint: true })
    await beforePublish(handle)
  } finally {
    await handle.close()
  }
}

// A name can still refer to the same inode after an in-place write. Compare
// the staged bytes against this call's payload, independently of timestamps.
async function verifyStaging(handle: FileHandle, stage: Staging, content: string | Uint8Array): Promise<void> {
  const changed = () => new FsExecutionError('FS_STALE_VERSION', 'staging source changed before publication')
  const expected = typeof content === 'string' ? Buffer.from(content) : content
  const chunk = Buffer.alloc(Math.min(65536, expected.length))
  for (let offset = 0; offset < expected.length;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) throw changed()
    offset += bytesRead
  }
  const file = await handle.stat({ bigint: true })
  if (file.size !== BigInt(expected.length) || file.mode !== stage.file?.mode || file.nlink !== 1n) throw changed()
}

async function removeOwnedStagingDir(
  stagingDir: string,
  tempPath: string,
  stage: Staging,
  hooks: FileEffectHooks | undefined,
): Promise<boolean> {
  try {
    if (!await ownsDirectory(stagingDir, stage)) return false
    const names = await readdir(stagingDir)
    if (names.some(name => name !== basename(tempPath))) return false
    const tempInfo = await lstatOrNull(tempPath)
    if (tempInfo !== null && (!sameEntry(stage.file, tempInfo) || !tempInfo.isFile())) return false
    if (hooks?.removeStagingDir !== undefined) await hooks.removeStagingDir(stagingDir)
    else {
      if (tempInfo !== null) await unlink(tempPath)
      await rmdir(stagingDir)
    }
    return true
  } catch {
    return false
  }
}

export class FileEffectEngine {
  private readonly context: FileEffectContext
  private readonly residues: string[] = []

  constructor(context: FileEffectContext) {
    this.context = context
  }

  get residue(): readonly string[] {
    return [...this.residues]
  }

  private hooks(): FileEffectHooks | undefined {
    return this.context.hooks
  }

  private abort(verb: string): void {
    abortIfNeeded(this.context.signal, verb)
    abortIfNeeded(this.hooks()?.signal, verb)
    this.context.checkDeadline?.()
  }

  private async ensureParents(targetPath: string): Promise<void> {
    const platform = this.context.platform ?? platformOf(this.hooks())
    const root = await this.context.guard(targetPath, 'write')
    if (root.canonical !== targetPath) throw new FsExecutionError('FS_STALE_VERSION', 'target changed before parent creation')
    assertTrustedParentChain(root.root ?? dirname(targetPath), root.canonical, platform)
    const missing: string[] = []
    let cursor = dirname(root.canonical)
    while (true) {
      const info = await lstatOrNull(cursor)
      if (info !== null) {
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new FsExecutionError('FS_NOT_FOUND', `cannot write "${targetPath}": a parent path segment is not a directory`)
        }
        break
      }
      missing.unshift(cursor)
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
    for (const directory of missing) {
      const checked = await this.context.guard(directory, 'parent')
      if (checked.canonical !== directory) throw new FsExecutionError('FS_STALE_VERSION', 'parent changed before creation')
      const parent = await lstatOrNull(dirname(directory))
      if (!parent?.isDirectory()) throw new FsExecutionError('FS_STALE_VERSION', 'parent changed before creation')
      this.abort('write')
      try {
        await createPrivateDirectory(directory, { parent })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw writeFailure(targetPath, error)
        const info = await lstatOrNull(checked.canonical)
        if (info === null || !info.isDirectory() || info.isSymbolicLink()) {
          throw new FsExecutionError('FS_IO_ERROR', `cannot write "${targetPath}": parent conflict at ${checked.canonical}`)
        }
      }
    }
  }

  private async publish(
    path: string,
    displayPath: string,
    content: string | Uint8Array,
    mode: number | undefined,
    options: { createIfAbsent?: boolean; kind?: 'write' | 'move' } = {},
  ): Promise<void> {
    const check = (): void => this.abort(options.kind ?? 'write')
    check()
    await this.ensureParents(path)
    const checked = await this.context.guard(displayPath, 'write')
    const canonical = checked.canonical
    const directory = dirname(canonical)
    const stagingDir = join(directory, stagingName(basename(canonical)))
    const tempPath = join(stagingDir, tempFileName(basename(canonical)))
    const parent = await lstatOrNull(directory)
    if (canonical !== path || !parent?.isDirectory()) throw new FsExecutionError('FS_STALE_VERSION', 'target changed before staging')
    const stage: Staging = { parent }
    let unverified = false
    check()
    try {
      await writeStagedFile(stagingDir, tempPath, content, mode ?? 0o600, stage, async handle => {
        await this.hooks()?.inspectTemp?.({ stagingDir, tempPath })
        check()
        await this.hooks()?.beforePublish?.(canonical, options.kind ?? 'write')
        check()
        const finalTarget = await this.context.guard(displayPath, 'write')
        if (finalTarget.canonical !== canonical) {
          throw new FsExecutionError('FS_STALE_VERSION', 'publication target changed during staging')
        }
        unverified = true
        await verifyStaging(handle, stage, content)
        if (!await ownsDirectory(stagingDir, stage)) throw new FsExecutionError('FS_STALE_VERSION', 'staging parent changed')
        const file = await lstatOrNull(tempPath)
        if (!sameEntry(stage.file, file) || !file.isFile() || file.nlink !== 1n ||
          file.size !== stage.file?.size || file.mode !== stage.file.mode || file.mtimeNs !== stage.file.mtimeNs) {
          throw new FsExecutionError('FS_STALE_VERSION', 'staging file changed before publication')
        }
        unverified = false
      })
      // Last cancellable checkpoint before publication.
      check()
      if (options.createIfAbsent === true) {
        try {
          const linkImpl = this.hooks()?.linkFile ?? link
          await linkImpl(tempPath, canonical)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code
          const inspect = this.hooks()?.inspectPublicationTarget ?? lstatOrNull
          const existing = await inspect(canonical).catch(() => undefined)
          if (sameEntry(stage.file, existing ?? null) || code === 'EIO' ||
            code === 'EUNKNOWN' || code === 'UNKNOWN' || code === 'outcome-unknown') {
            throw new FsExecutionError('outcome-unknown', 'exclusive publication could not be confirmed', { cause: error })
          }
          if (existing) {
            if (!existing.isFile()) throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot write "${displayPath}": not a regular file`, { cause: error })
            throw new FsExecutionError('FS_NOT_OBSERVED', `cannot overwrite existing "${displayPath}" without reading it first`, { cause: error })
          }
          if (code === 'EEXIST') {
            throw new FsExecutionError('FS_NOT_OBSERVED', `cannot overwrite existing "${displayPath}" without reading it first`, { cause: error })
          }
          throw writeFailure(displayPath, error)
        }
      } else {
        await rename(tempPath, canonical)
      }
      await syncDirectory(directory)
    } catch (error) {
      const failure = writeFailure(displayPath, error)
      if (!stage.created) throw failure
      if (unverified || !await removeOwnedStagingDir(stagingDir, tempPath, stage, this.hooks())) {
        this.residues.push(stagingDir)
        throw new FsExecutionError(failure instanceof ExecutionError ? failure.code : 'FS_IO_ERROR',
          `${errorMessage(failure)} (staging residue: ${basename(stagingDir)})`)
      }
      throw failure
    }
    if (!await removeOwnedStagingDir(stagingDir, tempPath, stage, this.hooks())) this.residues.push(stagingDir)
  }

  private async observedFile(displayPath: string, verb: string): Promise<{ path: string; info: BigIntStats }> {
    const checked = await this.context.guard(displayPath, 'write')
    const info = await lstatOrNull(checked.canonical)
    if (info === null) throw new FsExecutionError('FS_STALE_VERSION', `cannot ${verb} "${displayPath}": file changed since it was read`)
    if (!info.isFile()) throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot ${verb} "${displayPath}": not a regular file`)
    return { path: checked.canonical, info }
  }

  // Native patch and move have separate load and store steps. Match the
  // loaded version at store entry, not again at the final rename.
  private async checkLoadedFile(display: string, path: string, loaded: BigIntStats, verb: 'patch' | 'move'): Promise<void> {
    const checked = await this.context.guard(display, verb === 'move' ? 'source' : 'write')
    const current = checked.canonical === path ? await lstatOrNull(path) : null
    if (!current?.isFile() || versionOf(current) !== versionOf(loaded)) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot ${verb} "${display}": file changed since it was read`)
    }
  }

  private async writeTarget(path: string, display: string, expected: FileIntent | undefined, verb: 'write' | 'move'): Promise<BigIntStats | null> {
    validateIntent(expected, display)
    const existing = await lstatOrNull(path)
    if (existing !== null && !existing.isFile()) {
      throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot ${verb} "${display}": not a regular file`)
    }
    const guard = expected?.guard
    if (guard?.kind === 'createIfAbsent' && existing !== null) {
      throw new FsExecutionError('FS_NOT_OBSERVED', `cannot write "${display}": target already exists`, { reason: 'exists' })
    }
    if ((guard?.kind === 'replaceIfVersion' || guard?.kind === 'expectedVersion') &&
      (existing === null || versionOf(existing) !== guard.versionDigest)) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot ${verb} "${display}": file changed since it was read`)
    }
    return existing
  }

  // Diff presentation is optional. Bound the read on the opened file, even
  // when the path has changed since the original observation.
  private async diffBasis(path: string): Promise<string | null> {
    const limit = this.context.maxBasisBytes ?? 10 * 1024 * 1024
    this.abort('read')
    try {
      const handle = await open(path, 'r')
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size >= limit) return null
        const bytes = Buffer.alloc(info.size + 1)
        let offset = 0
        while (offset < bytes.length) {
          this.abort('read')
          const count = Math.min(65536, bytes.length - offset)
          const result = await handle.read(bytes, offset, count, offset)
          if (result.bytesRead === 0) break
          offset += result.bytesRead
        }
        if (offset !== info.size) return null
        return normalizeText(decodeText(bytes.subarray(0, offset), 'read', path))
      } finally {
        await handle.close()
      }
    } catch {
      this.abort('read')
      return null
    }
  }

  private async readForEdit(path: string, displayPath: string, verb: string): Promise<{ content: string; crlf: boolean }> {
    let bytes: Buffer
    try {
      bytes = await readFile(path)
    } catch (error) {
      throw classifyFsError(verb, displayPath, error)
    }
    this.abort(verb)
    const text = decodeText(bytes, verb, displayPath)
    const crlf = detectCrlf(text)
    return { content: normalizeText(text), crlf }
  }

  async observeVersion(displayPath: string): Promise<ObservedVersion | null> {
    const canonical = await freshTargetPath(displayPath)
    const info = await lstatOrNull(canonical)
    if (info === null) return null
    const stat = info.isSymbolicLink() ? await statOrNull(canonical) : info
    if (stat === null) return null
    return describeLstat(stat)
  }

  async writeText(displayPath: string, content: string, expected?: FileIntent): Promise<WriteOutcome> {
    return await this.write(displayPath, content, expected)
  }

  async writeBytes(displayPath: string, data: Uint8Array, expected?: FileIntent): Promise<WriteOutcome> {
    return await this.write(displayPath, data, expected)
  }

  private async write(displayPath: string, content: string | Uint8Array, expected?: FileIntent): Promise<WriteOutcome> {
    validateIntent(expected, displayPath)
    this.abort('write')
    const checked = await this.context.guard(displayPath, 'write')
    const existing = await this.writeTarget(checked.canonical, displayPath, expected, 'write')
    const before = existing !== null && typeof content === 'string' && Buffer.byteLength(content, 'utf8') < (this.context.maxBasisBytes ?? 10 * 1024 * 1024)
      ? await this.diffBasis(checked.canonical)
      : null
    await this.publish(checked.canonical, displayPath, content, existing === null ? undefined : Number(existing.mode & 0o777n), {
      createIfAbsent: expected?.guard.kind === 'createIfAbsent',
    })
    const after = await lstatOrNull(checked.canonical)
    if (after === null) throw new FsExecutionError('FS_IO_ERROR', `cannot write "${displayPath}": published file disappeared`)
    return {
      operation: existing === null ? 'create' : 'update',
      version: versionOf(after),
      path: checked.canonical,
      before,
      residue: this.residue,
    }
  }

  async editText(displayPath: string, edit: FsEditRequest, expectedVersion?: string): Promise<EditOutcome> {
    this.abort('edit')
    const { path, info } = await this.observedFile(displayPath, 'edit')
    if (expectedVersion !== undefined && versionOf(info) !== expectedVersion) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot edit "${displayPath}": file changed since it was read`)
    }
    const { content, crlf } = await this.readForEdit(path, displayPath, 'edit')
    const after = literalEdit(content, edit, displayPath)
    const stored = restoreCrlf(after, crlf)
    await this.publish(path, displayPath, stored, Number(info.mode & 0o777n))
    const written = await lstatOrNull(path)
    if (written === null) throw new FsExecutionError('FS_IO_ERROR', `cannot edit "${displayPath}": published file disappeared`)
    return { version: versionOf(written), before: content, after, path, residue: this.residue }
  }

  async patchText(displayPath: string, hunks?: readonly PatchHunkLike[], expectedVersion?: string): Promise<EditOutcome> {
    this.abort('patch')
    const { path, info } = await this.observedFile(displayPath, 'patch')
    if (expectedVersion !== undefined && versionOf(info) !== expectedVersion) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot patch "${displayPath}": file changed since it was read`)
    }
    const { content, crlf } = await this.readForEdit(path, displayPath, 'patch')
    const after = hunks === undefined ? content : patchedText(this.context.applyHunks, content, hunks, displayPath)
    await this.checkLoadedFile(displayPath, path, info, 'patch')
    const stored = restoreCrlf(after, crlf)
    await this.publish(path, displayPath, stored, Number(info.mode & 0o777n))
    const written = await lstatOrNull(path)
    if (written === null) throw new FsExecutionError('FS_IO_ERROR', `cannot patch "${displayPath}": published file disappeared`)
    return { version: versionOf(written), before: content, after, path, residue: this.residue }
  }

  private async removeSource(path: string, display: string, observed: BigIntStats): Promise<void> {
    const remove = this.hooks()?.removeFile ?? unlink
    try {
      await remove(path)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      const remaining = await lstatOrNull(path).catch(() => null)
      if (code === 'UNKNOWN' || code === 'EUNKNOWN' || remaining === null || versionOf(remaining) !== versionOf(observed)) {
        throw new FsExecutionError('outcome-unknown', 'source deletion could not be confirmed')
      }
      throw classifyFsError('delete', display, error)
    }
    const remaining = await lstatOrNull(path).catch(() => undefined)
    if (remaining !== null) throw new FsExecutionError('outcome-unknown', 'source deletion could not be confirmed')
    await syncDirectory(dirname(path))
  }

  async deleteFile(displayPath: string, expectedVersion?: string): Promise<DeleteOutcome> {
    this.abort('delete')
    const { path, info } = await this.observedFile(displayPath, 'delete')
    if (expectedVersion !== undefined && versionOf(info) !== expectedVersion) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot delete "${displayPath}": file changed since it was read`)
    }
    const before = await this.diffBasis(path)
    await this.hooks()?.inspectBeforeMutation?.(path)
    this.abort('delete')
    const checked = await this.context.guard(displayPath, 'source')
    if (checked.canonical !== path) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot delete "${displayPath}": source path changed before deletion`)
    }
    this.abort('delete')
    await this.removeSource(path, displayPath, info)
    return { before, path, residue: this.residue }
  }

  async moveFile(
    sourceDisplay: string,
    destinationDisplay: string,
    options: MoveOptions = {},
  ): Promise<MoveOutcome> {
    this.abort('move')
    const sourceChecked = await this.context.guard(sourceDisplay, 'source')
    const destChecked = await this.context.guard(destinationDisplay, 'destination')
    if (sourceChecked.canonical === destChecked.canonical) {
      throw new FsExecutionError('FS_SAME_TARGET', `cannot move "${sourceDisplay}" to itself`)
    }
    const sourceInfo = await lstatOrNull(sourceChecked.canonical)
    if (sourceInfo === null) throw new FsExecutionError('FS_STALE_VERSION', `cannot move "${sourceDisplay}": source disappeared`)
    if (!sourceInfo.isFile()) throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot move "${sourceDisplay}": not a regular file`)
    if (options.expectedSourceVersion !== undefined && versionOf(sourceInfo) !== options.expectedSourceVersion) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot move "${sourceDisplay}": source changed since it was read`)
    }
    await this.writeTarget(destChecked.canonical, destinationDisplay, options.expectedDestination, 'move')
    const loaded = await this.readForEdit(sourceChecked.canonical, sourceDisplay, 'move')
    const sourceBefore = Buffer.byteLength(loaded.content, 'utf8') < (this.context.maxBasisBytes ?? 10 * 1024 * 1024) ? loaded.content : null
    const patched = options.hunks === undefined ? loaded.content : patchedText(this.context.applyHunks, loaded.content, options.hunks, sourceDisplay)
    await this.checkLoadedFile(sourceDisplay, sourceChecked.canonical, sourceInfo, 'move')
    const destination = await this.context.guard(destinationDisplay, 'destination')
    if (destination.canonical !== destChecked.canonical) {
      throw new FsExecutionError('FS_STALE_VERSION', 'move destination changed after load')
    }
    const destInfo = await this.writeTarget(destination.canonical, destinationDisplay, options.expectedDestination, 'move')
    const stored = restoreCrlf(patched, loaded.crlf)
    const before = destInfo !== null && Buffer.byteLength(stored, 'utf8') < (this.context.maxBasisBytes ?? 10 * 1024 * 1024)
      ? await this.diffBasis(destChecked.canonical)
      : null
    await this.hooks()?.inspectBeforeMutation?.(sourceChecked.canonical)
    this.abort('move')
    // Publication owns the last cancellation check. Finish source handling once published.
    await this.publish(destChecked.canonical, destinationDisplay, stored, Number(sourceInfo.mode & 0o777n), {
      createIfAbsent: options.expectedDestination?.guard.kind === 'createIfAbsent',
      kind: 'move',
    })
    const published = await lstatOrNull(destChecked.canonical).catch(() => null)
    const result = {
      sourceBefore, before, after: patched, path: destChecked.canonical,
      operation: destInfo === null ? 'create' as const : 'update' as const,
      version: published?.isFile() ? versionOf(published) : '',
      residue: this.residue,
    }
    if (!published?.isFile()) {
      return { ...result, sourceDeleted: false, status: 'unknown',
        sourceFailure: { code: 'FS_IO_ERROR', message: 'destination unavailable after publication' } }
    }
    // After publication, any remaining failure is a partial or unknown move.
    // Check the original source in the same frame immediately before unlink.
    let checkedSource = false
    try {
      const rechecked = await this.context.guard(sourceDisplay, 'source')
      if (rechecked.canonical !== sourceChecked.canonical) {
        throw new FsExecutionError('outcome-unknown', 'source path changed after destination publication')
      }
      const current = await lstatOrNull(rechecked.canonical).catch(() => undefined)
      if (current === undefined) throw new FsExecutionError('outcome-unknown', 'source could not be inspected before deletion')
      if (current === null) {
        return { ...result, sourceDeleted: false, status: 'unknown',
          sourceFailure: { code: 'FS_NOT_FOUND', message: 'source was already absent before deletion' } }
      }
      checkedSource = true
      if (!current.isFile() || versionOf(current) !== versionOf(sourceInfo)) {
        throw new FsExecutionError('FS_STALE_VERSION', `cannot delete source "${sourceDisplay}": source changed before deletion`)
      }
      await this.removeSource(rechecked.canonical, sourceDisplay, current)
      return { ...result, sourceDeleted: true, status: 'complete' }
    } catch (error) {
      const code = error instanceof ExecutionError ? error.code : 'FS_IO_ERROR'
      const unknown = code === 'outcome-unknown' || (!checkedSource && error instanceof ExecutionError)
      return { ...result, sourceDeleted: false, status: unknown ? 'unknown' : 'source-kept',
        sourceFailure: { code, message: errorMessage(error) } }
    }
  }
}

export function createFileEffectEngine(context: FileEffectContext): FileEffectEngine {
  return new FileEffectEngine(context)
}

export function fsyncPath(path: string): void {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export { closeSync, fsyncSync, openSync, readFileSync }
