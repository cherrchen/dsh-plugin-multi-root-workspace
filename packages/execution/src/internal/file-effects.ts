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
  fsyncSync,
  openSync,
  readFileSync,
  type BigIntStats,
} from 'node:fs'
import { chmod, link, mkdir, open, readdir, readFile, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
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

type CreatedRecord = {
  readonly path: string
  readonly dev: bigint
  readonly ino: bigint
  readonly directory: boolean
}

type OperationLedger = {
  readonly created: CreatedRecord[]
  readonly residues: string[]
}

function abortIfNeeded(signal: AbortSignal | undefined, verb: string): void {
  if (signal?.aborted === true) throw new FsExecutionError('FS_ABORTED', `${verb} aborted`)
}

function platformOf(hooks: FileEffectHooks | undefined): Platform {
  if (hooks?.platform === 'win32' || hooks?.platform === 'darwin' || hooks?.platform === 'linux') return hooks.platform
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

function validateIntent(intent: FileIntent | undefined, displayPath: string): void {
  if (intent === undefined) return
  if (intent.unit !== 'absent' && intent.unit !== 'path' && intent.unit !== 'object') {
    throw new FsExecutionError('FS_IO_ERROR', `cannot write "${displayPath}": invalid file binding unit`)
  }
  if (typeof intent.anchor !== 'string' || intent.anchor.length === 0) {
    throw new FsExecutionError('FS_IO_ERROR', `cannot write "${displayPath}": file binding requires an anchor`)
  }
  const guard = intent.guard
  if (guard.kind === 'createIfAbsent' && intent.unit !== 'absent') {
    throw new FsExecutionError('FS_IO_ERROR', `cannot write "${displayPath}": createIfAbsent requires an absent binding`)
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
  for (let index = 0; index < text.length; index += 1) {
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
  return crlf ? text.replaceAll('\n', '\r\n') : text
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

async function writeStagedFile(
  stagingDir: string,
  tempPath: string,
  content: string | Uint8Array,
  mode: number,
  ledger: OperationLedger,
): Promise<void> {
  let handle: FileHandle | undefined
  try {
    await mkdir(stagingDir, { mode: 0o700 })
    await chmod(stagingDir, 0o700)
    const dirInfo = await lstatOrNull(stagingDir)
    if (dirInfo !== null) ledger.created.push({ path: stagingDir, dev: dirInfo.dev, ino: dirInfo.ino, directory: true })
    handle = await open(tempPath, 'wx', 0o600)
    const tempInfo = await handle.stat({ bigint: true })
    ledger.created.push({ path: tempPath, dev: tempInfo.dev, ino: tempInfo.ino, directory: false })
    await handle.chmod(0o600)
    await handle.writeFile(content, typeof content === 'string' ? { encoding: 'utf8' } : {})
    await handle.sync()
    await handle.chmod(mode)
    await handle.close()
    handle = undefined
  } catch (error) {
    await handle?.close().catch(() => undefined)
    throw error
  }
}

async function removeOwnedStagingDir(
  stagingDir: string,
  tempPath: string,
  ledger: OperationLedger,
  hooks: FileEffectHooks | undefined,
): Promise<void> {
  try {
    const dirInfo = await lstatOrNull(stagingDir)
    if (dirInfo === null) return
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
      ledger.residues.push(stagingDir)
      return
    }
    const ownedDir = ledger.created.find(record => record.path === stagingDir && record.directory)
    if (ownedDir === undefined || ownedDir.dev !== dirInfo.dev || ownedDir.ino !== dirInfo.ino) {
      ledger.residues.push(stagingDir)
      return
    }
    const names = await readdir(stagingDir)
    const allowed = new Set([basename(tempPath)])
    if (names.some(name => !allowed.has(name))) {
      ledger.residues.push(stagingDir)
      return
    }
    const tempInfo = await lstatOrNull(tempPath)
    if (tempInfo !== null) {
      const ownedTemp = ledger.created.find(record => record.path === tempPath && !record.directory)
      if (ownedTemp === undefined || ownedTemp.dev !== tempInfo.dev || ownedTemp.ino !== tempInfo.ino) {
        ledger.residues.push(stagingDir)
        return
      }
    }
    if (hooks?.removeStagingDir !== undefined) await hooks.removeStagingDir(stagingDir)
    else {
      if (tempInfo !== null) await unlink(tempPath)
      await rmdir(stagingDir)
    }
  } catch {
    ledger.residues.push(stagingDir)
  }
}

export class FileEffectEngine {
  private readonly context: FileEffectContext
  private readonly ledger: OperationLedger = { created: [], residues: [] }

  constructor(context: FileEffectContext) {
    this.context = context
  }

  get residue(): readonly string[] {
    return [...this.ledger.residues]
  }

  private hooks(): FileEffectHooks | undefined {
    return this.context.hooks
  }

  private abort(verb: string): void {
    abortIfNeeded(this.context.signal, verb)
    abortIfNeeded(this.hooks()?.signal, verb)
  }

  private async ensureParents(targetPath: string): Promise<void> {
    const platform = this.context.platform ?? platformOf(this.hooks())
    const root = await this.context.guard(targetPath, 'write')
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
      this.abort('write')
      try {
        await mkdir(checked.canonical, { mode: 0o700 })
        const info = await lstatOrNull(checked.canonical)
        if (info !== null) this.ledger.created.push({ path: checked.canonical, dev: info.dev, ino: info.ino, directory: true })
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
    options: { createIfAbsent?: boolean; existingDestination?: boolean; kind?: 'write' | 'move' } = {},
  ): Promise<void> {
    const check = (): void => this.abort(options.kind ?? 'write')
    check()
    await this.ensureParents(path)
    const checked = await this.context.guard(displayPath, 'write')
    const canonical = checked.canonical
    const directory = dirname(canonical)
    const stagingDir = join(directory, stagingName(basename(canonical)))
    const tempPath = join(stagingDir, tempFileName(basename(canonical)))
    let published = false
    try {
      await writeStagedFile(stagingDir, tempPath, content, mode ?? 0o644, this.ledger)
      await this.hooks()?.inspectTemp?.({ stagingDir, tempPath })
      check()
      await this.hooks()?.beforePublish?.(canonical, options.kind ?? 'write')
      const finalTarget = await this.context.guard(displayPath, 'write')
      if (finalTarget.canonical !== canonical || canonical !== path) {
        throw new FsExecutionError('FS_STALE_VERSION', 'publication target changed during staging')
      }
      for (const entry of [stagingDir, tempPath]) {
        const owned = this.ledger.created.find(record => record.path === entry)
        const info = await lstatOrNull(entry)
        if (!owned || !info || owned.dev !== info.dev || owned.ino !== info.ino
          || (owned.directory ? !info.isDirectory() : !info.isFile())) {
          throw new FsExecutionError('FS_STALE_VERSION', 'staging identity changed before publication')
        }
      }
      // Last cancellable checkpoint before publication.
      check()
      if (options.createIfAbsent === true) {
        try {
          const linkImpl = this.hooks()?.linkFile ?? link
          await linkImpl(tempPath, canonical)
        } catch (error) {
          const existing = await (this.hooks()?.inspectPublicationTarget ?? (async (path: string) => (await lstatOrNull(path)) ?? undefined))(canonical)
          if (existing !== undefined) {
            if (!existing.isFile()) throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot write "${displayPath}": not a regular file`, { cause: error })
            throw new FsExecutionError('FS_NOT_OBSERVED', `cannot overwrite existing "${displayPath}" without reading it first`, { cause: error })
          }
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new FsExecutionError('FS_NOT_OBSERVED', `cannot overwrite existing "${displayPath}" without reading it first`, { cause: error })
          }
          throw writeFailure(displayPath, error)
        }
      } else {
        await rename(tempPath, canonical)
      }
      published = true
      await syncDirectory(directory)
    } catch (error) {
      if (!published) {
        await removeOwnedStagingDir(stagingDir, tempPath, this.ledger, this.hooks())
        throw writeFailure(displayPath, error)
      }
      // Publication succeeded; staging cleanup failure leaves residue without
      // turning the committed publication into a failure.
      await removeOwnedStagingDir(stagingDir, tempPath, this.ledger, this.hooks())
      return
    }
    await removeOwnedStagingDir(stagingDir, tempPath, this.ledger, this.hooks())
  }

  private async observedFile(displayPath: string, verb: string): Promise<{ path: string; info: BigIntStats }> {
    const checked = await this.context.guard(displayPath, 'write')
    const info = await statOrNull(checked.canonical)
    if (info === null) throw new FsExecutionError('FS_STALE_VERSION', `cannot ${verb} "${displayPath}": file changed since it was read`)
    if (!info.isFile()) throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot ${verb} "${displayPath}": not a regular file`)
    return { path: checked.canonical, info }
  }

  private checkExpectedVersion(
    info: BigIntStats,
    intent: FileIntent | undefined,
    displayPath: string,
    verb: string,
    absentAllowed: boolean,
  ): void {
    validateIntent(intent, displayPath)
    const guard = intent?.guard
    if (guard === undefined || guard.kind === 'unconditional') return
    if (guard.kind === 'createIfAbsent') {
      if (absentAllowed) {
        throw new FsExecutionError('FS_NOT_OBSERVED', `cannot write "${displayPath}": target already exists`, { reason: 'exists' })
      }
      return
    }
    if (versionOf(info) !== guard.versionDigest) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot ${verb} "${displayPath}": file changed since it was read`)
    }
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
    const existing = await statOrNull(checked.canonical)
    if (existing !== null && !existing.isFile()) {
      throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot write "${displayPath}": not a regular file`)
    }
    if (existing === null) {
      if (expected?.guard.kind === 'replaceIfVersion' || expected?.guard.kind === 'expectedVersion') {
        throw new FsExecutionError('FS_STALE_VERSION', `cannot write "${displayPath}": file changed since it was read`)
      }
    } else {
      this.checkExpectedVersion(existing, expected, displayPath, 'write', true)
    }
    const before = existing !== null && typeof content === 'string' && Buffer.byteLength(content, 'utf8') < (this.context.maxBasisBytes ?? 10 * 1024 * 1024)
      ? await this.diffBasis(checked.canonical)
      : null
    await this.publish(checked.canonical, displayPath, content, existing === null ? undefined : Number(existing.mode & 0o777n), {
      createIfAbsent: expected?.guard.kind === 'createIfAbsent',
      existingDestination: existing !== null,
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
    const stored = restoreCrlf(after, crlf)
    await this.publish(path, displayPath, stored, Number(info.mode & 0o777n))
    const written = await lstatOrNull(path)
    if (written === null) throw new FsExecutionError('FS_IO_ERROR', `cannot patch "${displayPath}": published file disappeared`)
    return { version: versionOf(written), before: content, after, path, residue: this.residue }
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
    const remove = this.hooks()?.removeFile ?? unlink
    try {
      await remove(path)
    } catch (error) {
      throw classifyFsError('delete', displayPath, error)
    }
    await syncDirectory(dirname(path))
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
    const sourceInfo = await statOrNull(sourceChecked.canonical)
    if (sourceInfo === null) throw new FsExecutionError('FS_STALE_VERSION', `cannot move "${sourceDisplay}": source disappeared`)
    if (!sourceInfo.isFile()) throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot move "${sourceDisplay}": not a regular file`)
    if (options.expectedSourceVersion !== undefined && versionOf(sourceInfo) !== options.expectedSourceVersion) {
      throw new FsExecutionError('FS_STALE_VERSION', `cannot move "${sourceDisplay}": source changed since it was read`)
    }
    validateIntent(options.expectedDestination, destinationDisplay)
    const destInfo = await statOrNull(destChecked.canonical)
    if (destInfo !== null && !destInfo.isFile()) {
      throw new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot move "${destinationDisplay}": not a regular file`)
    }
    if (destInfo === null) {
      if (options.expectedDestination?.guard.kind === 'replaceIfVersion' || options.expectedDestination?.guard.kind === 'expectedVersion') {
        throw new FsExecutionError('FS_STALE_VERSION', `cannot move "${destinationDisplay}": destination changed since it was read`)
      }
    } else {
      this.checkExpectedVersion(destInfo, options.expectedDestination, destinationDisplay, 'move', true)
    }
    const loaded = await this.readForEdit(sourceChecked.canonical, sourceDisplay, 'move')
    const sourceBefore = Buffer.byteLength(loaded.content, 'utf8') < (this.context.maxBasisBytes ?? 10 * 1024 * 1024) ? loaded.content : null
    const patched = options.hunks === undefined ? loaded.content : patchedText(this.context.applyHunks, loaded.content, options.hunks, sourceDisplay)
    const stored = restoreCrlf(patched, loaded.crlf)
    const before = destInfo !== null && Buffer.byteLength(stored, 'utf8') < (this.context.maxBasisBytes ?? 10 * 1024 * 1024)
      ? await this.diffBasis(destChecked.canonical)
      : null
    await this.hooks()?.inspectBeforeMutation?.(sourceChecked.canonical)
    this.abort('move')
    // Publication owns the last cancellation check. Finish source handling once published.
    await this.publish(destChecked.canonical, destinationDisplay, stored, Number(sourceInfo.mode & 0o777n), {
      createIfAbsent: options.expectedDestination?.guard.kind === 'createIfAbsent',
      existingDestination: destInfo !== null,
      kind: 'move',
    })
    const published = await lstatOrNull(destChecked.canonical)
    if (published === null) {
      return {
        sourceBefore,
        operation: destInfo === null ? 'create' : 'update',
        version: '',
        before,
        path: destChecked.canonical,
        sourceDeleted: false,
        status: 'unknown',
        sourceFailure: { code: 'FS_IO_ERROR', message: `cannot move "${destinationDisplay}": destination disappeared after publication` },
        residue: this.residue,
      }
    }
    // Re-verify the source at the actual delete seam before removing it.
    let rechecked: string
    try {
      rechecked = (await this.context.guard(sourceDisplay, 'source')).canonical
      const current = await statOrNull(rechecked)
      if (current === null || current.dev !== sourceInfo.dev || current.ino !== sourceInfo.ino || versionOf(current) !== versionOf(sourceInfo)) {
        return {
          sourceBefore,
          operation: destInfo === null ? 'create' : 'update',
          version: versionOf(published),
          before,
          path: destChecked.canonical,
          sourceDeleted: false,
          status: 'source-kept',
          sourceFailure: { code: 'FS_STALE_VERSION', message: `cannot delete source "${sourceDisplay}": source changed before deletion` },
          residue: this.residue,
        }
      }
    } catch (error) {
      return {
        sourceBefore,
        operation: destInfo === null ? 'create' : 'update',
        version: versionOf(published),
        before,
        path: destChecked.canonical,
        sourceDeleted: false,
        status: 'source-kept',
        sourceFailure: { code: error instanceof ExecutionError ? error.code : 'FS_IO_ERROR', message: errorMessage(error) },
        residue: this.residue,
      }
    }
    if (rechecked !== sourceChecked.canonical) {
      return {
        sourceBefore,
        operation: destInfo === null ? 'create' : 'update',
        version: versionOf(published),
        before,
        path: destChecked.canonical,
        sourceDeleted: false,
        status: 'source-kept',
        sourceFailure: { code: 'FS_STALE_VERSION', message: `cannot delete source "${sourceDisplay}": source path changed before deletion` },
        residue: this.residue,
      }
    }
    const remove = this.hooks()?.removeFile ?? unlink
    try {
      await remove(rechecked)
      const stillThere = await lstatOrNull(rechecked)
      if (stillThere !== null) {
        return {
          sourceBefore,
          operation: destInfo === null ? 'create' : 'update',
          version: versionOf(published),
          before,
          path: destChecked.canonical,
          sourceDeleted: false,
          status: 'unknown',
          sourceFailure: { code: 'FS_IO_ERROR', message: `cannot delete source "${sourceDisplay}": deletion result could not be observed` },
          residue: this.residue,
        }
      }
      await syncDirectory(dirname(rechecked))
      return {
        sourceBefore,
        operation: destInfo === null ? 'create' : 'update',
        version: versionOf(published),
        before,
        path: destChecked.canonical,
        sourceDeleted: true,
        status: 'complete',
        residue: this.residue,
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'UNKNOWN' || code === 'EUNKNOWN' || error instanceof ExecutionError && error.code === 'outcome-unknown') {
        return {
          sourceBefore,
          operation: destInfo === null ? 'create' : 'update',
          version: versionOf(published),
          before,
          path: destChecked.canonical,
          sourceDeleted: false,
          status: 'unknown',
          ...(error instanceof ExecutionError ? { sourceFailure: { code: error.code, message: error.message } } : {}),
          residue: this.residue,
        }
      }
      return {
        sourceBefore,
        operation: destInfo === null ? 'create' : 'update',
        version: versionOf(published),
        before,
        path: destChecked.canonical,
        sourceDeleted: false,
        status: 'source-kept',
        sourceFailure: { code: code === 'EACCES' || code === 'EPERM' ? 'FS_PERMISSION_DENIED' : 'FS_IO_ERROR', message: `cannot delete source "${sourceDisplay}": ${errorMessage(error)}` },
        residue: this.residue,
      }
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
