/** Protected B user ssh_config Link installation and its internal same-receipt restore primitive. */
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import { normalizeWindowsFilePath, type WindowsFileState } from '../../compat/windows-file-io.ts'
import { ManifestError } from '../manifest.ts'
import { openWindowsPersonalFiles, sameWindowsPersonalFileState, type WindowsPersonalFiles } from './windows-config-file.ts'
import { isLeadingManagedInclude, windowsManagedIncludeLine } from './windows-ssh-files.ts'

export type WindowsLinkReceipt = {
  readonly backupName?: string | undefined
  readonly backupDigest?: string | undefined
  readonly installed: WindowsFileState
  readonly installedDigest: string
}

const conflict = (): ManifestError => new ManifestError('personal-config-conflict', 'the Windows SSH configuration changed; reload and retry')
const untrusted = (): ManifestError => new ManifestError('manifest-untrusted', 'the Windows SSH configuration is not safely accessible')
const linkFailed = (): ManifestError => new ManifestError('ssh-config-link-failed', 'the managed Windows SSH configuration could not be linked')
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const ORIGINAL_LIMIT = 1024 * 1024
const INSTALLED_LIMIT = ORIGINAL_LIMIT + 8192

interface StableBytes {
  readonly state: WindowsFileState
  readonly bytes: Buffer
}

function userConfigPath(home: string): string {
  try {
    return win32.join(normalizeWindowsFilePath(home), '.ssh', 'config')
  } catch {
    throw untrusted()
  }
}

function readStableBytes(files: WindowsPersonalFiles, path: string, limit: number): StableBytes | undefined {
  const before = files.fileState(path)
  const bytes = files.readOptionalBytes(path, limit)
  const after = files.fileState(path)
  if (before === undefined || bytes === undefined || after === undefined) {
    if (before === undefined && bytes === undefined && after === undefined) return undefined
    bytes?.fill(0)
    throw conflict()
  }
  if (!sameWindowsPersonalFileState(before, after)) {
    bytes.fill(0)
    throw conflict()
  }
  return { state: before, bytes }
}

function proveCurrent(assertCurrent: () => void): void {
  try {
    assertCurrent()
  } catch {
    throw conflict()
  }
}

function rethrowFixed(error: unknown): never {
  if (error instanceof ManifestError) throw error
  throw untrusted()
}

/** Move the store's exact global Include while preserving conditional sections and original line endings. */
function prependManagedInclude(text: string, include: string): Buffer {
  const lines = text.split(/(?<=\n)/u)
  const firstBlock = lines.findIndex(line => /^(?:host|match)(?:\s|=)/iu.test(line.trimStart()))
  const remaining = lines.filter((line, index) =>
    (firstBlock >= 0 && index >= firstBlock) || line.trim() !== include)
  return Buffer.from(`${include}\n${remaining.join('')}`, 'utf8')
}

/**
 * Install the managed Include as the first effective user-config directive.
 * This uses optimistic exact-object checks plus the protected kernel swap in a
 * pinned directory; it is not a promise against arbitrary non-cooperating
 * same-user editors outside the per-store management lease.
 */
export function linkWindowsSshConfig(credentialRoot: string, expectedConfigText: string, assertCurrent: () => void, home = homedir()): WindowsLinkReceipt | undefined {
  const prove = (): void => proveCurrent(assertCurrent)
  prove()
  const include = windowsManagedIncludeLine(credentialRoot)
  const derived = win32.join(normalizeWindowsFilePath(credentialRoot), 'ssh_config')
  const expectedBytes = Buffer.from(expectedConfigText, 'utf8')
  if (expectedBytes.length > 8 * 1024 * 1024) {
    expectedBytes.fill(0)
    throw linkFailed()
  }
  try {
    const derivedFiles = openWindowsPersonalFiles(derived)
    try {
      const initialDerived = readStableBytes(derivedFiles, derived, expectedBytes.length)
      if (initialDerived === undefined) throw linkFailed()
      let derivedState: WindowsFileState
      try {
        if (!initialDerived.bytes.equals(expectedBytes)) throw linkFailed()
        derivedState = initialDerived.state
      } finally {
        initialDerived.bytes.fill(0)
      }

      const config = userConfigPath(home)
      const files = openWindowsPersonalFiles(config, true)
      const owned: Buffer[] = []
      try {
        const stable = readStableBytes(files, config, ORIGINAL_LIMIT)
        const before = stable?.state
        const original = stable?.bytes
        if (original !== undefined) owned.push(original)
        let text = ''
        try {
          text = original === undefined ? '' : new TextDecoder('utf-8', { fatal: true }).decode(original)
        } catch {
          throw linkFailed()
        }
        if (original?.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) === true) throw linkFailed()
        if (text.includes('\0')) throw linkFailed()
        if (isLeadingManagedInclude(text, include)) {
          prove()
          return undefined
        }

        prove()
        let backupName: string | undefined
        let backupDigest: string | undefined
        if (original !== undefined) {
          backupName = `config.dsh-backup-${randomUUID()}`
          const backupPath = win32.join(files.parent, backupName)
          files.writeBytes(backupPath, original, false, null)
          const backupProof = readStableBytes(files, backupPath, original.length)
          if (backupProof === undefined) throw conflict()
          owned.push(backupProof.bytes)
          if (!backupProof.bytes.equals(original)) throw conflict()
          backupDigest = sha256(backupProof.bytes)
        }

        const updated = prependManagedInclude(text, include)
        owned.push(updated)
        const currentDerived = readStableBytes(derivedFiles, derived, expectedBytes.length)
        if (currentDerived === undefined) throw conflict()
        try {
          if (!sameWindowsPersonalFileState(derivedState, currentDerived.state) || !currentDerived.bytes.equals(expectedBytes)) throw conflict()
        } finally {
          currentDerived.bytes.fill(0)
        }
        prove()
        files.writeBytes(config, updated, true, before ?? null)
        const installedProof = readStableBytes(files, config, updated.length)
        if (installedProof === undefined) throw conflict()
        owned.push(installedProof.bytes)
        if (!installedProof.bytes.equals(updated)) throw conflict()
        return {
          ...(backupName === undefined ? {} : { backupName, backupDigest }),
          installed: installedProof.state,
          installedDigest: sha256(installedProof.bytes),
        }
      } finally {
        try {
          files.close()
        } finally {
          for (const bytes of owned) bytes.fill(0)
        }
      }
    } finally {
      try {
        derivedFiles.close()
      } finally {
        expectedBytes.fill(0)
      }
    }
  } catch (error) {
    rethrowFixed(error)
  }
}

/** Restore only the exact installed object witnessed by one Link receipt; the backup is never consumed or deleted. */
export function restoreWindowsSshConfig(receipt: WindowsLinkReceipt, home = homedir()): void {
  if (receipt === undefined || typeof receipt.backupName !== 'string' || !/^config\.dsh-backup-[0-9a-f-]{36}$/u.test(receipt.backupName)
    || typeof receipt.backupDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(receipt.backupDigest)
    || typeof receipt.installedDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(receipt.installedDigest)) {
    throw conflict()
  }
  try {
    const config = userConfigPath(home)
    const files = openWindowsPersonalFiles(config)
    const owned: Buffer[] = []
    try {
      const backupPath = win32.join(files.parent, receipt.backupName)
      const backup = readStableBytes(files, backupPath, ORIGINAL_LIMIT)
      if (backup === undefined) throw conflict()
      owned.push(backup.bytes)
      if (sha256(backup.bytes) !== receipt.backupDigest) throw conflict()

      const current = readStableBytes(files, config, INSTALLED_LIMIT)
      if (current === undefined) throw conflict()
      owned.push(current.bytes)
      if (!sameWindowsPersonalFileState(receipt.installed, current.state) || sha256(current.bytes) !== receipt.installedDigest) throw conflict()

      files.writeBytes(config, backup.bytes, true, receipt.installed)
      const restored = readStableBytes(files, config, backup.bytes.length)
      if (restored === undefined) throw conflict()
      owned.push(restored.bytes)
      if (!restored.bytes.equals(backup.bytes)) throw conflict()
    } finally {
      try {
        files.close()
      } finally {
        for (const bytes of owned) bytes.fill(0)
      }
    }
  } catch (error) {
    rethrowFixed(error)
  }
}

/** Read-only proof that the first effective user ssh_config directive is exactly this store's managed Include. */
export function proveWindowsManagedUserInclude(credentialRoot: string, home = homedir()): { readonly stamp: string } {
  const stampState = (state: WindowsFileState): Record<string, string> => ({
    volumeSerial: String(state.volumeSerial), fileIndex: String(state.fileIndex), lastWrite: String(state.lastWrite),
    change: String(state.change), size: String(state.size), links: String(state.links),
  })
  try {
    const path = userConfigPath(home)
    const files = openWindowsPersonalFiles(path)
    let stable: StableBytes | undefined
    try {
      stable = readStableBytes(files, path, INSTALLED_LIMIT)
    } finally {
      files.close()
    }
    if (stable === undefined) throw linkFailed()
    try {
      let text = ''
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(stable.bytes)
      } catch {
        throw linkFailed()
      }
      if (stable.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) || text.includes('\0')) throw linkFailed()
      if (!isLeadingManagedInclude(text, windowsManagedIncludeLine(credentialRoot))) throw linkFailed()
      return { stamp: sha256(Buffer.from(JSON.stringify([sha256(stable.bytes), stampState(stable.state)]))) }
    } finally {
      stable.bytes.fill(0)
    }
  } catch (error) {
    if (error instanceof ManifestError && error.code === 'ssh-config-link-failed') throw error
    throw linkFailed()
  }
}
