/**
 * Windows personal-store bootstrap and one-way migration from the legacy
 * default layout.
 *
 * The legacy default put the personal config directly inside the shared
 * `$DSH_HOME/storages` directory, whose upstream-created ACL is inherited and
 * therefore refused by the protected-store contract. The current default is a
 * plugin-owned protected subdirectory; this module moves an existing, still
 * trusted legacy store into it exactly once, under the same cross-Host
 * management lease the store writes already use.
 *
 * Contract:
 * - A missing new store is not an error; the first write initializes it.
 * - An already-committed new personal config always wins; the legacy store is
 *   never consulted again and nothing is overwritten.
 * - A legacy store whose protection cannot be proven, or whose bytes fail the
 *   schemas, is never adopted: the preparation refuses with a stable diagnostic
 *   and leaves every legacy file untouched.
 * - The personal config is written last, so an interrupted migration is
 *   retried on the next refresh without overwriting anything already written.
 * - Only the personal config, its bindings sidecar and the initiator sidecar
 *   move. The credential root and everything derived from it (managed config,
 *   known_hosts, Link include, WSL customer store identities) keep their paths.
 */

import { lstatSync } from 'node:fs'
import { win32 } from 'node:path'
import { ManifestError } from '../manifest.ts'
import { openWindowsPersonalFiles, openWindowsPersonalFilesIfPresent, type WindowsPersonalFiles } from './windows-config-file.ts'
import { loadPersonalConfig } from './config.ts'
import { loadWindowsInitiatorSelection } from './windows-initiator-selection.ts'
import { withWindowsManagementLock } from './windows-management-lock.ts'

export type WindowsPersonalStorePreparation =
  | { readonly state: 'ready'; readonly migrated: boolean }
  | { readonly state: 'refused'; readonly code: 'migration-required' | 'migration-failed'; readonly reason: string; readonly diagnostic: string }

export interface WindowsPersonalStorePreparationOptions {
  readonly personalPath: string | undefined
  readonly legacyPersonalPath: string | undefined
  readonly logger: { debug?(message: string): unknown; warn(message: string): unknown }
}

const ready = (migrated = false): WindowsPersonalStorePreparation => ({ state: 'ready', migrated })

const MIGRATION_REQUIRED_REASON = 'a legacy Windows personal store exists at the previous default location but is not trusted; remove or repair it, or configure an explicit personalPath'
const MIGRATION_FAILED_REASON = 'the legacy Windows personal store could not be migrated safely; the legacy files were left unchanged'

const refuse = (code: 'migration-required' | 'migration-failed', reason: string, diagnostic: string): WindowsPersonalStorePreparation =>
  ({ state: 'refused', code, reason, diagnostic })

/** Whether any legacy store artifact exists by name. This is deliberately a
 * plain existence probe: the legacy directory itself is `storages`, whose
 * inherited ACL the protected-store check refuses, so opening it first would
 * turn "nothing to migrate" into a bogus refusal. */
function legacyArtifactsPresent(legacyPath: string): boolean {
  const candidates = [legacyPath, `${legacyPath}.bindings.json`, `${legacyPath}.initiator.json`]
  for (const candidate of candidates) {
    try {
      lstatSync(candidate)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      // Unreadable metadata: attempt the protected read and let it classify.
      return true
    }
  }
  return false
}

function samePath(left: string, right: string): boolean {
  return win32.resolve(left).toLowerCase() === win32.resolve(right).toLowerCase()
}

/** The one code-side spelling of the Windows default store layout; the
 * shipped default in cordis.patch.yml must move together with this. */
export const WINDOWS_DEFAULT_PERSONAL_STORE_SUFFIX = ['storages', 'multi_root_workspace.remote', 'personal.json'] as const

const sameBytes = (left: Buffer | undefined, right: Buffer | undefined): boolean =>
  left === undefined ? right === undefined : right !== undefined && left.equals(right)

/**
 * Whether `target` is exactly the plugin's new Windows default store derived
 * from the same DSH home as `legacy`. Migration only ever targets the built-in
 * default: an explicitly configured custom `personalPath` is honored and is
 * never initialized or overwritten by migration logic (AC-16).
 */
function isDefaultStoreTarget(target: string, legacy: string): boolean {
  const storages = win32.dirname(win32.resolve(legacy))
  const home = win32.dirname(storages)
  const expected = win32.join(home, win32.basename(storages), ...WINDOWS_DEFAULT_PERSONAL_STORE_SUFFIX.slice(1))
  return samePath(target, expected)
}

const sleep = async (ms: number): Promise<void> => await new Promise(resolve => setTimeout(resolve, ms))

/** Read and validate the legacy artifacts; returns the bytes to copy. */
function readLegacyArtifacts(legacyPath: string): { config?: Buffer; bindings?: Buffer; initiator?: Buffer } {
  const files = openWindowsPersonalFiles(legacyPath)
  try {
    const config = files.readOptionalBytes(legacyPath)
    const bindings = files.readOptionalBytes(`${legacyPath}.bindings.json`)
    const initiator = files.readOptionalBytes(`${legacyPath}.initiator.json`)
    return {
      ...(config === undefined ? {} : { config }),
      ...(bindings === undefined ? {} : { bindings }),
      ...(initiator === undefined ? {} : { initiator }),
    }
  } finally {
    files.close()
  }
}

/** Copy the initiator preference without replacing an existing one: it is an
 * independently editable user choice, so a value already recorded in the
 * target store wins over the legacy copy. */
function copyInitiatorIfAbsent(files: WindowsPersonalFiles, path: string, bytes: Buffer): void {
  try {
    files.writeBytes(path, bytes, false)
  } catch (error) {
    if (error instanceof ManifestError && error.code === 'personal-config-conflict') return
    throw error
  }
}

/** The revision of an already-present bindings sidecar, when readable. */
function sidecarRevision(bytes: Buffer | undefined): number | undefined {
  if (bytes === undefined) return undefined
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as { revision?: unknown }
    return typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision) && parsed.revision >= 0
      ? parsed.revision : undefined
  } catch {
    return undefined
  }
}

/** Copy the bindings sidecar, reconciling an interrupted earlier attempt with
 * the validated legacy snapshot. A stale target sidecar (lower or equal
 * revision) is replaced by the newly validated legacy bytes; a target sidecar
 * newer than the snapshot cannot be combined safely with the legacy config and
 * refuses migration instead of silently dropping bindings. */
function copyBindingsSidecar(files: WindowsPersonalFiles, path: string, bytes: Buffer, legacyRevision: number): void {
  try {
    files.writeBytes(path, bytes, false)
    return
  } catch (error) {
    if (!(error instanceof ManifestError && error.code === 'personal-config-conflict')) throw error
  }
  const existing = files.readOptionalBytes(path)
  if (existing !== undefined && existing.equals(bytes)) return
  const targetRevision = sidecarRevision(existing)
  if (targetRevision === undefined || targetRevision > legacyRevision) {
    throw new ManifestError('personal-config-conflict', 'the target bindings sidecar differs from the validated legacy snapshot; remove it and retry', { diagnostic: 'store-file-untrusted' })
  }
  files.writeBytes(path, bytes, true)
}

/** Copy the config artifact without replacing an existing file; an identical
 * existing file is the idempotent outcome of an interrupted earlier attempt. */
function copyNoReplace(files: WindowsPersonalFiles, path: string, bytes: Buffer): void {
  try {
    files.writeBytes(path, bytes, false)
  } catch (error) {
    if (error instanceof ManifestError && error.code === 'personal-config-conflict') {
      const existing = files.readOptionalBytes(path)
      if (existing !== undefined && existing.equals(bytes)) return
    }
    throw error
  }
}

/** One migration attempt, serialized by the store's cross-Host management lease. */
async function migrateLegacyStore(target: string, legacy: string): Promise<boolean> {
  const artifacts = readLegacyArtifacts(legacy)
  if (artifacts.config === undefined && artifacts.initiator === undefined) return false
  // Validate the complete legacy snapshot before creating anything new. This
  // reads the legacy store again; it is a trusted, protected directory.
  loadPersonalConfig(legacy)
  if (artifacts.initiator !== undefined) loadWindowsInitiatorSelection(legacy)
  // The validation read and the copied bytes must describe the same snapshot;
  // a concurrent legacy change restarts the serialized attempt.
  const rechecked = readLegacyArtifacts(legacy)
  if (!sameBytes(artifacts.config, rechecked.config) || !sameBytes(artifacts.bindings, rechecked.bindings)
    || !sameBytes(artifacts.initiator, rechecked.initiator)) {
    throw new ManifestError('personal-config-conflict', 'the legacy Windows personal store changed during migration; retry')
  }

  const committed = await withWindowsManagementLock(target, true, async () => {
    const files = openWindowsPersonalFiles(target)
    try {
      if (files.readOptional(target) !== undefined) return false
      // Sidecars first, config last: the config file is the commit point.
      if (artifacts.bindings !== undefined) {
        copyBindingsSidecar(files, `${target}.bindings.json`, artifacts.bindings, sidecarRevision(artifacts.bindings) ?? 0)
      }
      if (artifacts.initiator !== undefined) copyInitiatorIfAbsent(files, `${target}.initiator.json`, artifacts.initiator)
      if (artifacts.config !== undefined) copyNoReplace(files, target, artifacts.config)
      return artifacts.config !== undefined
    } finally {
      files.close()
    }
  })
  return committed
}

/**
 * Prepare the Windows personal store before a resolution or a Settings
 * projection: migrate a trusted legacy store exactly once, and report a
 * refusal when a legacy store exists but cannot be trusted or validated.
 * Never creates, adopts, repairs or deletes a directory on its own except the
 * protected new store directory created through the normal write path.
 */
export async function prepareWindowsPersonalStore(options: WindowsPersonalStorePreparationOptions): Promise<WindowsPersonalStorePreparation> {
  if (process.platform !== 'win32') return ready()
  const target = options.personalPath?.trim()
  if (target === undefined || target === '') return ready()
  const legacy = options.legacyPersonalPath?.trim()
  if (legacy === undefined || legacy === '' || samePath(target, legacy)) return ready()
  if (!isDefaultStoreTarget(target, legacy)) return ready()

  // An existing new store, a missing one, or an existing-but-untrusted one is
  // handled by the normal read path; migration only prepares the writable
  // target. Do not mask a new-store protection refusal as a migration one.
  try {
    const present = openWindowsPersonalFilesIfPresent(target)
    if (present !== undefined) {
      try {
        if (present.readOptional(target) !== undefined) return ready()
      } finally {
        present.close()
      }
    }
  } catch {
    return ready()
  }

  if (!legacyArtifactsPresent(legacy)) return ready()

  try {
    // A concurrent Host may hold the management lease for a moment; retry the
    // serialized attempt instead of surfacing a transient migration failure.
    let migrated = false
    for (let attempt = 0; ; attempt += 1) {
      try {
        migrated = await migrateLegacyStore(target, legacy)
        break
      } catch (error) {
        // Only a bare lease contention is transient; a classified conflict
        // carries a store diagnostic and must not be retried blindly.
        const transient = error instanceof ManifestError && error.code === 'personal-config-conflict' && error.diagnostic === undefined
        if (!transient || attempt >= 4) throw error
        await sleep(100 * (attempt + 1))
      }
    }
    if (migrated) options.logger.warn('multi-root remote: migrated the legacy Windows personal store into the plugin-owned store directory')
    return ready(migrated)
  } catch (error) {
    if (error instanceof ManifestError && error.code === 'manifest-untrusted') {
      return refuse('migration-required', MIGRATION_REQUIRED_REASON, error.diagnostic ?? 'store-parent-not-private')
    }
    if (error instanceof ManifestError && error.code === 'invalid-manifest') {
      return refuse('migration-required', MIGRATION_REQUIRED_REASON, 'store-file-untrusted')
    }
    if (error instanceof ManifestError && error.code === 'personal-config-conflict') {
      return refuse('migration-failed', MIGRATION_FAILED_REASON, error.diagnostic ?? 'store-busy')
    }
    return refuse('migration-failed', MIGRATION_FAILED_REASON, error instanceof ManifestError && error.diagnostic !== undefined ? error.diagnostic : 'store-write-failed')
  }
}
