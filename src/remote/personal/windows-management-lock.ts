/** Windows personal management mutation serialization and cross-Host kernel lease. */
import { win32 } from 'node:path'
import { RegistryAuthorityLease, RegistryLeaseContendedError } from '../../registry-lease.ts'
import { ManifestError } from '../manifest.ts'
import { openWindowsPersonalFiles, type WindowsPersonalFiles } from './windows-config-file.ts'

let mutationChain: Promise<unknown> = Promise.resolve()

/** Serialize Windows personal management mutations in this Host; the kernel lease covers other Hosts. */
export function enqueueWindowsManagement<T>(job: () => Promise<T>): Promise<T> {
  const result = mutationChain.then(job)
  mutationChain = result.then(() => undefined, () => undefined)
  return result
}

/**
 * Hold the protected-store-wide Windows management lease while `use` runs.
 * Opening the file through the pinned directory re-proves that directory even
 * when the file itself is absent; there is no by-path fallback.
 */
export async function withWindowsManagementLock<T>(personalPath: string, createParent: boolean, use: (files: WindowsPersonalFiles) => Promise<T>): Promise<T> {
  const files = openWindowsPersonalFiles(personalPath, createParent)
  try {
    const lock = win32.join(files.parent, `${win32.basename(personalPath)}.management.lock`)
    let lease: RegistryAuthorityLease
    try {
      lease = await RegistryAuthorityLease.acquire(lock)
    } catch (error) {
      if (error instanceof RegistryLeaseContendedError) {
        throw new ManifestError('personal-config-conflict', 'another Host is changing the Windows SSH management store; reload and retry')
      }
      throw new ManifestError('manifest-untrusted', 'the protected Windows SSH management lease could not be acquired')
    }
    try {
      files.fileState(personalPath)
      return await use(files)
    } finally {
      await lease.release()
    }
  } finally {
    files.close()
  }
}
