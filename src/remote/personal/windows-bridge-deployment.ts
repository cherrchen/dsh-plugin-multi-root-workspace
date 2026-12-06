/**
 * Host-minted WSL Bridge deployment records (ADR-0056, `feat/win-wsl-init`).
 *
 * A pin is written here only after `initializeWslBridge` produced the strict
 * install receipt for a generation this Host deployed into the selected
 * distribution. The file sits beside the protected personal config and uses
 * the same handle-bound, ACL-checked Windows store primitives, so the record
 * is exactly as hard to forge as the personal config itself: an operator can
 * still override the pin from the trusted profile row, but a compromised
 * guest cannot widen the Host's copy without also owning the Host's profile.
 *
 * Only pins and the exact runtime paths used for the deployment are stored.
 * Neither is a capability: every resolution re-probes the distribution and
 * the pin only names the immutable tree the Bridge launcher must match.
 */
import { win32 } from 'node:path'
import { z } from 'zod'
import { RegistryAuthorityLease, RegistryLeaseContendedError } from '../../registry-lease.ts'
import { ManifestError } from '../manifest.ts'
import { isWslUserDistribution } from '../initiator/identity.ts'
import { openWindowsPersonalFiles, openWindowsPersonalFilesIfPresent, type WindowsPersonalFiles } from './windows-config-file.ts'
import { withWindowsManagementLock } from './windows-management-lock.ts'

const hex32 = z.string().regex(/^[0-9a-f]{32}$/u)
const hex64 = z.string().regex(/^[0-9a-f]{64}$/u)

/** Absolute POSIX path inside the distribution; never a host path or a PATH lookup. */
const linuxPath = (value: string): boolean => {
  if (value.length === 0 || value.length > 4096 || !value.startsWith('/') || value.includes(String.fromCharCode(92))) return false
  const segments = value.split('/')
  if (segments[0] !== '' || segments.length < 2) return false
  return segments.slice(1).every(segment => segment !== '' && segment !== '.' && segment !== '..'
    && !Array.from(segment).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
}

export const wslDeploymentRecordSchema = z.object({
  id: hex32,
  treeSha256: hex64,
  node: z.string().refine(linuxPath),
  ssh: z.string().refine(linuxPath),
}).strict()
export type WslDeploymentRecord = z.infer<typeof wslDeploymentRecordSchema>

const storeSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  deployments: z.record(z.string(), wslDeploymentRecordSchema),
}).strict().refine(value => Object.keys(value.deployments).every(name => isWslUserDistribution(name)), 'invalid distribution')

/** One parsed deployment store; absence is the empty revision-0 record. */
export interface WindowsBridgeDeployments {
  readonly schemaVersion: 1
  readonly revision: number
  readonly deployments: Readonly<Record<string, WslDeploymentRecord>>
}

const EMPTY: WindowsBridgeDeployments = Object.freeze({ schemaVersion: 1 as const, revision: 0, deployments: Object.freeze({}) })

/** The sidecar file a personal config owns for its Host-deployed Bridge generations. */
export const windowsBridgeDeploymentPath = (personalPath: string): string => `${personalPath}.bridges.json`

function readStore(files: WindowsPersonalFiles, path: string): WindowsBridgeDeployments {
  const text = files.readOptional(path)
  if (text === undefined) return EMPTY
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ManifestError('invalid-manifest', 'the WSL Bridge deployment record is malformed')
  }
  const checked = storeSchema.safeParse(parsed)
  if (!checked.success) throw new ManifestError('invalid-manifest', 'the WSL Bridge deployment record is malformed')
  return checked.data
}

/**
 * Read the Host's deployment records for one personal store.
 *
 * A missing protected directory is the explicit "nothing deployed" state, not
 * a refusal: reads never create or adopt a store. An existing but untrusted or
 * damaged record refuses with the classified personal-store error, and the
 * caller must keep the backend closed rather than fall back to profile-only
 * pins.
 * @param personalPath - the personal config path whose sidecar is read.
 * @returns the stored records, or the empty revision-0 record.
 * @throws {ManifestError} `invalid-manifest` or a classified `manifest-untrusted` refusal.
 */
export function loadWindowsBridgeDeployments(personalPath: string): WindowsBridgeDeployments {
  const files = openWindowsPersonalFilesIfPresent(personalPath)
  if (files === undefined) return EMPTY
  try { return readStore(files, windowsBridgeDeploymentPath(personalPath)) } finally { files.close() }
}

/**
 * Record one Host-minted deployment generation, replacing any earlier record
 * for the same distribution. The whole read → merge → write sequence runs
 * under the named Windows management lease, so two Hosts (or two settings
 * calls) cannot interleave revisions.
 * @param personalPath - the personal config path whose sidecar is written.
 * @param distribution - exact user WSL distribution name.
 * @param record - the receipt's pin plus the runtime paths used for the deployment.
 * @returns the persisted deployment store.
 * @throws {ManifestError} on contention (`personal-config-conflict`), an invalid record, or an untrusted store.
 */
export async function saveWindowsBridgeDeployment(
  personalPath: string,
  distribution: string,
  record: WslDeploymentRecord,
): Promise<WindowsBridgeDeployments> {
  if (!isWslUserDistribution(distribution)) throw new ManifestError('invalid-manifest', 'invalid WSL distribution for a Bridge deployment record')
  const checked = wslDeploymentRecordSchema.safeParse(record)
  if (!checked.success) throw new ManifestError('invalid-manifest', 'invalid WSL Bridge deployment record')
  return await withWindowsManagementLock(personalPath, true, async () => {
    const files = openWindowsPersonalFiles(personalPath, true)
    try {
      const path = windowsBridgeDeploymentPath(personalPath)
      let lease: RegistryAuthorityLease
      try {
        lease = await RegistryAuthorityLease.acquire(win32.join(files.parent, `${win32.basename(path)}.lock`))
      } catch (error) {
        if (error instanceof RegistryLeaseContendedError) throw new ManifestError('personal-config-conflict', 'another Host is writing the WSL Bridge deployment record; retry')
        throw error
      }
      try {
        const current = readStore(files, path)
        const next = storeSchema.parse({
          schemaVersion: 1,
          revision: current.revision + 1,
          deployments: { ...current.deployments, [distribution]: checked.data },
        })
        files.write(path, next)
        return next
      } finally { await lease.release() }
    } finally { files.close() }
  })
}

