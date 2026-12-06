import { win32 } from 'node:path'
import { z } from 'zod'
import { RegistryAuthorityLease, RegistryLeaseContendedError } from '../../registry-lease.ts'
import { ManifestError } from '../manifest.ts'
import { isWslDistributionName } from '../initiator/identity.ts'
import { openWindowsPersonalFiles, openWindowsPersonalFilesIfPresent, type WindowsPersonalFiles } from './windows-config-file.ts'
import { withWindowsManagementLock } from './windows-management-lock.ts'

const choiceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('windows-openssh') }).strict(),
  z.object({ kind: z.literal('wsl'), distribution: z.string().refine(isWslDistributionName) }).strict(),
])
const storeSchema = z.object({ schemaVersion: z.literal(1), revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), selection: choiceSchema.nullable() }).strict()
export type WindowsInitiatorChoice = z.infer<typeof choiceSchema>
export type WindowsInitiatorSelection = z.infer<typeof storeSchema>
const selectionPath = (personalPath: string): string => `${personalPath}.initiator.json`

function readSelection(files: WindowsPersonalFiles, path: string): WindowsInitiatorSelection {
  const text = files.readOptional(path)
  if (text === undefined) return { schemaVersion: 1, revision: 0, selection: null }
  try { return storeSchema.parse(JSON.parse(text)) } catch { throw new ManifestError('invalid-manifest', 'the Windows SSH initiator selection is malformed') }
}

/**
 * Load the requested Windows SSH initiator preference.
 *
 * This is only a stored preference beside the protected personal config —
 * not the effective initiator identity and not an opened capability. A
 * missing file inside an existing protected directory is an explicit unset
 * (revision 0, `selection: null`); there is no fallback selection. The file
 * never persists a guest UID or user and never binds an earlier grant — the
 * choice must be re-resolved against a live environment by its consumer.
 * The protected directory is opened fresh on every load: a missing store
 * directory is the explicit "not selected" state (revision 0), while an
 * existing but untrusted or damaged store still refuses with a classified
 * `manifest-untrusted` rather than creating or adopting anything.
 * @param personalPath - path of the personal config file the sidecar sits beside.
 * @returns the stored selection, or the empty revision-0 record.
 * @throws {ManifestError} `invalid-manifest` when the stored bytes fail the schema.
 */
export function loadWindowsInitiatorSelection(personalPath: string): WindowsInitiatorSelection {
  const files = openWindowsPersonalFilesIfPresent(personalPath)
  if (files === undefined) return { schemaVersion: 1, revision: 0, selection: null }
  try { return readSelection(files, selectionPath(personalPath)) } finally { files.close() }
}

/**
 * Save a new revision of the requested initiator preference.
 *
 * CAS contract: the write happens under a named kernel lease beside the
 * sidecar and refuses `personal-config-conflict` when another Host holds
 * it or when the stored revision no longer equals `expectedRevision`. The
 * first save may initialize the same protected parent, and only then inside
 * an already-existing immediate parent — it never adopts or repairs an
 * existing insecure directory.
 * @param personalPath - path of the personal config file the sidecar sits beside.
 * @param expectedRevision - the revision this save replaces.
 * @param choice - the requested initiator, or `null` to unset without deleting.
 * @returns the persisted selection record.
 * @throws {ManifestError} `personal-config-conflict` on contention or a stale revision; `invalid-manifest` on an out-of-range revision.
 */
export async function saveWindowsInitiatorSelection(personalPath: string, expectedRevision: number, choice: WindowsInitiatorChoice | null, beforeCommit?: () => void): Promise<WindowsInitiatorSelection> {
  const checked = storeSchema.safeParse({ schemaVersion: 1, revision: expectedRevision + 1, selection: choice })
  if (!checked.success || !Number.isSafeInteger(expectedRevision)) throw new ManifestError('invalid-manifest', 'invalid Windows SSH initiator selection or revision')
  return await withWindowsManagementLock(personalPath, true, async () => await saveWindowsInitiatorSelectionLocked(personalPath, expectedRevision, checked.data, beforeCommit))
}

async function saveWindowsInitiatorSelectionLocked(personalPath: string, expectedRevision: number, checked: WindowsInitiatorSelection, beforeCommit?: () => void): Promise<WindowsInitiatorSelection> {
  const path = selectionPath(personalPath)
  const files = openWindowsPersonalFiles(personalPath, true)
  try {
    let lease: RegistryAuthorityLease
    try { lease = await RegistryAuthorityLease.acquire(win32.join(files.parent, `${win32.basename(path)}.lock`)) }
    catch (error) {
      if (error instanceof RegistryLeaseContendedError) throw new ManifestError('personal-config-conflict', 'another Host is saving the Windows SSH initiator selection; reload and retry')
      throw error
    }
    try {
      if (readSelection(files, path).revision !== expectedRevision) throw new ManifestError('personal-config-conflict', 'the Windows SSH initiator selection changed; reload and retry')
      beforeCommit?.()
      files.write(path, checked)
      return checked
    } finally { await lease.release() }
  } finally { files.close() }
}
