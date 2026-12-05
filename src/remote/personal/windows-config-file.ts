/**
 * Windows side of personal custody (ADR-0049 §2): the two personal store
 * files live inside an owner-protected NTFS directory opened through the
 * verified handle-relative primitives. Every open re-proves the directory's
 * and the file's ACL, every read re-checks the file identity on the same
 * handle, and writes stage then publish by handle — first creation never
 * replaces, a revisioned replacement is allowed only inside a checked
 * private store. No stat cache, no generic `fs` fallback, no by-path fix-up.
 */
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { win32 } from 'node:path'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import { isCanonicallyUnder } from '../../roots.ts'
import { normalizeWindowsFilePath, openWindowsFileDirectory, type WindowsBoundFile, type WindowsFileDirectory, type WindowsFileState } from '../../compat/windows-file-io.ts'
import { ManifestError } from '../manifest.ts'

const LIMIT = 8 * 1024 * 1024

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

const untrusted = (): ManifestError =>
  new ManifestError('manifest-untrusted', 'the Windows personal store requires a protected local NTFS directory')

/** A store path is a file spelling: neither a bare root nor a trailing
 * separator, and always a canonical drive-absolute path. */
const personalFilePath = (path: string): string => {
  if (/[\\/]$/u.test(path)) throw untrusted()
  try {
    return normalizeWindowsFilePath(path)
  } catch {
    throw untrusted()
  }
}

/** Exact live-object comparison used by protected optimistic replacement. */
export const sameWindowsPersonalFileState = (before: WindowsFileState, after: WindowsFileState): boolean =>
  after.size === before.size && after.links === before.links && before.links === 1
  && after.volumeSerial === before.volumeSerial && after.fileIndex === before.fileIndex
  && after.lastWrite === before.lastWrite && after.change === before.change

const sameFileState = sameWindowsPersonalFileState

/**
 * Pin and open the private directory containing `path`. With `createParent`
 * a missing store directory — and only a missing one — is created protected
 * inside its immediate parent if that parent already exists; an existing
 * directory that fails any check is reported, never repaired or adopted.
 */
export function openWindowsPersonalFiles(path: string, createParent = false): WindowsPersonalFiles {
  const storePath = personalFilePath(path)
  const parent = win32.dirname(storePath)
  let directory: WindowsFileDirectory
  try {
    directory = openWindowsFileDirectory(parent, { requirePrivate: true })
  } catch {
    if (!createParent) throw untrusted()
    let missing = false
    try {
      lstatSync(parent)
    } catch (lstatError) {
      missing = (lstatError as NodeJS.ErrnoException).code === 'ENOENT'
      if (!missing) throw untrusted()
    }
    if (!missing) throw untrusted()
    // Create the absent private directory inside its immediate ancestor —
    // no recursion, no grant or repair of anything already on disk.
    let ancestor: WindowsFileDirectory
    try {
      ancestor = openWindowsFileDirectory(win32.dirname(parent))
    } catch {
      throw untrusted()
    }
    try {
      ancestor.createPrivateDirectory(win32.basename(parent))
    } catch (createError) {
      // A concurrent creator is the only tolerated outcome.
      if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') throw untrusted()
    } finally {
      ancestor.close()
    }
    try {
      directory = openWindowsFileDirectory(parent, { requirePrivate: true })
    } catch {
      throw untrusted()
    }
  }

  /** Basename inside the pinned parent — never an escape or an alias. */
  const nameFor = (file: string): string => {
    const normalized = personalFilePath(file)
    if (win32.dirname(normalized).toLowerCase() !== parent.toLowerCase()) throw untrusted()
    return win32.basename(normalized)
  }

  const openOptional = (file: string): WindowsBoundFile | undefined => {
    try {
      return directory.openRead(nameFor(file))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      if (error instanceof ManifestError) throw error
      if (code === 'EBUSY') throw new ManifestError('personal-config-conflict', 'the Windows personal store is busy; retry')
      throw untrusted()
    }
  }

  const readOptionalBytes = (file: string, limit = LIMIT): Buffer | undefined => {
    const handle = openOptional(file)
    if (handle === undefined) return undefined
    try {
      const before = handle.state()
      if (before.size > BigInt(limit) || before.size > BigInt(LIMIT)) {
        throw new ManifestError('manifest-unreadable', 'the Windows personal store exceeds the read limit')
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
      throw new ManifestError('invalid-manifest', 'the Windows personal store is not valid UTF-8')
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
      throw new ManifestError('manifest-unreadable', 'the Windows personal store exceeds the write limit')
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
    const stage = directory.createStage(`.dsh-personal-${randomUUID()}`)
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
          if (count === 0) throw new ManifestError('manifest-unreadable', 'the Windows personal store write could not be verified')
          offset += count
        }
        const state = stage.state()
        if (state.size !== BigInt(bytes.length) || state.links !== 1 || !back.equals(bytes)) {
          throw new ManifestError('manifest-unreadable', 'the Windows personal store write could not be verified')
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
            throw new ManifestError('manifest-unreadable', 'the Windows personal store update outcome is unknown; reload before retrying')
          }
          if (code === 'EEXIST' || code === 'EBUSY') {
            throw new ManifestError('personal-config-conflict', 'the Windows personal store changed during the write; reload and retry')
          }
          throw new ManifestError('manifest-unreadable', 'cannot write the Windows personal store')
        }
        published = true
      } finally {
        back.fill(0)
      }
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
      if (text === undefined) throw new ManifestError('manifest-unreadable', 'the Windows personal store file is missing')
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
        throw new ManifestError('manifest-unreadable', 'the Windows personal store file is missing')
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
