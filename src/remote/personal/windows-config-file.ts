/**
 * Windows side of personal custody (ADR-0049 §2): the two personal store
 * files live inside an owner-protected NTFS directory opened through the
 * verified handle-relative primitives. Every open re-proves the directory's
 * and the file's ACL, every read re-checks the file identity on the same
 * handle, and writes stage then publish by handle — first creation never
 * replaces, a revisioned replacement is allowed only inside a checked
 * private store. No stat cache, no generic `fs` fallback, no by-path fix-up.
 *
 * A missing store directory is an explicit "absent" read state (never a
 * `manifest-untrusted` refusal): the first write creates the plugin-owned
 * directory inside an already-existing ancestor with a kernel-protected DACL.
 * A directory that already exists but fails any protection check is reported
 * with a stable diagnostic and never adopted, repaired or replaced.
 */
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { win32 } from 'node:path'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import { isCanonicallyUnder } from '../../roots.ts'
import {
  normalizeWindowsFilePath, openWindowsFileDirectory, windowsFileAccessReason,
  type WindowsBoundFile, type WindowsFileDirectory, type WindowsFileState,
} from '../../compat/windows-file-io.ts'
import type { WindowsFileAccessReason } from '../../compat/windows-file-io.ts'
import { ManifestError } from '../manifest.ts'
import { windowsPersonalStoreDiagnosticMessage, type WindowsPersonalStoreDiagnostic } from './windows-store-diagnostics.ts'

const LIMIT = 8 * 1024 * 1024

/** The protected handle-bound accessors for one personal store directory. */
export interface WindowsPersonalFiles {
  /** The normalized private directory the store files live in. */
  readonly parent: string
  /** Protected read of a store file; `undefined` only when absent. */
  readOptional(path: string): string | undefined
  /** Protected read of a store file that must exist. */
  read(path: string): string
  readOptionalBytes(path: string, limit?: number): Buffer | undefined
  fileState(path: string): WindowsFileState | undefined
  writeBytes(path: string, bytes: Buffer, allowReplace?: boolean, expected?: WindowsFileState | null): void
  remove(path: string, expected?: Pick<WindowsFileState, 'volumeSerial' | 'fileIndex'>): void
  /** Bound-root check plus a protection proof; `required` also proves the
   * file exists rather than silently accepting its absence. */
  check(path: string, bindings: readonly { primary: string }[], required?: boolean): void
  /** Stage-and-publish write of one store file. */
  write(path: string, data: unknown): void
  close(): void
}

/* The diagnostic vocabulary itself is owned by windows-store-diagnostics.ts. */

const accessReasonToDiagnostic: Readonly<Record<WindowsFileAccessReason, WindowsPersonalStoreDiagnostic>> = {
  'unsupported-platform': 'store-unsupported-platform',
  'unsupported-filesystem': 'store-unsupported-filesystem',
  'invalid-path': 'store-invalid-path',
  'path-missing': 'store-read-failed',
  'path-reparse-point': 'store-reparse-point',
  'path-not-directory': 'store-parent-not-private',
  'path-redirected': 'store-reparse-point',
  'access-denied': 'store-parent-not-private',
  'busy': 'store-busy',
  'io-failed': 'store-native-failed',
  'native-unavailable': 'store-native-unavailable',
  'native-security-unavailable': 'store-native-unavailable',
  'native-security-verification-failed': 'store-native-failed',
  'native-verification-failed': 'store-native-failed',
  'owner-mismatch': 'store-owner-mismatch',
  'dacl-missing': 'store-parent-not-private',
  'dacl-inherited': 'store-parent-not-private',
  'acl-inheritance-enabled': 'store-parent-not-private',
  'dacl-malformed': 'store-untrusted-ace',
  'untrusted-ace': 'store-untrusted-ace',
  'owner-grant-missing': 'store-untrusted-ace',
  'file-reparse-point': 'store-reparse-point',
  'file-not-regular': 'store-file-untrusted',
  'file-multiple-links': 'store-file-untrusted',
}

/** Classify any lower-level Windows failure into a store diagnostic. */
function classifyStoreFailure(error: unknown, fallback: WindowsPersonalStoreDiagnostic): WindowsPersonalStoreDiagnostic {
  const reason = windowsFileAccessReason(error)
  return reason === undefined ? fallback : accessReasonToDiagnostic[reason]
}

function storeError(
  diagnostic: WindowsPersonalStoreDiagnostic,
  code: 'manifest-untrusted' | 'manifest-unreadable' = 'manifest-untrusted',
): ManifestError {
  return new ManifestError(code, windowsPersonalStoreDiagnosticMessage(diagnostic), { diagnostic })
}

function storeFailure(error: unknown, fallback: WindowsPersonalStoreDiagnostic): ManifestError {
  if (error instanceof ManifestError) return error
  return storeError(classifyStoreFailure(error, fallback))
}

/** A store path is a file spelling: neither a bare root nor a trailing
 * separator, and always a canonical drive-absolute path. */
const personalFilePath = (path: string): string => {
  if (/[\\/]$/u.test(path)) throw storeError('store-invalid-path')
  try {
    return normalizeWindowsFilePath(path)
  } catch {
    throw storeError('store-invalid-path')
  }
}

/** Whether the store's direct parent directory exists at all. A missing
 * ancestor is "absent" too (nothing was ever created there); every other
 * lstat failure is a readable refusal. */
function storeDirectoryExists(parent: string): boolean {
  try {
    lstatSync(parent)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw storeFailure(error, 'store-read-failed')
  }
}

/** Exact live-object comparison used by protected optimistic replacement. */
export const sameWindowsPersonalFileState = (before: WindowsFileState, after: WindowsFileState): boolean =>
  after.size === before.size && after.links === before.links && before.links === 1
  && after.volumeSerial === before.volumeSerial && after.fileIndex === before.fileIndex
  && after.lastWrite === before.lastWrite && after.change === before.change

const sameFileState = sameWindowsPersonalFileState

function openPinnedStoreDirectory(parent: string): WindowsFileDirectory {
  try {
    return openWindowsFileDirectory(parent, { requirePrivate: true })
  } catch (error) {
    throw storeFailure(error, 'store-parent-not-private')
  }
}

function openStoreFiles(storePath: string, directory: WindowsFileDirectory): WindowsPersonalFiles {
  const parent = win32.dirname(storePath)

  /** Basename inside the pinned parent — never an escape or an alias. */
  const nameFor = (file: string): string => {
    let normalized: string
    try {
      normalized = personalFilePath(file)
    } catch {
      throw storeError('store-invalid-path')
    }
    if (win32.dirname(normalized).toLowerCase() !== parent.toLowerCase()) throw storeError('store-invalid-path')
    return win32.basename(normalized)
  }

  const openOptional = (file: string): WindowsBoundFile | undefined => {
    try {
      return directory.openRead(nameFor(file))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      if (error instanceof ManifestError) throw error
      if (code === 'EBUSY') throw new ManifestError('personal-config-conflict', windowsPersonalStoreDiagnosticMessage('store-busy'), { diagnostic: 'store-busy' })
      throw storeFailure(error, 'store-file-untrusted')
    }
  }

  const readOptionalBytes = (file: string, limit = LIMIT): Buffer | undefined => {
    const handle = openOptional(file)
    if (handle === undefined) return undefined
    try {
      const before = handle.state()
      if (before.size > BigInt(limit) || before.size > BigInt(LIMIT)) {
        throw new ManifestError('manifest-unreadable', 'the Windows personal store exceeds the read limit', { diagnostic: 'store-read-failed' })
      }
      const buffer = Buffer.alloc(Number(before.size))
      try {
        handle.assertPrivate()
        for (let offset = 0; offset < buffer.length;) {
          const count = handle.read(buffer.subarray(offset), offset)
          if (count === 0) throw new ManifestError('personal-config-conflict', 'the Windows personal store changed during the read; retry')
          offset += count
        }
        // Same file, same bytes the whole read: identity and timestamps must
        // be identical afterwards, and the handle still sits at the same name.
        if (!sameFileState(before, handle.state())) {
          throw new ManifestError('personal-config-conflict', 'the Windows personal store changed during the read; retry')
        }
        handle.assertAt(nameFor(file))
        handle.assertPrivate()
        return buffer
      } catch (error) {
        buffer.fill(0)
        throw error
      }
    } finally {
      handle.close()
    }
  }

  const readOptionalFile = (file: string): string | undefined => {
    const bytes = readOptionalBytes(file)
    if (bytes === undefined) return undefined
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new ManifestError('invalid-manifest', 'the Windows personal store is not valid UTF-8', { diagnostic: 'store-read-failed' })
    } finally {
      bytes.fill(0)
    }
  }

  const fileState = (file: string): WindowsFileState | undefined => {
    const handle = openOptional(file)
    if (handle === undefined) return undefined
    try {
      handle.assertAt(nameFor(file))
      handle.assertPrivate()
      return handle.state()
    } finally {
      handle.close()
    }
  }

  const writeBytes = (file: string, bytes: Buffer, allowReplace = true, expected?: WindowsFileState | null): void => {
    if (bytes.length > LIMIT) {
      throw new ManifestError('manifest-unreadable', 'the Windows personal store exceeds the write limit', { diagnostic: 'store-write-failed' })
    }
    const name = nameFor(file)
    const conflict = (): ManifestError => new ManifestError('personal-config-conflict', 'the Windows personal store changed during the write; reload and retry')
    const currentState = (): WindowsFileState | undefined => {
      const handle = openOptional(file)
      if (handle === undefined) return undefined
      try {
        handle.assertPrivate()
        return handle.state()
      } finally {
        handle.close()
      }
    }
    const assertExpected = (state: WindowsFileState | undefined): void => {
      if (expected === undefined) return
      if (expected === null ? state !== undefined : state === undefined || !sameFileState(expected, state)) throw conflict()
    }
    const existingState = currentState()
    assertExpected(existingState)
    if (!allowReplace && existingState !== undefined) {
      throw new ManifestError('personal-config-conflict', 'the protected file already exists')
    }
    let stage: WindowsBoundFile
    try {
      stage = directory.createStage(`.dsh-personal-${randomUUID()}`)
    } catch (error) {
      throw storeFailure(error, 'store-directory-init-failed')
    }
    let published = false
    try {
      stage.write(bytes, 0)
      stage.flush()
      stage.assertPrivate()
      // Same-handle readback must reproduce the exact payload.
      const back = Buffer.alloc(bytes.length)
      try {
        for (let offset = 0; offset < back.length;) {
          const count = stage.read(back.subarray(offset), offset)
          if (count === 0) throw new ManifestError('manifest-unreadable', 'the Windows personal store write could not be verified', { diagnostic: 'store-write-failed' })
          offset += count
        }
        const state = stage.state()
        if (state.size !== BigInt(bytes.length) || state.links !== 1 || !back.equals(bytes)) {
          throw new ManifestError('manifest-unreadable', 'the Windows personal store write could not be verified', { diagnostic: 'store-write-failed' })
        }
        try {
          assertExpected(currentState())
          if (existingState === undefined) stage.renameNoReplace(name)
          else stage.replacePrivate(name, expected === undefined || expected === null ? undefined : expected)
        } catch (error) {
          if (error instanceof ManifestError) throw error
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'publish-unverified') {
            // The kernel swap happened but the outcome could not be proven —
            // the staged name may now hold real content, never delete it.
            published = true
            throw new ManifestError('manifest-unreadable', 'the Windows personal store update outcome is unknown; reload before retrying', { diagnostic: 'store-write-failed' })
          }
          if (code === 'EEXIST' || code === 'EBUSY') {
            throw new ManifestError('personal-config-conflict', 'the Windows personal store changed during the write; reload and retry')
          }
          throw storeFailure(error, 'store-write-failed')
        }
        published = true
      } finally {
        back.fill(0)
      }
    } catch (error) {
      if (error instanceof ManifestError) throw error
      throw storeFailure(error, 'store-write-failed')
    } finally {
      try {
        if (!published) stage.removeOnClose()
      } finally {
        stage.close()
      }
    }
  }

  return {
    parent,
    readOptional: readOptionalFile,
    read(file) {
      const text = readOptionalFile(file)
      if (text === undefined) throw new ManifestError('manifest-unreadable', 'the Windows personal store file is missing', { diagnostic: 'store-read-failed' })
      return text
    },
    readOptionalBytes,
    fileState,
    check(file, bindings, required = false) {
      const canonical = win32.join(parent, nameFor(file))
      if (bindings.some(binding => isCanonicallyUnder(canonical, canonicalPath(binding.primary)))) {
        throw new ManifestError('manifest-untrusted', 'the personal config must not lie inside a bound local primary root')
      }
      const opened = openOptional(file)
      if (opened === undefined && required) {
        throw new ManifestError('manifest-unreadable', 'the Windows personal store file is missing', { diagnostic: 'store-read-failed' })
      }
      opened?.close()
    },
    writeBytes,
    write(file, data) {
      writeBytes(file, Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8'))
    },
    remove(file, expected) {
      directory.removePrivate(nameFor(file), expected)
    },
    close: () => directory.close(),
  }
}

/** Open an existing personal store. Never creates anything. */
function openExistingStore(storePath: string): WindowsPersonalFiles {
  const parent = win32.dirname(storePath)
  const directory = openPinnedStoreDirectory(parent)
  return openStoreFiles(storePath, directory)
}

/**
 * Read-only open for callers that treat a missing store directory as an empty
 * or unset store: returns `undefined` only when the direct parent directory
 * does not exist. An existing directory that fails protection refuses with a
 * classified `manifest-untrusted`; a file-level problem is reported by the
 * accessors on the returned files object.
 */
export function openWindowsPersonalFilesIfPresent(path: string): WindowsPersonalFiles | undefined {
  const storePath = personalFilePath(path)
  const parent = win32.dirname(storePath)
  if (!storeDirectoryExists(parent)) return undefined
  return openExistingStore(storePath)
}

/**
 * Open (and, with `createParent`, safely initialize) the plugin-owned store
 * directory containing `path`. With `createParent` a missing store directory
 * — and only a missing one — is created protected inside its immediate parent
 * if that parent already exists; an existing directory that fails any check is
 * reported, never repaired or adopted.
 * @throws {ManifestError} `manifest-untrusted`/`manifest-unreadable` with a stable `diagnostic`.
 */
export function openWindowsPersonalFiles(path: string, createParent = false): WindowsPersonalFiles {
  const storePath = personalFilePath(path)
  const parent = win32.dirname(storePath)
  if (storeDirectoryExists(parent)) return openExistingStore(storePath)
  if (!createParent) throw storeError('store-read-failed')
  // Create the absent private directory inside its immediate ancestor —
  // no recursion, no grant or repair of anything already on disk.
  let ancestor: WindowsFileDirectory
  try {
    ancestor = openWindowsFileDirectory(win32.dirname(parent))
  } catch (error) {
    throw storeFailure(error, 'store-directory-init-failed')
  }
  try {
    ancestor.createPrivateDirectory(win32.basename(parent))
  } catch (createError) {
    // A concurrent creator is the only tolerated outcome.
    if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') throw storeFailure(createError, 'store-directory-init-failed')
  } finally {
    ancestor.close()
  }
  try {
    return openExistingStore(storePath)
  } catch (error) {
    throw storeFailure(error, 'store-parent-not-private')
  }
}
