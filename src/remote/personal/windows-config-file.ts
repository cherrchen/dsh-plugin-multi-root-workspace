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

const sameFileState = (before: WindowsFileState, after: WindowsFileState): boolean =>
  after.size === before.size && after.links === 1
  && after.volumeSerial === before.volumeSerial && after.fileIndex === before.fileIndex
  && after.lastWrite === before.lastWrite && after.change === before.change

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

  const readOptionalFile = (file: string): string | undefined => {
    const handle = openOptional(file)
    if (handle === undefined) return undefined
    try {
      const before = handle.state()
      if (before.size > BigInt(LIMIT)) {
        throw new ManifestError('manifest-unreadable', 'the Windows personal store exceeds the read limit')
      }
      const buffer = Buffer.alloc(Number(before.size))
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
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      } catch {
        throw new ManifestError('invalid-manifest', 'the Windows personal store is not valid UTF-8')
      }
    } finally {
      handle.close()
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
    write(file, data) {
      const bytes = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8')
      if (bytes.length > LIMIT) {
        throw new ManifestError('manifest-unreadable', 'the Windows personal store exceeds the write limit')
      }
      const name = nameFor(file)
      const existing = openOptional(file)
      existing?.close()
      const stage = directory.createStage(`.dsh-personal-${randomUUID()}`)
      let published = false
      try {
        stage.write(bytes, 0)
        stage.flush()
        // Same-handle readback must reproduce the exact payload.
        const back = Buffer.alloc(bytes.length)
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
          if (existing === undefined) stage.renameNoReplace(name)
          else stage.replacePrivate(name)
        } catch (error) {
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
        try {
          if (!published) stage.removeOnClose()
        } finally {
          stage.close()
        }
      }
    },
    close: () => directory.close(),
  }
}
