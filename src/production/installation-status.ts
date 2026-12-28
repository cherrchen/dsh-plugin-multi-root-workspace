/**
 * Read-only installation status command (`workspace-folders-status`).
 *
 * This module REPORTS; it never creates, opens, migrates, retires, or
 * unprotects anything. A live supervised launch always takes precedence over
 * disk names — file presence alone can veto but can never select an Authority
 * or prove a registry active or a Native installation clean. The ordinary
 * path inspects only `lstatSync` metadata of the final named entries under
 * the profile home (`throwIfNoEntry: false`): no document or database is
 * opened, nothing is derived from configuration or environment variables,
 * and parent segments are not attested. Every outcome is a fixed status
 * word; no paths or error details are echoed to the operator.
 *
 * The status is diagnostic only: it carries no authorization, performs no
 * patch switch, and changes no protection. Recovery and confirmation stay
 * with the trusted management process.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { lstatSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { isWindowsNetworkOrDevicePath } from '../windows-runner-contract.ts'
import { installedAuthority } from './installed-authority.ts'
import { installerDirectory } from './legacy-source.ts'
import { productionRootContext } from './root-context.ts'

/** The status command name, without the leading slash. */
const STATUS_COMMAND = 'workspace-folders-status'
/** The legacy store documents under `$DSH_HOME/storages/`. */
const DOCUMENTS = ['multi_root_workspace.json', 'multi_root_workspace_remote.json'] as const

interface ProfileContextFacts {
  readonly home?: unknown
}

type Entry = 'absent' | 'ok' | 'invalid'

/** lstat one expected entry without following links; errors are ambiguous. */
function entry(path: string, kind: 'file' | 'directory'): Entry {
  try {
    const stats = lstatSync(path, { throwIfNoEntry: false })
    if (stats === undefined) return 'absent'
    if (stats.isSymbolicLink()) return 'invalid'
    if (kind === 'directory') return stats.isDirectory() ? 'ok' : 'invalid'
    return stats.isFile() && stats.nlink === 1 ? 'ok' : 'invalid'
  } catch {
    return 'invalid'
  }
}

/** Live supervised launch takes precedence over any disk names. */
function managedStatus(startup: NonNullable<ReturnType<typeof installedAuthority>>): string {
  try {
    const host = startup.host
    if (startup.retired || !host || !host.connected || !host.businessReady ||
      startup.policyCurrent?.() !== true) return 'managed-unavailable'
    if (startup.launch.installation?.kind === 'legacy') return 'migration-pending'
    if (startup.launch.supervisedEntry && startup.launch.ticket !== undefined &&
      startup.management?.host.precheck().ok === true) return 'managed-connected'
    return 'activation-required'
  } catch {
    return 'managed-unavailable'
  }
}

/** Ordinary composition with no staged launch: classify the store medium only. */
function diskStatus(ctx: Context): string {
  const root = productionRootContext(ctx)
  try {
    if (root.get('multiRootRegistry') !== undefined) return 'legacy-present'
    const profile = root.get('profileContext' as never) as ProfileContextFacts | undefined
    const home = profile?.home
    if (typeof home !== 'string' || !home.isWellFormed() || home.includes('\0') ||
      !isAbsolute(home) || normalize(home) !== home || isWindowsNetworkOrDevicePath(home) ||
      entry(home, 'directory') !== 'ok') return 'installation-unknown'
    const storage = join(home, 'storages')
    const storages = entry(storage, 'directory')
    if (storages === 'invalid') return 'installation-unknown'
    if (storages === 'absent') return 'initialization-required'
    const journal = entry(installerDirectory(storage), 'directory')
    if (journal === 'invalid') return 'installation-unknown'
    const documents = DOCUMENTS.map(name => entry(join(storage, name), 'file'))
    if (documents.includes('invalid')) return 'installation-unknown'
    if (journal === 'ok') return 'verification-required'
    if (documents.includes('ok')) return 'migration-required'
    return 'initialization-required'
  } catch {
    return 'installation-unknown'
  }
}

/**
 * The current installation status word for this composition. Re-read live
 * state on every call: the supervised startup when one exists, else the
 * profile home's `storages` medium names.
 */
export function installationStatus(ctx: Context): string {
  const startup = installedAuthority(ctx)
  return startup === undefined ? diskStatus(ctx) : managedStatus(startup)
}

/** The operator line for one status word; fixed strings, no paths or errors. */
function statusText(ctx: Context, status: string): string {
  switch (status) {
    case 'managed-connected': {
      const mode = installedAuthority(ctx)?.launch.enhanced === undefined ? 'native' : 'enhanced'
      return `installation-status: managed-connected (${mode});`
        + ' the supervised Host manages this installation — run /workspace-folders list for the effective root state.'
    }
    case 'managed-unavailable':
      return 'installation-status: managed-unavailable; the supervised Host is not currently managing this'
        + ' installation — do not treat protection as ended; verify the original installation and reconnect.'
    case 'migration-pending':
      return 'installation-status: migration-pending; installer verification is pending —'
        + ' the original installer must verify its receipt before retry;'
        + ' the staged claim alone does not prove seal state.'
    case 'activation-required':
      return 'installation-status: activation-required; a private attachment is staged —'
        + ' complete supervised activation before expecting managed behavior.'
    case 'initialization-required':
      return 'installation-status: initialization-required; No legacy documents or journal detected in the'
        + ' default storage. Additional roots unavailable. Use trusted setup to verify a new Store;'
        + ' do not initialize over an existing installation.'
    case 'migration-required':
      return 'installation-status: migration-required; Additional roots unavailable. Retained legacy records'
        + ' require migration — stop, keep old writers excluded, and let the original installer claim'
        + ' the Profile and confirm.'
    case 'verification-required':
      return 'installation-status: verification-required; Additional roots unavailable. An installation'
        + ' journal exists — resume the original installation and verify its seal and supervised'
        + ' activation (presence alone proves neither pending nor completed).'
    case 'legacy-present':
      return 'installation-status: legacy-present; a Registry row exists — protection state is unknown;'
        + ' keep existing controls and use the trusted installer to exclude old writers.'
    default:
      return 'installation-status: installation-unknown; the installation could not be classified safely —'
        + ' do not proceed.'
  }
}

/**
 * Register `workspace-folders-status` where a command registry and the
 * compatibility gate are composed. Blank `rawInput` only: the command takes
 * no arguments, paths, writes, or confirmations.
 */
export function registerInstallationStatus(ctx: Context): void {
  ctx.inject(['multiRootCompat', 'commands'], scope => {
    scope.commands.register({
      name: STATUS_COMMAND,
      recordInput: false,
      description: 'Check additional-root installation and recovery',
      handler: (invocation): CommandResult => {
        if (invocation.rawInput.trim() !== '') {
          return { kind: 'error', text: `installation-status accepts no arguments; run /${STATUS_COMMAND} alone` }
        }
        return { kind: 'success', text: statusText(ctx, installationStatus(ctx)) }
      },
    })
  })
}
