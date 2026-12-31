/**
 * The user-facing surface: the `/workspace-folders` command, its `/add-dirs`
 * alias for adding a root, and the panel's RPC channel.
 *
 * They share one module because they are one thing — the operator-facing edge
 * over `ctx.multiRootRegistry`. The command serves the text surfaces (the
 * composer, headless diagnostics) and the channel serves the browser panel;
 * both resolve the same canonical workspace root, call the same registry, and
 * report the same `RootValidationCode` values.
 *
 * Both are also the two places a READ happens, so both go through the same
 * revalidation entry point: `registry.refresh()` re-stats every registered
 * directory, re-resolves it against the directory it was granted for, and
 * republishes the scope BEFORE the list is rendered. Listing is therefore
 * enough to notice that a directory disappeared (and enough to bring a
 * restored one back) — which is what the panel's "Retry" button and the
 * command's `list` both promise.
 *
 * Both halves are SOFT: the command registers only where a command registry is
 * composed, and the channel only where a host Connection and web server exist
 * (web), so a headless profile mounts this row with zero effect on the
 * providers.
 *
 * The command's own text is English: a host-side command handler has no active
 * locale to consult (the browser owns locale state). The panel follows the
 * interface language.
 * That split is recorded in the M3 plan and the requirements as a known limit.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/command
 */

import { DEFAULT_MAX_ADDITIONAL_ROOTS, validateRootEdit } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { ManagementView, Id, RootEdit } from '@dsh-plugin-multi-root-workspace/application/ports'
import { changeInstalledRoot, queryInstalledChange, cancelRootChange, type Intent } from './production/managed-change.ts'
import { MANAGED_REMOTE_FILES_ENDPOINTS } from './production/managed-remote-panel.ts'
import { installedAuthority } from './production/installed-authority.ts'
import { readInstalledRoots, rootOriginOf } from './production/root-gate.ts'
import { reconcileManagedWorktrees } from './production/managed-worktree-tracker.ts'
import { sshTarget } from './remote/ssh-location.ts'
import { AuthorityRpcError } from './authority/protocol.ts'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-client-connection'
import { connectionRpcFor } from './compat/connection-rpc.ts'
import { searchAdditionalRoot } from './files-search.ts'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { effectiveRootAccess } from './contract.ts'
import { RemoteAdmissionError } from './remote/contract.ts'
import { REMOTE_FILES_AUTHORIZATION_WAIT, REMOTE_FILES_DOWNLOAD_CANCEL, REMOTE_FILES_DOWNLOAD_NEXT, REMOTE_FILES_DOWNLOAD_START, REMOTE_FILES_FAILURES, REMOTE_FILES_LIST, REMOTE_FILES_READ, REMOTE_FILES_SEARCH, REMOTE_FILE_DOWNLOAD_TRANSPORT, REMOTE_FILE_PREVIEW_TRANSPORT, REMOTE_FILES_SEARCH_TRANSPORT, RemoteFilesError, remoteFilesAuthorizationRequest, remoteFilesDownloadCancelRequest, remoteFilesDownloadCancelResult, remoteFilesDownloadChunk, remoteFilesDownloadNextRequest, remoteFilesDownloadStartRequest, remoteFilesDownloadStartResult, remoteFilesListRequest, remoteFilesListing, remoteFilesReadContent, remoteFilesReadRequest, remoteFilesSearchRequest, remoteFilesSearchResult } from './remote/files-contract.ts'
import { remoteFilesAuthorization } from './remote/files-authorization.ts'
import { environmentDigest, ManifestError, type RemoteEnvironment } from './remote/manifest.ts'
import { CredentialError } from './remote/personal/credentials.ts'
import { loadPersonalConfig, type PersonalEnvironment } from './remote/personal/config.ts'
import { RemoteOperationError } from './remote/personal/operations.ts'
import { SshEnvironmentError } from './remote/ssh-environment.ts'
import {
  parseRemoteRequest,
  REMOTE_ENDPOINTS,
  type RemoteCapabilitiesView,
  type RemoteEndpointView,
  type RemoteTransferView,
  type RemotesView,
} from './remote/panel-contract.ts'
import { parseSshCall, parseSshSettingsCall, SSH_SETTINGS_CHANNEL, type SshSettingsView, SSH_ENDPOINTS, type SshEndpoint, sshInitiatorSelectRequestSchema, sshInitiatorInitializeRequestSchema } from './remote/personal-contract.ts'
import { handlePersonalEndpoint } from './remote/personal-endpoints.ts'
import { initializeWindowsWslBridge, selectWindowsInitiator, windowsInitiatorView } from './remote/initiator/settings.ts'
import { prepareWindowsPersonalStore } from './remote/personal/windows-store-migration.ts'
import { HelperInstallError } from './remote/personal/helper-error.ts'
import { captureSshProfile, inspectSshProfile } from './compat/ssh-profile.ts'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
// Type-only: loads the `workspaceRegistry` Context augmentation this module's
// optional lookup is typed against (the service itself stays a sibling lookup).
import type {} from '@deepseek-ai/dsh-workspace'
import {
  PANEL_CHANNEL,
  SKILLS_ENDPOINTS,
  WORKTREE_ENDPOINTS,
  parsePanelCall,
  parseWorktreeCall,
  skillsRequestSchema,
  type PanelCall,
  type RevealedView,
  type RootEntryView,
  type RootView,
  type RootsView,
  type WorktreeCleanupView,
  type WorktreeRootView,
} from './contract.ts'
import type {} from './skills.ts'
import type {} from './worktrees.ts'
import { WorktreeError } from './worktrees/errors.ts'
import type { MultiRootRegistry } from './registry.ts'
import { effectiveDirectory } from './compat/session-directory.ts'
import { persistedSessionExists } from './compat/session-existence.ts'
import {
  availableRoots,
  canonicalRoot,
  entryRootRef,
  primaryKey,
  RootValidationError,
  resolveRootRef,
  type RootAccess,
  type RootValidationCode,
  type RootRef,
  type RootStatus,
} from './roots.ts'
import {
  applyIsolateConfig,
  isolateReport,
  remediationSteps,
  type ApplyReport,
  type IsolateReport,
} from './profile-isolation.ts'
import { validateRootSlashCommand } from './production/command-adapter.ts'

/** Services this row needs before it may activate. */
export const inject = ['commands', 'sandboxPolicy', 'multiRootRegistry']

/** The command name, without the leading slash. */
export const COMMAND_NAME = 'workspace-folders'

/** The shortcut for `/workspace-folders add`, without the leading slash. */
const ADD_COMMAND_NAME = 'add-dirs'
const unknownSubcommand = `unknown subcommand; try /${COMMAND_NAME} help`
const nativeHint = '[list|add <absolute path> [--inherit|--read-only|--read-write]|remove <ref>|revoke <ref>|access <ref> <level>|alias-id <ref> <id>|skills <ref> on|off|restore <ref>|cancel <plan>|help]'

/** One parsed command line. */
export interface FoldersCommand {
  /** The subcommand; `list` when the line named none. */
  readonly verb: 'list' | 'add' | 'remove' | 'revoke' | 'alias' | 'alias-id' | 'skills' | 'access' | 'reveal' | 'sort' | 'restore' | 'confirm' | 'cancel' | 'isolate-profiles' | 'help'
  /** Everything after the verb, verbatim (paths may contain spaces). */
  readonly rest: string
}

/**
 * Parse the text that follows `/workspace-folders`.
 * @param rawInput - the verbatim `rawInput` of the command invocation.
 * @returns the subcommand and its remaining text.
 * @throws {RootValidationError} `invalid-ref` for an unknown subcommand.
 */
export function parseFoldersCommand(rawInput: string): FoldersCommand {
  const trimmed = rawInput.trim()
  if (trimmed === '') return { verb: 'list', rest: '' }
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  const verb = match?.[1] ?? ''
  const rest = (match?.[2] ?? '').trim()
  switch (verb) {
    case 'list':
    case 'add':
    case 'remove':
    case 'revoke':
    case 'alias':
    case 'alias-id':
    case 'skills':
    case 'access':
    case 'reveal':
    case 'sort':
    case 'restore':
    case 'confirm':
    case 'cancel':
    case 'isolate-profiles':
    case 'help':
      return { verb, rest }
    default:
      throw new RootValidationError('invalid-ref', unknownSubcommand)
  }
}

/** Strip one layer of matching quotes from an operator-supplied path. */
function unquote(text: string): string {
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return text.slice(1, -1)
  }
  return text
}

/**
 * Render the roots report the command returns. Additional roots are numbered
 * from 1, which is the numbering every other subcommand accepts; the workspace
 * root is never numbered because it cannot be removed.
 * @param primaryRoot - the canonical workspace root.
 * @param statuses - the registry's status list.
 * @param unavailable - the store failure, when the registry could not read it.
 * @returns the report text.
 */
export function renderRootsReport(
  primaryRoot: string,
  statuses: readonly RootStatus[],
  unavailable?: string,
  limit?: number,
  mode?: SandboxMode,
): string {
  return renderReport(primaryRoot, statuses, unavailable, limit, mode, true)
}

function renderReport(
  primaryRoot: string, statuses: readonly RootStatus[], unavailable: string | undefined,
  limit: number | undefined, mode: SandboxMode | undefined, executionAvailable: boolean,
): string {
  const lines = [`Workspace root (primary; access follows the current sandbox mode): ${primaryRoot}`]
  if (unavailable !== undefined) {
    lines.push('Root registry unavailable: check installation status and recovery controls. If another DSH process owns the registry, close it before retrying.')
    return lines.join('\n')
  }
  if (statuses.length === 0) {
    lines.push(executionAvailable
      ? `No additional roots. Add one with /${COMMAND_NAME} add <absolute path>.`
      : 'No additional roots. Additional-root execution is unavailable.')
    return lines.join('\n')
  }
  for (const [index, status] of statuses.entries()) {
    const alias = status.alias === undefined ? '' : ` [${status.alias}]`
    const state = status.state === 'available' ? '' : ` (${status.state}: ${status.detail ?? 'unavailable'})`
    lines.push(`  ${index + 1} ${status.path}${alias} (${status.access})${state}${typeof status.aliasId === 'string' ? ` Skills: ${status.skillsEnabled === true ? 'on' : 'off'} /${status.aliasId}:` : ''}`)
  }
  const withheld = statuses.length - availableRoots(statuses).length
  if (executionAvailable && withheld > 0) {
    lines.push(
      `${withheld} root(s) are registered but not writable right now;`
      + ` restore the directory and run /${COMMAND_NAME} list, or remove the entry.`,
    )
  }
  if (limit !== undefined) {
    lines.push(`${statuses.length} of ${limit} additional roots.`)
    if (statuses.length > limit) {
      lines.push(
        `Warning: the store exceeds the configured limit of ${limit};`
        + (executionAvailable ? ' every stored root stays granted, only new adds are refused.' : ' registered roots are shown for inspection only.'),
      )
    }
  }
  // "Writable" is mode-relative under the three-state contract (B9): an
  // `inherit` root is writable only when the session is not read-only, while
  // a fixed `read-write` root stays writable under every mode.
  if (!executionAvailable) lines.push('Registered access only. Additional-root execution is unavailable.')
  const writable = statuses.filter(status => executionAvailable && status.state === 'available'
    && status.access !== 'read-only'
    && (mode !== 'read-only' || status.access === 'read-write')).length
  lines.push(`Writable additional roots${mode === undefined ? '' : ' under the current mode'}: ${writable} of ${statuses.length}.`)
  return lines.join('\n')
}

/** The command-row config: the canonical DSH home `isolate-profiles` inspects. */
export interface CommandConfig {
  /** `$DSH_HOME` as the host resolved it — an absolute path, or the verb fails. */
  readonly dshHome?: string
}

/**
 * Register the command and, where a host Connection exists, the panel channel.
 * @param ctx - the host context carrying `commands`, `sandboxPolicy`, and the registry.
 * @param config - the row's config; `dshHome` feeds `isolate-profiles` only.
 */
export function apply(ctx: Context, config: CommandConfig = {}): void {
  const startup = installedAuthority(ctx)
  const native = startup?.launch.supervisedEntry
  const remoteFiles = native ? startup.management?.remoteFiles : undefined
  if (!native) captureSshProfile(ctx)
  ctx.commands.register({
    name: COMMAND_NAME,
    ...(native ? { recordInput: false } : {}),
    description: native ? 'Manage workspace roots through the supervised Host' : 'List, add, remove, alias, or reveal the additional workspace roots of this session, or isolate DSH profile imports',
    input: { hint: native ? nativeHint : '[list|add [path] [--inherit|--read-only|--read-write]|remove <n|path>|alias <n|path> [name]|alias-id <n|path> <id>|skills <n|path> on|off|access <n|path> <level>|reveal <n|path>|isolate-profiles [--apply]|help]' },
    handler: async invocation => await runCommand(ctx, invocation, config),
  })
  ctx.commands.register({
    name: ADD_COMMAND_NAME,
    ...(native ? { recordInput: false } : {}),
    description: `Add an additional workspace root (alias for /${COMMAND_NAME} add)`,
    input: { hint: native ? '<absolute path> [--inherit|--read-only|--read-write]' : '[absolute path] [--inherit|--read-only|--read-write]' },
    handler: async invocation => await runCommand(ctx, {
      ...invocation,
      rawInput: `add ${invocation.rawInput}`,
    }, config),
  })
  if (!native) installTuiSettingsSection(ctx)

  // Soft: a profile without the browser host half (headless, sdk) simply has no
  // panel to serve, and the registry is unaffected.
  //
  // Both services are required so the channel lives exactly as long as the
  // consumer fiber. The compatibility adapter binds the RPC getter to that
  // fiber even when Cordis traces service getters through the provider context.
  ctx.inject(['connection', 'webServer'], (connectionCtx) => {
    const connection = connectionCtx.get('connection')
    if (connection === undefined) {
      ctx.logger.warn('multi-root: connection resolved without the service; the panel channel is not mounted')
      return
    }
    const rpc = connectionRpcFor(connectionCtx, connection)
    const disposePanel = rpc.handle(PANEL_CHANNEL, async (endpoint, payload, signal) => {
      // Bind the channel to its mounting Host. A retired channel cannot use
      // its replacement's panel or fall through to the compatibility Registry.
      if (native && (endpoint === 'remotes' || (MANAGED_REMOTE_FILES_ENDPOINTS as readonly string[]).includes(endpoint))) {
        if (remoteFiles && installedAuthority(ctx) === startup && !startup.retired &&
          startup.management?.remoteFiles === remoteFiles) {
          return await remoteFiles.dispatch(endpoint, payload, signal)
        }
        const { message, retryable } = REMOTE_FILES_FAILURES['provider-unavailable']
        return { ok: false, error: { code: 'provider-unavailable', message, details: { retryable } } }
      }
      return await dispatchPanelRequest(ctx, endpoint, payload, signal)
    })
    if (native) return () => { void disposePanel() }
    const disposeSettings = rpc.handle(SSH_SETTINGS_CHANNEL, async (endpoint, payload) =>
      await dispatchPanelRequest(ctx, endpoint, payload, undefined, true))
    return () => { void disposeSettings(); void disposePanel() }
  })
}

/**
 * Contribute the plugin's settings owner to a TUI host when one is composed.
 *
 * The TUI owns the settings screen and reads plugin sections from
 * `tuiSettingsSections`; a headless/Web/Desktop composition never mounts that
 * service, so this soft injection has no effect there. The title states the
 * production activation limit (Native only, restart required for mode changes)
 * so the TUI surface cannot imply an Enhanced entry that does not exist.
 */
function installTuiSettingsSection(ctx: Context): void {
  ctx.inject(['tuiSettingsSections'], (scope: Context) => {
    const service = scope.get('tuiSettingsSections') as unknown as {
      register?: (section: unknown) => (() => void)
    } | undefined
    if (typeof service?.register !== 'function') return
    try {
      return service.register({
        ns: 'multi-root-skills',
        title: 'Multi-root Workspace - Native (restart required for mode changes)',
        descriptions: { zh: '多根工作区 - Native（模式变更需要重启）' },
        fields: [{
          path: ['enabled'],
          label: 'Additional-root Skills',
          descriptions: { zh: '附加根 Skills' },
          kind: 'boolean',
        }, {
          path: ['preferEnhanced'],
          label: 'Prefer Enhanced (restart required)',
          descriptions: { zh: '期望使用 Enhanced（需要重启）' },
          hint: 'Changing this preference requires restarting the DSH host.',
          hintDescriptions: { zh: '更改此偏好需要重启 DSH Host。' },
          kind: 'boolean',
        }],
      })
    } catch (error) {
      ctx.logger.warn(`multi-root: TUI settings section registration failed: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
  })
}

/** Execute one `/workspace-folders` invocation. */
async function runCommand(ctx: Context, invocation: CommandInvocation, config: CommandConfig): Promise<CommandResult> {
  let parsed: FoldersCommand
  try {
    const managed = installedAuthority(ctx)
    if (managed?.launch.supervisedEntry && managed.management?.lookupApproved) {
      const lookup = /^receipt\s+([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u.exec(invocation.rawInput.trim())
      if (lookup) {
        const session = invocation.agent.session
        const ref = rootOriginOf(ctx, session.id)
        if (!ref.ok || ctx.get('sessions')?.get(session.id) !== session) return { kind: 'error', text: 'session-not-found' }
        const result = await queryInstalledChange(ctx, ref.value, lookup[1] as Id, invocation.signal)
        return result.ok ? { kind: 'success', text: `Request ${result.value.request} committed at revision ${result.value.rev}.` }
          : { kind: 'error', text: `${result.error.code} ${lookup[1]}` }
      }
    }
    parsed = parseFoldersCommand(invocation.rawInput)
    if (installedAuthority(ctx)?.launch.supervisedEntry) return await nativeCommand(ctx, invocation, parsed)
  } catch (error: unknown) {
    return { kind: 'error', text: failureText(error) }
  }
  if (parsed.verb === 'help') return { kind: 'success', text: helpText() }
  if (parsed.verb === 'isolate-profiles') {
    try {
      if (parsed.rest !== '' && parsed.rest !== '--apply') {
        throw new RootValidationError(
          'invalid-ref',
          'isolate-profiles accepts only --apply or nothing',
        )
      }
      const home = isolateHome(config)
      const report = parsed.rest === '--apply' ? applyIsolateConfig(home) : isolateReport(home)
      return { kind: 'success', text: renderIsolateReport(report) }
    } catch (error: unknown) {
      return { kind: 'error', text: failureText(error, parsed.verb) }
    }
  }
  try {
    const primaryRoot = invocation.agent.session.header?.cwd
    if (typeof primaryRoot !== 'string' || !isAbsolute(primaryRoot)) {
      return { kind: 'error', text: failureText(new RootValidationError('session-not-found', 'the session has no absolute original cwd'), parsed.verb) }
    }
    const policy = ctx.sandboxPolicy.resolve({ session: invocation.agent.session })
    // Every Registry call below acts on the Session origin: upstream's policy root
    // follows the effective working directory and is not a key (ADR-0012).
    const registry = ctx.multiRootRegistry
    switch (parsed.verb) {
      case 'list': {
        if (installedAuthority(ctx)) {
          const session = invocation.agent.session
          if (ctx.get('sessions')?.get(session.id) !== session) throw new RootValidationError('session-not-found', 'the command session is stale')
          const view = await rootsViewOf(ctx, registry, primaryRoot, { endpoint: 'list', sessionId: session.id }, invocation.signal)
          return { kind: 'success', text: renderReport(view.primaryRoot, view.roots.map(row => ({
            ...row, id: row.id as RootStatus['id'],
          })), view.unavailable, view.limit, policy.mode, false) }
        }
        const reportText = await report(registry, primaryRoot, policy.mode)
        await ctx.get('multiRootWorktrees')?.describeRoots(primaryRoot)
        return { kind: 'success', text: reportText }
      }
      case 'add': {
        const { text: rest, access } = splitAddAccess(parsed.rest)
        const typed = unquote(rest)
        const path = typed === '' ? await pickRootPath(ctx, invocation.signal) : typed
        if (path === undefined) {
          return {
            kind: 'error',
            text: `/${COMMAND_NAME}: no directory was selected; pass an absolute path or use the Workspace Folders panel`,
          }
        }
        const validated = validateRootSlashCommand({
          kind: 'add',
          path,
          ...(access === undefined ? {} : { access }),
        })
        const resolvedPath = validated?.kind === 'add' ? validated.candidate as unknown as string : path
        const resolvedAccess = validated?.kind === 'add'
          ? (access === undefined ? undefined : validated.access)
          : access
        await registry.add(primaryRoot, {
          path: resolvedPath,
          ...(resolvedAccess === undefined ? {} : { access: resolvedAccess }),
        })
        return { kind: 'success', text: await report(registry, primaryRoot, policy.mode) }
      }
      case 'remove':
      case 'revoke': {
        const { status, ref } = await targetOf(registry, primaryRoot, parsed.rest)
        validateRootSlashCommand({ kind: 'remove', member: status.id })
        await registry.removeAt(primaryRoot, ref)
        return { kind: 'success', text: await report(registry, primaryRoot, policy.mode) }
      }
      case 'sort': {
        const { text: reference, rest } = splitReference(parsed.rest)
        const { ref } = await targetOf(registry, primaryRoot, reference)
        const beforeMatch = /^(?:before\s+)?([\s\S]+)$/.exec(rest)
        const beforeText = beforeMatch?.[1]?.trim() ?? ''
        let beforeRef: RootRef | undefined
        if (beforeText !== '') {
          const before = await targetOf(registry, primaryRoot, beforeText)
          beforeRef = before.ref
        }
        await registry.move(primaryRoot, ref, beforeRef)
        return { kind: 'success', text: await report(registry, primaryRoot, policy.mode) }
      }
      case 'restore':
      case 'confirm':
      case 'cancel': {
        const reference = parsed.rest.trim()
        if (reference === '') {
          return { kind: 'error', text: `/${COMMAND_NAME}: missing: ${parsed.verb} requires a plan or selection reference` }
        }
        if (parsed.verb === 'cancel') {
          return { kind: 'error', text: `/${COMMAND_NAME}: not-found: no matching pending workspace-folder plan` }
        }
        return {
          kind: 'error',
          text: `/${COMMAND_NAME}: confirmation-required: ${parsed.verb} requires a trusted local Host confirmation`,
        }
      }
      case 'alias': {
        const { text: reference, rest: alias } = splitReference(parsed.rest)
        const { status, ref } = await targetOf(registry, primaryRoot, reference)
        const aliasText = alias === '' ? '' : unquote(alias)
        const validated = validateRootSlashCommand({ kind: 'alias', member: status.id, alias: aliasText })
        const resolvedAlias = validated?.kind === 'edit' && validated.edit.kind === 'alias'
          ? validated.edit.alias
          : aliasText
        await registry.setAlias(primaryRoot, ref, resolvedAlias === '' ? undefined : resolvedAlias)
        return { kind: 'success', text: await report(registry, primaryRoot, policy.mode) }
      }
      case 'alias-id': {
        const { text: reference, rest: value } = splitReference(parsed.rest)
        const { status, ref } = await targetOf(registry, primaryRoot, reference)
        const aliasId = unquote(value)
        const validated = validateRootSlashCommand({ kind: 'alias-id', member: status.id, aliasId })
        const resolvedAliasId = validated?.kind === 'edit' && validated.edit.kind === 'alias-id'
          ? validated.edit.aliasId
          : aliasId
        await registry.setAliasId(primaryRoot, ref, resolvedAliasId)
        return { kind: 'success', text: await report(registry, primaryRoot, policy.mode) }
      }
      case 'skills': {
        const { text: reference, rest: value } = splitReference(parsed.rest)
        const { status, ref } = await targetOf(registry, primaryRoot, reference)
        if (value !== 'on' && value !== 'off') throw new RootValidationError('invalid-ref', 'skills requires on or off')
        const validated = validateRootSlashCommand({
          kind: 'skills',
          member: status.id,
          skillsEnabled: value === 'on',
        })
        const resolvedSkills = validated?.kind === 'edit' && validated.edit.kind === 'skills'
          ? validated.edit.skillsEnabled
          : value === 'on'
        await registry.setSkillsEnabled(primaryRoot, ref, resolvedSkills)
        return { kind: 'success', text: await report(registry, primaryRoot, policy.mode) }
      }
      case 'access': {
        const { text: reference, rest: level } = splitReference(parsed.rest)
        const access = parseAccessLevel(level)
        const { status, ref } = await targetOf(registry, primaryRoot, reference)
        const validated = validateRootSlashCommand({ kind: 'access', member: status.id, access })
        const resolvedAccess = validated?.kind === 'access' ? validated.access : access
        await registry.setAccess(primaryRoot, ref, resolvedAccess)
        return { kind: 'success', text: await report(registry, primaryRoot, policy.mode) }
      }
      case 'reveal': {
        const { status: target } = await targetOf(registry, primaryRoot, parsed.rest)
        validateRootSlashCommand({ kind: 'reveal', member: target.id })
        await revealRoot(ctx, target.path)
        return { kind: 'success', text: `revealed ${target.path}` }
      }
    }
  } catch (error: unknown) {
    return { kind: 'error', text: failureText(error, parsed.verb) }
  }
}

/**
 * The current report for one primary root, after re-checking every registered
 * directory. The refresh is what makes the report describe the present rather
 * than the moment the process started.
 */
async function report(registry: MultiRootRegistry, primaryRoot: string, mode?: SandboxMode): Promise<string> {
  const statuses = await registry.refresh(primaryRoot)
  return renderRootsReport(canonicalRoot(primaryRoot), statuses, registry.unavailable, registry.limit, mode)
}

// Only local Registry protocol codes and domain validation codes are public.
// RPC code and message fields can both contain arbitrary peer text.
const validationHints = {
  'not-absolute': 'pass an absolute directory path',
  missing: 'check that the directory exists',
  'not-a-directory': 'select a directory',
  'equals-primary': 'choose a directory other than the primary root',
  'primary-overlap': 'choose a directory outside the primary root',
  duplicate: 'duplicate root',
  nested: 'choose a non-overlapping directory',
  'invalid-alias': 'check the display alias',
  'invalid-alias-id': 'choose a unique kebab-case alias ID',
  'not-found': 'run /workspace-folders list and check the root reference',
  'invalid-ref': 'check the arguments with /workspace-folders help',
  'ambiguous-target': 'use the root number shown by /workspace-folders list',
  'storage-unavailable': 'use the trusted installation status and recovery controls; preserve legacy data',
  'registry-contended': 'close the other DSH process, then retry',
  'root-limit-reached': 'remove a root before adding another',
  'config-invalid': 'check the root registry configuration',
  'reveal-unavailable': 'open the directory manually',
  'session-not-found': 'use a live session with an absolute original cwd',
  'session-not-live': 'return to the live session',
  'unsupported-path': 'choose a supported local directory',
  'root-unavailable': 'restore the original directory and refresh the list',
  'search-unavailable': 'check search availability',
  'protected-path': 'choose a directory outside protected locations',
  'protected-boundary-unknown': 'verify protected locations before retrying',
  'revive-target-changed': 'verify the original directory before restoring access',
} satisfies Record<RootValidationCode, string>

const commandHints = {
  ...validationHints,
  'authority-disconnected': 'registry request result is unknown; resynchronize before another mutation',
  'authority-cancelled': 'registry connection cancelled',
  'authority-unavailable': 'check the registry connection',
  'authority-config-mismatch': 'check the registry configuration across Hosts',
  'authority-busy': 'registry is busy; request was not submitted',
  'worktree/not-available': 'the registry peer does not support worktrees',
  'registry-error': 'check registry status before another change',
}

/** Omit peer prose. Only ordinary commands add fixed troubleshooting hints. */
function failureText(error: unknown, ordinaryVerb?: FoldersCommand['verb']): string {
  const candidate = error instanceof RootValidationError || error instanceof AuthorityRpcError ? error.code : undefined
  const code = typeof candidate === 'string' && Object.hasOwn(commandHints, candidate)
    ? candidate as keyof typeof commandHints : ordinaryVerb ? 'registry-error' : 'authority-unavailable'
  const prefix = `/${COMMAND_NAME}: ${code}`
  if (!ordinaryVerb) {
    return code === 'invalid-ref' && error instanceof RootValidationError && error.message === unknownSubcommand
      ? `${prefix}: ${unknownSubcommand}` : prefix
  }
  if (ordinaryVerb === 'isolate-profiles') {
    if (code === 'invalid-ref') return `${prefix}: isolate-profiles accepts only --apply or nothing`
    if (code === 'config-invalid') return `${prefix}: configure dshHome as an absolute path`
  }
  if (code === 'invalid-ref' && ordinaryVerb === 'access') return `${prefix}: use a root reference and inherit, read-only, or read-write`
  if (code === 'invalid-ref' && ordinaryVerb === 'skills') return `${prefix}: use a root reference and on or off`
  return `${prefix}: ${commandHints[code]}`
}

/**
 * The DSH home `isolate-profiles` inspects — the row config's `dshHome`,
 * an absolute path. Missing or invalid is a verb failure, not a guess: the
 * home is the protected root the deny writer scans, and a wrong guess would
 * either read the wrong tree or pretend a home was checked when none was.
 */
function isolateHome(config: CommandConfig): string {
  const home = config.dshHome
  if (typeof home !== 'string' || !isAbsolute(home)) {
    throw new RootValidationError(
      'config-invalid',
      'isolate-profiles requires an absolute dshHome path',
    )
  }
  return home
}

/**
 * Render the `isolate-profiles` report: one line per confirmed profile, the
 * whole-home scan counts, then — on `--apply` — the per-profile action and
 * the remediation steps. An incomplete scan is always called out, because an
 * uninspectable entry is not evidence the home is clean.
 */
function renderIsolateReport(report: IsolateReport | ApplyReport): string {
  const lines: string[] = [
    `/${COMMAND_NAME} isolate-profiles — pnpm import isolation for the DSH home`,
    `DSH home: ${report.home}`,
  ]
  if (report.profiles.length === 0) {
    lines.push('No confirmed profiles under profiles/ (a profile is a directory whose package.json has dsh.profile as an object).')
  }
  for (const profile of report.profiles) {
    const yaml = profile.yaml
    const state = yaml.state === 'copy'
      ? 'packageImportMethod: copy — isolated on the next install'
      : yaml.state === 'absent'
        ? 'packageImportMethod is unset — pnpm defaults to hardlinks'
        : yaml.state === 'conflict'
          ? `conflict: ${yaml.detail ?? 'needs a manual fix'}`
          : `unreadable: ${yaml.detail ?? 'cannot be read'}`
    lines.push(`  ${profile.name}: ${state}`)
  }
  if (report.nonProfileEntries.length > 0) {
    lines.push(`${report.nonProfileEntries.length} entr(ies) under profiles/ are not confirmed profiles and were left untouched:`)
    for (const entry of report.nonProfileEntries) lines.push(`    ${entry}`)
  }
  const scan = report.scan
  lines.push(`Home scan: scanned ${scan.directories} dirs/${scan.files} files, ${scan.multiLinkTotal} multi-link files, ${scan.uninspectableTotal} uninspectable`)
  for (const path of scan.multiLinkPaths) lines.push(`    multi-link: ${path}`)
  if (scan.multiLinkTotal > scan.multiLinkPaths.length) {
    lines.push(`    … and ${scan.multiLinkTotal - scan.multiLinkPaths.length} more multi-link file(s)`)
  }
  for (const entry of scan.uninspectable) lines.push(`    uninspectable: ${entry.path} (${entry.reason})`)
  if (report.scan.uninspectableTotal > scan.uninspectable.length) {
    lines.push(`    … and ${scan.uninspectableTotal - scan.uninspectable.length} more uninspectable entr(ies)`)
  }
  if (report.incomplete) {
    lines.push(`INCOMPLETE: ${scan.uninspectableTotal} entr(ies) could not be inspected — this report must not be read as clean.`)
  }
  const stuck = report.profiles.filter(profile =>
    profile.yaml.state === 'unreadable' || (profile.yaml.state === 'conflict'))
  if (stuck.length > 0) {
    lines.push('Profiles listed as conflict/unreadable are refused by --apply: fix or remove their pnpm-workspace.yaml by hand, then re-run.')
  }
  if ('actions' in report) {
    lines.push('Apply results:')
    for (const action of (report as ApplyReport).actions) {
      lines.push(`  ${action.name}: ${action.action}${action.detail === undefined ? '' : ` — ${action.detail}`}`)
    }
    lines.push(...remediationSteps(report))
  } else {
    lines.push(`This was a read-only check; run /${COMMAND_NAME} isolate-profiles --apply to write packageImportMethod: copy into every fixable profile.`)
    lines.push('A configured profile still needs its dependencies reinstalled to become copies — the check reports, --apply configures, the reinstall is yours.')
  }
  return lines.join('\n')
}

/** The command's own help text. */
function helpText(): string {
  return [
    `/${COMMAND_NAME} — additional workspace roots of this session`,
    `  /${COMMAND_NAME} list`,
    `  /${COMMAND_NAME} add [absolute path] [--inherit|--read-only|--read-write]   (no path opens the directory picker when one is composed)`,
    `  /${ADD_COMMAND_NAME} [absolute path] [--inherit|--read-only|--read-write]   (alias for /${COMMAND_NAME} add)`,
    `  /${COMMAND_NAME} remove <n|path>`,
    `  /${COMMAND_NAME} revoke <n|path>`,
    `  /${COMMAND_NAME} alias <n|path> [name]  (no name clears the alias)`,
    `  /${COMMAND_NAME} alias-id <n|path> <kebab-case>`,
    `  /${COMMAND_NAME} skills <n|path> on|off`,
    `  /${COMMAND_NAME} access <n|path> inherit|read-only|read-write`,
    `  /${COMMAND_NAME} sort <n|path> [before <n|path>]`,
    `  /${COMMAND_NAME} restore <selection>`,
    `  /${COMMAND_NAME} reveal <n|path>`,
    `  /${COMMAND_NAME} confirm <plan>`,
    `  /${COMMAND_NAME} cancel <plan>`,
    `  /${COMMAND_NAME} isolate-profiles [--apply]   (report or set packageImportMethod: copy for every profile under $DSH_HOME)`,
    'Roots are canonicalized before they are stored: `~` expands, and a duplicate, a nested directory,',
    "or this session's own workspace root is rejected.",
    'Access levels: `inherit` follows the session mode; `read-only` refuses writes under every mode;',
    '`read-write` stays writable even in a read-only session.',
    '`isolate-profiles` exists because a Windows deny ACE applies to the file object, not one hardlink name:',
    'profiles whose dependencies are hardlinked into the pnpm store make `$DSH_HOME` unsafe to deny;',
    'the check scans the whole home (links > 1, uninspectable entries) and --apply rewrites the yaml atomically,',
    'but the existing hardlinks are replaced only by the reinstall the report prints.',
  ].join('\n')
}

/**
 * Split `add`'s argument into the path text and the access flag. Either flag
 * is accepted as the first or the last token, so a path containing the flag
 * spelling (quoted or unquoted) is never mistaken for the flag.
 *
 * The access is TRI-STATE on purpose: it stays `undefined` when the operator
 * named no level. `registry.add` revives a withheld record with its stored
 * access unless a level is given explicitly, so forwarding a default here
 * would silently change the registration's authority.
 */
function splitAddAccess(text: string): { text: string; access: RootAccess | undefined } {
  const trimmed = text.trim()
  for (const access of ['read-only', 'read-write', 'inherit'] as const) {
    const flag = `--${access}`
    if (trimmed === flag) return { text: '', access }
    if (trimmed.startsWith(`${flag} `) || trimmed.startsWith(`${flag}\t`)) {
      return { text: trimmed.slice(flag.length).trim(), access }
    }
    if (new RegExp(`\\s${flag}$`).test(trimmed)) {
      return { text: trimmed.slice(0, -flag.length).trim(), access }
    }
  }
  return { text: trimmed, access: undefined }
}

/** Parse the access level an `access` subcommand must end with. */
function parseAccessLevel(text: string): RootAccess {
  const trimmed = text.trim()
  if (trimmed === 'read-only' || trimmed === 'read-write' || trimmed === 'inherit') return trimmed
  throw new RootValidationError('invalid-ref', `the access level must be inherit, read-only, or read-write, got "${trimmed || 'nothing'}"`)
}

/**
 * Split `alias`'s argument into a reference and the alias text.
 *
 * The reference is the first whitespace-delimited token, except when it opens
 * with a quote: a quoted path may contain spaces, so the whole quoted span is
 * the reference and the remainder is the alias.
 */
function splitReference(text: string): { text: string; rest: string } {
  const trimmed = text.trim()
  if (trimmed === '') throw new RootValidationError('invalid-ref', 'a root reference is required')
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0] ?? ''
    const end = trimmed.indexOf(quote, 1)
    if (end > 0) return { text: trimmed.slice(0, end + 1), rest: trimmed.slice(end + 1).trim() }
  }
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  return { text: match?.[1] ?? '', rest: (match?.[2] ?? '').trim() }
}

/**
 * Resolve an operator reference — a 1-based number, a path, or an id — to the
 * registered root it names.
 * @param registry - the registry to read.
 * @param primaryRoot - the workspace root the registrations belong to.
 * @param text - the operator's text.
 * @returns the matched status, after re-checking the registered directories.
 * @throws {RootValidationError} `invalid-ref` for empty text, `not-found` when nothing matches.
 */
async function targetOf(
  registry: MultiRootRegistry,
  primaryRoot: string,
  text: string,
): Promise<{ readonly status: RootStatus; readonly ref: RootRef }> {
  const trimmed = text.trim()
  if (trimmed === '') throw new RootValidationError('invalid-ref', 'a root reference is required')
  // A reference must name a root that exists RIGHT NOW: an ordinal points at a
  // position, and a path is resolved against the current canonical spelling.
  return resolveReference(await registry.refresh(primaryRoot), trimmed)
}

function resolveReference(statuses: readonly RootStatus[], trimmed: string): { status: RootStatus; ref: RootRef } {
  let status: RootStatus
  if (/^\d+$/.test(trimmed)) {
    const ordinal = Number(trimmed)
    status = resolveRootRef(statuses, { kind: 'ordinal', ordinal })
    return { status, ref: entryRootRef(status, ordinal) }
  }
  const asPath = unquote(trimmed)
  if (asPath === '~' || asPath.startsWith('~') || asPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(asPath)) {
    status = resolveRootRef(statuses, { kind: 'path', path: asPath })
  } else {
    status = resolveRootRef(statuses, { kind: 'id', id: trimmed })
  }
  const ordinal = statuses.indexOf(status) + 1
  return { status, ref: entryRootRef(status, ordinal) }
}

/**
 * Derive the primary root a panel request may act on.
 *
 * The browser names a live session; the host looks that session up and uses
 * its immutable cwd. There is no client-supplied path and no deployment-default
 * fallback: a panel call without a real host session has no workspace to
 * manage. Property access would demand an injected `sessions` dependency this
 * row does not name, so the lookup stays an explicit sibling `get` (the same
 * pattern as `directoryPicker` / `subprocess`).
 *
 * @param ctx - the host context that may carry `sessions`.
 * @param sessionId - the id the panel sent; already required by the wire schema.
 * @returns the session's cwd spelling, verbatim — the Registry key.
 * @throws {RootValidationError} `session-not-found` when the service is absent,
 *   the id does not name a live session, or that session has no cwd.
 */
export function resolvePanelPrimaryRoot(ctx: Context, sessionId: string): string {
  const session = ctx.get('sessions')?.get(sessionId as SessionId)
  const cwd = session?.header.cwd
  // The Registry key is the upstream spelling verbatim — never re-resolved
  // (ADR-0028 / MRW-01): a symlinked session and its realpath target are
  // different identities with different record sets.
  if (session === undefined || cwd === undefined || cwd === '' || !isAbsolute(cwd)) {
    throw new RootValidationError('session-not-found', `session "${sessionId}" is not an active host session`, {
      reference: sessionId,
    })
  }
  return cwd
}

/**
 * Whether the panel's resolver would now name a primary root for the session —
 * the exact live-and-usable-cwd predicate, re-run so a resume that landed
 * between a rejection and its classification is recognized instead of
 * duplicating the cwd rule.
 */
function panelSessionResolvable(ctx: Context, sessionId: string): boolean {
  try {
    resolvePanelPrimaryRoot(ctx, sessionId)
    return true
  } catch {
    return false
  }
}

/**
 * Whether the sessions store names no live session for `sessionId` — or
 * cannot even answer, in which case "not live" stays unproven and the
 * caller keeps the code the flow already had.
 */
function liveSessionAbsent(ctx: Context, sessionId: string): boolean {
  try {
    return ctx.get('sessions')?.get(sessionId as SessionId) === undefined
  } catch {
    return false
  }
}

/** Project one status into the panel's view. */
function toRootView(status: RootStatus, index: number): RootView {
  return {
    ordinal: index + 1,
    id: status.id,
    path: status.path,
    ...(typeof status.aliasId === 'string' ? { aliasId: status.aliasId } : {}),
    skillsEnabled: status.skillsEnabled === true,
    ...(status.alias === undefined ? {} : { alias: status.alias }),
    addedAt: status.addedAt,
    state: status.state,
    access: status.access,
    ...(status.detail === undefined ? {} : { detail: status.detail }),
  }
}

/**
 * Resolve the display name of the primary root from the host's workspace
 * registry — the title the operator set in the workspace browser, falling back
 * to nothing (the panel then shows the path's basename).
 *
 * The registry is an optional sibling service, read through the explicit
 * lookup like `sessions`/`subprocess`: property access would demand an
 * injected dependency this row does not name. Membership wins over cwd, which
 * mirrors the host's own session→workspace resolution.
 */
async function primaryNameOf(ctx: Context, primaryRoot: string, request: PanelCall): Promise<string | undefined> {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return undefined
  try {
    const sessionId = request.sessionId
    if (sessionId !== undefined && sessionId !== '') {
      const member = registry.list().find(workspace => workspace.sessionIds.includes(sessionId as SessionId))
      if (member !== undefined) return member.title
    }
    const resolved = await registry.resolveByPath(primaryRoot)
    return resolved?.title
  } catch (error: unknown) {
    // A name is decoration, never a reason to fail the endpoint: an unreadable
    // registry leaves the panel on the basename fallback.
    ctx.logger.warn('multi-root: workspace title lookup failed; the panel falls back to the path basename', error)
    return undefined
  }
}

function managementStatuses(view: ManagementView): RootStatus[] {
  const statuses: RootStatus[] = []
  for (const row of view.rows) {
    const { member, path, addedAt, aliasId, storedAlias, skillsEnabled } = row
    if (!isAbsolute(path)) throw new RootValidationError('storage-unavailable', 'invalid management path')
    statuses.push({
      id: member.id as unknown as RootStatus['id'], path, addedAt, skillsEnabled, access: member.access,
      state: member.state === 'withheld' ? 'invalid' : member.state,
      ...(member.reason === undefined ? {} : { detail: member.reason }),
      ...(aliasId === undefined ? {} : { aliasId }),
      ...(storedAlias === undefined ? {} : { alias: storedAlias }),
    })
  }
  return statuses
}

function addIntent(statuses: readonly RootStatus[], path: string, access?: RootAccess): Intent {
  const validated = validateRootSlashCommand({ kind: 'add', path, ...(access ? { access } : {}) })
  if (validated?.kind !== 'add') throw new RootValidationError('invalid-ref', 'an absolute candidate is required')
  const candidate = validated.candidate as unknown as string
  const previous = statuses.find(row => row.path === canonicalRoot(candidate))
  return { kind: 'add', path: candidate, access: access ?? previous?.access ?? 'inherit' }
}

function managedSkillEdit(id: RootStatus['id'], field: 'alias-id' | 'skills', value: string | boolean): Intent {
  const validated = field === 'alias-id' && typeof value === 'string'
    ? validateRootSlashCommand({ kind: 'alias-id', member: id, aliasId: value })
    : field === 'skills' && typeof value === 'boolean'
      ? validateRootSlashCommand({ kind: 'skills', member: id, skillsEnabled: value })
      : undefined
  if (validated?.kind === 'edit' && validated.edit.kind === field && validated.edit.member === (id as unknown as Id)) {
    const edit = validateRootEdit(validated.edit)
    if (edit.ok) return edit.value as Extract<RootEdit, { kind: 'alias-id' | 'skills' }>
  }
  throw new RootValidationError('invalid-ref', 'invalid Skills metadata')
}

async function nativeRequest(
  ctx: Context, sessionId: string, signal: AbortSignal,
  select: (statuses: readonly RootStatus[]) => Intent | undefined,
  surface: 'panel' | 'command' = 'command',
): Promise<ConnectionRpcResult<RootsView>> {
  const reject = (code: string, correlation?: string) => ({
    ok: false as const, error: { code, message: 'Workspace management request refused.', details: correlation ? { correlation } : {} },
  })
  const startup = installedAuthority(ctx)
  const controller = startup?.management
  if (!controller || startup?.retired || !controller.host.precheck().ok) return reject('authority-unavailable')
  const ref = rootOriginOf(ctx, sessionId)
  if (!ref.ok) {
    if (surface === 'panel' && liveSessionAbsent(ctx, sessionId) &&
      await persistedSessionExists(ctx, sessionId, signal)) return reject('session-not-live')
    return reject('session-not-found')
  }
  const initial = await readInstalledRoots(ctx, ref.value, { signal, deadlineMonoMs: performance.now() + 5000 }, 'management')
  if (!initial.ok) return reject(initial.error.code)
  let committed: string | undefined
  const intent = select(managementStatuses(initial.value))
  if (intent) {
    if (!controller.confirm) return reject('confirmation-required')
    const submitted = await changeInstalledRoot(ctx, controller.host, ref.value, initial.value, intent, controller.confirm, signal)
    if (!submitted.ok) return reject(submitted.error.code, submitted.error.correlation)
    committed = submitted.value.request
  }
  const invalidated = () => {
    if (signal.aborted) return 'cancelled'
    const current = rootOriginOf(ctx, sessionId)
    if (!current.ok || current.value.hostRun !== ref.value.hostRun || current.value.epoch !== ref.value.epoch) {
      return 'session-not-found'
    }
    if (!startup || startup.retired || installedAuthority(ctx) !== startup ||
      startup.management !== controller || !controller.host.precheck().ok) return 'authority-unavailable'
    return undefined
  }
  try {
    let refusal = invalidated()
    if (!refusal) {
      const value = await rootsViewOf(ctx, undefined, initial.value.key.primarySpelling, { endpoint: 'list', sessionId }, signal)
      refusal = invalidated()
      if (!refusal) return { ok: true, value }
    }
    if (!committed) return reject(refusal)
  } catch (error) {
    if (!committed) throw error
  }
  return { ok: false, error: { code: 'storage-unavailable', message: 'Change committed. Refresh before any further changes.',
    details: { committed: true, correlation: committed } } }
}

async function nativeCommand(ctx: Context, invocation: CommandInvocation, parsed: FoldersCommand): Promise<CommandResult> {
  if (parsed.verb === 'help') {
    const lookup = installedAuthority(ctx)?.management?.lookupApproved ? `\n/${COMMAND_NAME} receipt <request>` : ''
    return { kind: 'success', text: `/${COMMAND_NAME} ${nativeHint}${lookup}\nChanges require Host confirmation.` }
  }
  const session = invocation.agent.session
  const reject = (code: string) => ({ kind: 'error' as const, text: `/${COMMAND_NAME}: ${code}` })
  if (ctx.get('sessions')?.get(session.id) !== session) return reject('session-not-found')
  if (parsed.verb === 'cancel') {
    const origin = rootOriginOf(ctx, session.id)
    return origin.ok && cancelRootChange(ctx, origin.value, parsed.rest)
      ? { kind: 'success', text: 'Cancellation requested.' } : reject('not-found')
  }
  if (parsed.verb === 'confirm') return reject('confirmation-required')
  const response = await nativeRequest(ctx, session.id, invocation.signal, statuses => {
    if (parsed.verb === 'list') return undefined
    if (parsed.verb === 'add') {
      const { text, access } = splitAddAccess(parsed.rest)
      return addIntent(statuses, unquote(text), access)
    }
    if (parsed.verb === 'alias-id' || parsed.verb === 'skills') {
      const { text, rest } = splitReference(parsed.rest)
      const { status } = resolveReference(statuses, text)
      if (parsed.verb === 'alias-id') return managedSkillEdit(status.id, 'alias-id', unquote(rest))
      if (rest !== 'on' && rest !== 'off') throw new RootValidationError('invalid-ref', 'skills requires on or off')
      return managedSkillEdit(status.id, 'skills', rest === 'on')
    }
    if (parsed.verb === 'restore') return { kind: 'restore', member: resolveReference(statuses, parsed.rest).status.id as unknown as Id }
    if (parsed.verb === 'remove' || parsed.verb === 'revoke' || parsed.verb === 'access') {
      const { text, rest } = parsed.verb === 'access' ? splitReference(parsed.rest) : { text: parsed.rest, rest: '' }
      const member = resolveReference(statuses, text).status.id as unknown as Id
      return parsed.verb === 'access' ? { kind: 'access', member, access: parseAccessLevel(rest) } : { kind: parsed.verb, member }
    }
    throw new RootValidationError('invalid-ref', 'unsupported managed command')
  })
  if (!response.ok) {
    const { code, details } = response.error
    if (details && 'committed' in details && details.committed === true && 'correlation' in details) {
      return reject('Change committed. Refresh before retrying. Request ' + String(details.correlation))
    }
    return reject(details && 'correlation' in details && typeof details.correlation === 'string' ? code + ' ' + details.correlation : code)
  }
  const view = response.value
  const mode = installedAuthority(ctx)?.launch.enhanced ? 'Enhanced' : 'Native'
  const lines = [`Workspace root: ${view.primaryRoot}`]
  if (!view.roots.length) lines.push(`No additional roots. Use /${COMMAND_NAME} add <absolute path>.`)
  for (const row of view.roots) {
    lines.push(`  ${row.ordinal} ${row.path} (${row.access}, ${row.state}) — ${row.effectiveAccess === 'read-write' ? mode + ' write available' : mode + ' write unavailable'}; Skills preference: ${row.skillsEnabled === true ? 'on' : 'off'}, alias-id: ${row.aliasId ?? '-'}`)
  }
  lines.push(`${view.count} of ${view.limit} additional roots. ${mode} write checks the parent path and permissions for each file.`)
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * Build the panel's view of one primary root, after re-checking every
 * registered directory — the panel's read path is the same revalidation the
 * command uses, so "the list the operator sees" is always the list the scope
 * currently enforces.
 */
async function rootsViewOf(ctx: Context, registry: MultiRootRegistry | undefined, primaryRoot: string, request: PanelCall, signal?: AbortSignal, detectWorktree = request.endpoint === 'list'): Promise<RootsView> {
  const managed = installedAuthority(ctx)
  const origin = managed ? rootOriginOf(ctx, request.sessionId) : undefined
  if (origin && !origin.ok) throw new RootValidationError('session-not-found', 'the management session is stale')
  if (!managed && !registry) throw new RootValidationError('storage-unavailable', 'no registry')
  const statuses: RootStatus[] = managed ? [] : [...await registry!.refresh(primaryRoot)]
  const unavailable = managed ? undefined : registry?.unavailable
  const primaryName = await primaryNameOf(ctx, primaryRoot, request)
  const session = ctx.get('sessions')?.get(request.sessionId as SessionId)
  if (session === undefined) throw new RootValidationError('session-not-found', 'the panel session closed during the request')
  const scope = ctx.get('multiRootScope')
  // On the installed Host the legacy worktree service is never consulted;
  // durable sidecar reconciliation runs through the private snapshot port.
  let worktreeInfo: { badges: ReadonlyMap<string, WorktreeRootView>; cleanupCount: number } | undefined =
    managed ? undefined : await ctx.get('multiRootWorktrees')?.describeRoots(primaryRoot, detectWorktree)
  const currentGrants = new Set<string>()
  if (origin?.ok) {
    // Prune the durable worktree sidecar against the Owner's serialized
    // view BEFORE the projection read below, so the list never displays a
    // view taken before the prune's own queue turn. A sidecar failure can
    // never fail this list.
    const projector = detectWorktree
      ? await reconcileManagedWorktrees(ctx, origin.value, {
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000,
      }).catch(() => undefined)
      : undefined
    const result = await readInstalledRoots(ctx, origin.value, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000,
    }, 'management')
    if (!result.ok || result.value.key.primarySpelling !== primaryRoot) {
      throw new RootValidationError('storage-unavailable', 'the management projection is unavailable')
    }
    // The projector badges only while the final view is exactly the consumed
    // one — a changed view means no badges.
    const projected = projector?.(result.value)
    if (projected !== undefined) worktreeInfo = projected
    for (const row of result.value.rows) if (row.restoreRequired === false) currentGrants.add(row.member.id)
    statuses.push(...managementStatuses(result.value))
  }
  // Read both Host-derived values after the final asynchronous projection.
  const effectiveCwd = effectiveDirectory(ctx, session)
  const policy = ctx.sandboxPolicy.resolve({ session })
  const nativeWrite = managed?.management?.canOfferWrite(request.sessionId) === true
  return {
    primaryRoot: canonicalRoot(primaryRoot),
    ...(primaryName === undefined ? {} : { primaryName }),
    ...(effectiveCwd === undefined ? {} : { effectiveCwd }),
    mode: policy.mode,
    cappedTools: scope?.toolCaps() ?? [],
    toolAccessInvalid: scope?.toolAccessInvalid ?? false,
    roots: statuses.map((status, index) => {
      const badge = worktreeInfo?.badges.get(status.id)
      return {
        ...toRootView(status, index),
        effectiveAccess: status.state !== 'available' ? 'unavailable'
          : !managed ? effectiveRootAccess(status.access, policy.mode)
            : nativeWrite && currentGrants.has(status.id) && status.access === 'read-write' ? 'read-write' : 'unavailable',
        ...(badge === undefined ? {} : { worktree: badge }),
      }
    }),
    limit: managed?.limit ?? registry?.limit ?? DEFAULT_MAX_ADDITIONAL_ROOTS,
    count: statuses.length,
    ...(unavailable === undefined ? {} : { unavailable }),
    primaryState: primaryStateOf(primaryRoot),
    ...(worktreeInfo === undefined ? {} : { worktreeCleanupCount: worktreeInfo.cleanupCount }),
  }
}

/**
 * The host's own fact about the primary directory: present, missing, or
 * inaccessible. Not derived from an additional root, and never a substitute
 * for the Registry's authority state (ADR-0039 §6.7).
 */
function primaryStateOf(primaryRoot: string): 'present' | 'missing' | 'inaccessible' {
  try {
    return statSync(primaryRoot).isDirectory() ? 'present' : 'missing'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'inaccessible'
  }
}

/**
 * The effective capabilities of one deployment entry: declared actions and
 * pairings, narrowed by the session mode and the two tools' caps. A withheld,
 * revoked, or unregistered endpoint can do nothing at all.
 */
function remoteCapabilitiesOf(
  state: RemoteEndpointView['state'],
  actions: readonly ('read' | 'write' | 'exec')[],
  transfers: readonly RemoteTransferView[],
  mode: SandboxMode,
  cappedTools: readonly string[],
): RemoteCapabilitiesView {
  const usable = state === 'registered'
  const readOnly = mode === 'read-only'
  const imports = transfers.filter(transfer => transfer.direction === 'import')
  const exports = transfers.filter(transfer => transfer.direction === 'export')
  return {
    read: usable && actions.includes('read'),
    write: usable && !readOnly && actions.includes('write'),
    exec: usable && !readOnly && actions.includes('exec') && !cappedTools.includes('remote_bash'),
    // Receiving always writes the remote root; sending reads it. A send whose
    // only peers are local stays legal in a read-only session (the local
    // destination is what the local sink will re-authorize).
    receive: usable && !readOnly && actions.includes('write') && imports.length > 0 && !cappedTools.includes('remote_copy'),
    send: usable && actions.includes('read') && exports.length > 0
      && (!readOnly || exports.every(transfer => transfer.environmentId === 'local')),
  }
}

/**
 * The row's connection target: a personal environment knows its exact
 * `user@host:port`; a deployment manifest carries an account and an SSH host
 * alias but no port, so it stays `user@host`.
 * @param environment - the manifest environment the binding names.
 * @param personal - the personal environment, when the custody mode is personal.
 * @returns the display target prefix for the binding path.
 */
export function remoteTargetOf(
  environment: Pick<RemoteEnvironment, 'account' | 'connection'>,
  personal?: Pick<PersonalEnvironment, 'endpoint'> | undefined,
): string {
  if (personal !== undefined) return sshTarget(personal.endpoint.user, personal.endpoint.hostname, personal.endpoint.port)
  return sshTarget(environment.account, environment.connection.host)
}

/**
 * Explicit worktree cleanup: each id must be a tracked B mapping, and the
 * Registry owner re-verifies `rootId + path + addedAt` before anything is
 * deleted. The answer carries the refreshed roots view, so the panel never
 * needs a second round trip after a cleanup.
 */
async function cleanupWorktreeRoots(ctx: Context, sessionId: string, rootIds: readonly string[], signal?: AbortSignal): Promise<WorktreeCleanupView> {
  const worktrees = ctx.get('multiRootWorktrees')
  if (worktrees === undefined) throw new WorktreeError('worktree/not-available', 'worktree root suggestions are not mounted in this composition')
  const result = await worktrees.cleanup(sessionId, rootIds)
  const primaryRoot = resolvePanelPrimaryRoot(ctx, sessionId)
  const roots = await rootsViewOf(ctx, ctx.multiRootRegistry, primaryRoot, { endpoint: 'list', sessionId }, signal, false)
  return { removed: result.removed, skipped: result.skipped, roots }
}

/**
 * Build the panel's remote section without creating a connection: the live
 * control-plane state, the deployment entries for this session's primary root,
 * and each entry's registered state. Only `addRemote` connects.
 */
async function remotesViewOf(
  ctx: Context,
  registry: MultiRootRegistry,
  primaryRoot: string,
  sessionId: string,
): Promise<RemotesView> {
  const session = ctx.get('sessions')?.get(sessionId as SessionId)
  if (session === undefined) throw new RootValidationError('session-not-found', 'the panel session closed during the request')
  const mode = ctx.sandboxPolicy.resolve({ session }).mode
  const status = registry.remoteStatus
  const base = {
    primaryRoot: canonicalRoot(primaryRoot), mode, custodyMode: registry.remoteMode, status,
    ...(registry.remoteEnabled && registry.remoteMode === 'personal' ? { dependencies: inspectSshProfile(ctx).view } : {}),
  }
  // Availability is checked BEFORE the async list, but the manifest itself
  // is re-read AFTER it: a rebind landing during remoteList would otherwise
  // mint browse tokens against bindings the live manifest no longer holds.
  if (registry.remoteManifest === undefined || status.state !== 'ready') {
    return { ...base, endpoints: [] }
  }
  const key = primaryKey(primaryRoot)
  const snapshot = await registry.remoteList(primaryRoot).catch((error: unknown) => {
    // Keep a stable refusal code the panel already localizes; wrap only an
    // unexpected failure.
    if (error instanceof RemoteAdmissionError) throw error
    throw new RemoteAdmissionError('remote-unavailable', error instanceof Error ? error.message : String(error))
  })
  // The snapshot and the manifest must describe the same moment: a manifest
  // rebind landing after remoteList makes any minted token stale, so nothing
  // in this view is browsable.
  const manifest = registry.remoteManifest
  const browsable = manifest !== undefined && snapshot.manifestDigest === registry.remoteManifestDigest
    ? registry.remoteFilesService : undefined
  if (manifest === undefined) {
    return { ...base, endpoints: [] }
  }
  // Personal environments keep the resolved user@host:port in their own
  // config; the converted manifest only carries the managed alias. Read it
  // after remoteList refreshed the file, and fall back to the manifest's
  // account@host if the environment moved away.
  const personalPath = registry.remoteMode === 'personal' ? registry.remotePersonalPath : undefined
  let personal: ReturnType<typeof loadPersonalConfig> | undefined
  if (personalPath !== undefined) {
    try { personal = loadPersonalConfig(personalPath) } catch { personal = undefined }
  }
  const capped = ctx.get('multiRootScope')?.toolCaps() ?? []
  const endpoints = manifest.bindings
    .filter(binding => primaryKey(binding.primary) === key)
    .map((binding): RemoteEndpointView => {
      const environment = manifest.environments.find(entry => entry.environmentId === binding.environmentId)!
      const personalEnvironment = personal?.environments.find(entry => entry.environmentId === binding.environmentId)
      const grant = snapshot.grants.find(entry => entry.environmentId === binding.environmentId && entry.rootId === binding.rootId)
      const state = grant?.state ?? 'unregistered'
      const transfers: RemoteTransferView[] = (binding.transfers ?? []).map(transfer => ({
        direction: transfer.direction, environmentId: transfer.peer.environmentId, rootId: transfer.peer.rootId,
      }))
      const capabilities = remoteCapabilitiesOf(state, binding.actions, transfers, mode, capped)
      const browseTargetMatches = grant !== undefined && (
        grant.verifiedTarget.kind === 'path'
          ? grant.verifiedTarget.value === grant.displayPath && grant.displayPath === binding.path
          : environment.transport === 'helper'
      )
      const browseAuthorization = browsable !== undefined
        && state === 'registered' && grant !== undefined && capabilities.read
        && browseTargetMatches
        && browsable.supports(binding.environmentId, binding)
        ? remoteFilesAuthorization(snapshot.epoch, grant.grantId ?? grant.addedAt, grant.bindingDigest, environmentDigest(environment))
        : undefined
      return {
        environmentId: binding.environmentId,
        rootId: binding.rootId,
        path: binding.path,
        platform: environment.platform,
        ...(environment.displayName === undefined ? {} : { displayName: environment.displayName }),
        target: remoteTargetOf(environment, personalEnvironment),
        state,
        actions: [...new Set(binding.actions)],
        transfers,
        capabilities,
        ...(browseAuthorization === undefined ? {} : { browseAuthorization }),
        // Preview discovery hint only (ADR-0053): the live flag + opt-in are
        // re-checked inside the read admission — this field just tells the
        // client a preview-capable row MAY open. An absent/old host omits it.
        ...(browseAuthorization !== undefined && browsable?.supportsPreview(binding.environmentId, binding) === true
          ? { preview: REMOTE_FILE_PREVIEW_TRANSPORT } : {}),
        // Search discovery hint only (ADR-0054): like preview, the flag and
        // the `fileSearch` opt-in are re-checked inside every search
        // admission — this field just lets the client show the search seat.
        ...(browseAuthorization !== undefined && browsable?.supportsSearch(binding.environmentId, binding) === true
          ? { search: REMOTE_FILES_SEARCH_TRANSPORT } : {}),
        // Download discovery hint only (ADR-0054 P4): the flag and the
        // `fileDownload` opt-in are re-checked inside every transfer's
        // admissions — this field just lets the client draw the menu row.
        ...(browseAuthorization !== undefined && browsable?.supportsDownload(binding.environmentId, binding) === true
          ? { download: REMOTE_FILE_DOWNLOAD_TRANSPORT } : {}),
        ...(state === 'unregistered' ? { reason: 'remote-unregistered' }
          : state === 'withheld' ? { reason: 'remote-withheld' }
          : state === 'revoked' ? { reason: 'remote-revoked' } : {}),
      }
    })
  return { ...base, endpoints }
}

function panelParseFailure(endpoint: string, payload: unknown, message: string): ConnectionRpcResult<never> {
  // Reject authority injection before resolving a session. Never echo the supplied fields.
  if (endpoint === 'list' && payload !== null && typeof payload === 'object'
    && (('sessionId' in payload && payload.sessionId === '')
      || ['primaryRoot', 'store', 'storePath', 'effectiveCwd', 'hostRun', 'origin'].some(key => Object.hasOwn(payload, key)))) {
    return { ok: false, error: { code: 'invalid-arguments', message: 'Invalid list authority arguments.', details: {} } }
  }
  return { ok: false, error: { code: 'panel/bad-request', message, details: {} } }
}

/**
 * Serve one panel endpoint.
 *
 * The payload is validated before anything acts on it: it arrived from a
 * browser, and the host is the side that must not be surprised by a shape it
 * did not expect (see `contract.ts`, which owns the schema both halves share).
 * Invalid list authority inputs use invalid-arguments (ACC-HOST-001).
 * Other malformed requests retain panel/bad-request.
 */
async function dispatchPanelRequest(
  ctx: Context,
  endpoint: string,
  payload: unknown,
  signal?: AbortSignal,
  sshSettings = false,
): Promise<ConnectionRpcResult<unknown>> {
  let panelSessionId: string | undefined
  try {
    if (!sshSettings && (SKILLS_ENDPOINTS as readonly string[]).includes(endpoint)) {
      const parsedSkills = skillsRequestSchema.safeParse(payload)
      if (!parsedSkills.success) return { ok: false, error: { code: 'panel/bad-request', message: 'invalid Skills request', details: {} } }
      const request = parsedSkills.data
      if ((endpoint === 'skillsPreview' && request.name === undefined) || (endpoint === 'skillsChanges' && request.generation === undefined)) return { ok: false, error: { code: 'panel/bad-request', message: 'missing Skills request field', details: {} } }
      const startup = installedAuthority(ctx)
      const skills = startup?.launch.supervisedEntry ? startup.management?.skills : ctx.get('multiRootSkills')
      if (skills === undefined) throw new Error('multi-root skills: service is unavailable')
      if (startup?.launch.supervisedEntry) panelSessionId = request.sessionId
      const value = endpoint === 'skillsList' ? await skills.listSession(request.sessionId, signal)
        : endpoint === 'skillsPreview' ? await skills.previewSession(request.sessionId, request.name ?? '', signal)
        : await skills.changes(request.sessionId, request.generation ?? -1, signal)
      return { ok: true, value }
    }
    if (installedAuthority(ctx)?.launch.supervisedEntry) {
      // Supervised Worktree calls never fall back to the historical service.
      if ((WORKTREE_ENDPOINTS as readonly string[]).includes(endpoint)) {
        const parsedWorktree = parseWorktreeCall(endpoint, payload)
        if (!parsedWorktree.ok) {
          return { ok: false, error: { code: 'panel/bad-request', message: parsedWorktree.message, details: {} } }
        }
        const call = parsedWorktree.value
        panelSessionId = call.sessionId
        const bridge = installedAuthority(ctx)?.management?.worktrees
        if (call.endpoint === 'worktreePromptResolve' && call.action === 'add' && bridge !== undefined) {
          return await bridge.add(call.sessionId, call.promptIds ?? [], call.accesses ?? [], signal)
        }
        if (call.endpoint === 'worktreeRootsCleanup' && bridge !== undefined) {
          const answered = await bridge.cleanup(call.sessionId, call.rootIds ?? [], signal)
          if (!answered.ok) return answered
          // correlation, signal and current stay inside this process —
          // they never reach the wire.
          const { removed, skipped, correlation, signal: requestSignal, current } = answered.value
          // The refreshed roots view rides the same request and the
          // request's own bound signal: the managed list prunes the durable
          // mapping of every removed member.
          let refreshed: Awaited<ReturnType<typeof nativeRequest>> | undefined
          if (current()) {
            try {
              refreshed = await nativeRequest(ctx, call.sessionId, requestSignal, () => undefined, 'panel')
            } catch {
              refreshed = undefined
            }
          }
          if (refreshed === undefined || !refreshed.ok || !current()) {
            if (removed.length !== 0) {
              return {
                ok: false,
                error: {
                  code: 'storage-unavailable',
                  message: 'Change committed. Refresh before any further changes.',
                  details: { committed: true, ...(correlation === undefined ? {} : { correlation }) },
                },
              }
            }
            if (refreshed !== undefined && !refreshed.ok) return refreshed
            // The session was replaced mid-request: never deliver a list
            // that no longer belongs to the caller.
            return {
              ok: false,
              error: {
                code: 'worktree/session-stale',
                message: 'Worktree change was not confirmed. Check the original receipt before retrying.',
                details: {},
              },
            }
          }
          return { ok: true, value: { removed, skipped, roots: refreshed.value } }
        }
        if (bridge === undefined) {
          throw new WorktreeError('worktree/not-available', 'worktree root suggestions are not mounted in this composition')
        }
        switch (call.endpoint) {
          case 'worktreePrompt': return { ok: true, value: await bridge.prompt(call.sessionId, signal, call.fresh === true) }
          case 'worktreePromptSeen': return { ok: true, value: await bridge.seen(call.sessionId, call.promptIds ?? [], signal) }
          case 'worktreePromptReset': return { ok: true, value: await bridge.reset(call.sessionId, signal) }
          case 'worktreePromptWait': return { ok: true, value: await bridge.wait(call.sessionId, call.seenViewRevision, signal) }
          case 'worktreePromptResolve': return { ok: true, value: await bridge.resolve(call, signal) }
          default: throw new WorktreeError('worktree/not-available', 'worktree operation unavailable')
        }
      }
      const parsed = parsePanelCall(endpoint, payload)
      if (!parsed.ok) return panelParseFailure(endpoint, payload, parsed.message)
      const call = parsed.value
      panelSessionId = call.sessionId
      const result = await nativeRequest(ctx, call.sessionId, signal ?? AbortSignal.timeout(30_000), statuses => {
        if (call.endpoint === 'list') return undefined
        if (call.endpoint === 'add' && call.path && call.alias === undefined) return addIntent(statuses, call.path, call.access)
        if (call.endpoint === 'setAliasId' || call.endpoint === 'setSkillsEnabled') {
          const alias = call.endpoint === 'setAliasId'
          const value = alias ? call.aliasId : call.skillsEnabled
          const other = alias ? call.skillsEnabled : call.aliasId
          if (other !== undefined || (alias ? typeof value !== 'string' : typeof value !== 'boolean')) {
            throw new RootValidationError('invalid-ref', 'invalid Skills metadata')
          }
          const status = resolveRootRef(statuses, requireEntry(call))
          return managedSkillEdit(status.id, alias ? 'alias-id' : 'skills', value as string | boolean)
        }
        if (call.endpoint === 'remove' || call.endpoint === 'setAccess') {
          const status = resolveRootRef(statuses, requireEntry(call))
          if (call.endpoint === 'remove') return { kind: 'remove', member: status.id as unknown as Id }
          if (call.access) return { kind: 'access', member: status.id as unknown as Id, access: call.access }
        }
        throw new RootValidationError('invalid-ref', 'unsupported managed operation')
      }, 'panel')
      return result
    }
    if (sshSettings) {
      const registry = ctx.multiRootRegistry
      if (endpoint === 'status' && payload !== null && typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).length === 0) {
        await registry.refreshRemotePersonal()
        // The Host refresh only migrates while the remote plane is enabled;
        // the Settings projection must also prepare the store with the switch
        // off (it reads the initiator sidecar regardless).
        const preparation = process.platform === 'win32' && registry.remoteMode === 'personal'
          ? await prepareWindowsPersonalStore({
            personalPath: registry.remotePersonalPath,
            legacyPersonalPath: registry.remoteLegacyPersonalPath,
            logger: ctx.logger,
          })
          : { state: 'ready' as const, migrated: false }
        const installed = process.platform === 'win32' ? await registry.windowsWslDistributions() : []
        const projected = windowsInitiatorView(registry, installed)
        const initiator = projected !== undefined && preparation.state === 'refused' && projected.selectionError === undefined
          ? { ...projected, selectionError: { code: preparation.code, message: preparation.reason, diagnostic: preparation.diagnostic } }
          : projected
        const value: SshSettingsView = {
          custodyMode: registry.remoteMode,
          status: registry.remoteStatus,
          ...(initiator === undefined ? {} : { initiator }),
          // The settings write may settle before the remote plane applies its
          // switch. Dependency inspection is read-only and independent of it.
          ...(registry.remoteMode === 'personal' ? { dependencies: inspectSshProfile(ctx).view } : {}),
          // The legacy wire field remains for older clients. Personal
          // connections are returned by sshState.
          connections: [],
        }
        return { ok: true, value }
      }
      if (endpoint === 'sshInitiatorSelect') {
        const parsed = sshInitiatorSelectRequestSchema.safeParse(payload)
        if (!parsed.success) return { ok: false, error: { code: 'panel/bad-request', message: 'the sshInitiatorSelect request is invalid', details: {} } }
        return { ok: true, value: await selectWindowsInitiator(registry, parsed.data) }
      }
      if (endpoint === 'sshInitiatorInitialize') {
        const parsed = sshInitiatorInitializeRequestSchema.safeParse(payload)
        if (!parsed.success) return { ok: false, error: { code: 'panel/bad-request', message: 'the sshInitiatorInitialize request is invalid', details: {} } }
        return { ok: true, value: await initializeWindowsWslBridge(registry, parsed.data) }
      }
      const call = parseSshSettingsCall(endpoint, payload)
      if (!call.ok) return { ok: false, error: { code: 'panel/bad-request', message: call.message, details: {} } }
      return { ok: true, value: await handlePersonalEndpoint(ctx, registry, undefined, call.value) }
    }
    // Worktree endpoints are a separate contract with their own strict schema;
    // they never pass through the roots panel schema (ADR-0039 §7).
    if ((WORKTREE_ENDPOINTS as readonly string[]).includes(endpoint)) {
      const parsedWorktree = parseWorktreeCall(endpoint, payload)
      if (!parsedWorktree.ok) {
        return { ok: false, error: { code: 'panel/bad-request', message: parsedWorktree.message, details: {} } }
      }
      const call = parsedWorktree.value
      panelSessionId = call.sessionId
      const worktrees = ctx.get('multiRootWorktrees')
      if (worktrees === undefined) {
        throw new WorktreeError('worktree/not-available', 'worktree root suggestions are not mounted in this composition')
      }
      switch (call.endpoint) {
        case 'worktreePrompt':
          return { ok: true, value: await worktrees.prompt(call.sessionId, { fresh: call.fresh === true }) }
        case 'worktreePromptSeen':
          return { ok: true, value: await worktrees.seen(call.sessionId, call.promptIds ?? []) }
        case 'worktreePromptWait':
          return {
            ok: true,
            value: await worktrees.wait(call.sessionId, {
              ...(call.seenViewRevision === undefined ? {} : { seenViewRevision: call.seenViewRevision }),
            }, signal),
          }
        case 'worktreePromptResolve':
          return {
            ok: true,
            value: await worktrees.resolve(call.sessionId, call.promptIds ?? [], call.action ?? 'dismiss', {
              ...(call.dontRemind === undefined ? {} : { dontRemind: call.dontRemind }),
              ...(call.snooze === undefined ? {} : { snooze: call.snooze }),
              ...(call.accesses === undefined ? {} : { accesses: call.accesses }),
            }),
          }
        case 'worktreePromptReset':
          return { ok: true, value: await worktrees.reset(call.sessionId) }
        case 'worktreeRootsCleanup':
          return { ok: true, value: await cleanupWorktreeRoots(ctx, call.sessionId, call.rootIds ?? [], signal) }
      }
    }
    if ((SSH_ENDPOINTS as readonly string[]).includes(endpoint)) {
      const parsedSsh = parseSshCall(endpoint as SshEndpoint, payload)
      if (!parsedSsh.ok) {
        return { ok: false, error: { code: 'panel/bad-request', message: parsedSsh.message, details: {} } }
      }
      // Record the session like the roots branch does, so a resume-race
      // `session-not-found` can reclassify to `session-not-live` below.
      panelSessionId = parsedSsh.value.sessionId
      const primaryRoot = resolvePanelPrimaryRoot(ctx, parsedSsh.value.sessionId)
      return { ok: true, value: await handlePersonalEndpoint(ctx, ctx.multiRootRegistry, primaryRoot, parsedSsh.value) }
    }
    // The preview read endpoint is its own strict contract beside the
    // listing: metadata over JSON plus exactly one `bytes` attachment; the
    // decoded content is re-validated against the wire shape before it is
    // framed, and only vocabulary entries reach the browser (ADR-0053 P3).
    if (endpoint === REMOTE_FILES_READ) {
      const parsedRead = remoteFilesReadRequest.safeParse(payload)
      if (!parsedRead.success) return { ok: false, error: { code: 'panel/bad-request', message: 'invalid remoteFiles.read request', details: {} } }
      panelSessionId = parsedRead.data.sessionId
      try {
        const service = ctx.multiRootRegistry.remoteFilesService
        if (service === undefined) throw new RemoteFilesError('provider-unavailable')
        const read = remoteFilesReadContent.safeParse(await service.read(parsedRead.data, signal))
        if (!read.success) throw new RemoteFilesError('invalid-content')
        const { bytes, ...metadata } = read.data
        const response = { ok: true as const, value: { ...metadata, bytes: null }, attachments: [{ path: ['bytes'], bytes }] }
        return response
      } catch (error: unknown) {
        const failure = error instanceof RemoteFilesError ? error : new RemoteFilesError('provider-unavailable')
        return { ok: false, error: { code: failure.code, message: failure.message, details: { retryable: failure.retryable } } }
      }
    }
    // The browse listing endpoint is its own strict contract: it precedes the
    // remote view endpoints, shares their authenticated channel, and the raw
    // request is schema-checked before anything is resolved or admitted.
    if (endpoint === REMOTE_FILES_LIST) {
      const parsedFiles = remoteFilesListRequest.safeParse(payload)
      if (!parsedFiles.success) {
        return { ok: false, error: { code: 'panel/bad-request', message: 'invalid remoteFiles.list request', details: {} } }
      }
      panelSessionId = parsedFiles.data.sessionId
      const service = ctx.multiRootRegistry.remoteFilesService
      if (service === undefined) {
        return {
          ok: false,
          error: { code: 'provider-unavailable', message: 'the remote listing service is not mounted', details: { retryable: true } },
        }
      }
      try {
        const listed = remoteFilesListing.safeParse(await service.list(parsedFiles.data, signal))
        // A listing that fails the wire contract is a coded failure, never
        // a raw payload handed to the browser.
        if (!listed.success) {
          return {
            ok: false,
            error: { code: 'invalid-listing', message: REMOTE_FILES_FAILURES['invalid-listing'].message, details: { retryable: REMOTE_FILES_FAILURES['invalid-listing'].retryable } },
          }
        }
        return { ok: true, value: listed.data }
      } catch (error: unknown) {
        // Only vocabulary entries reach the browser — never raw error text
        // or SSH facts; anything else rethrows through the channel.
        if (error instanceof RemoteFilesError) {
          return { ok: false, error: { code: error.code, message: error.message, details: { retryable: error.retryable } } }
        }
        throw error
      }
    }
    // The workspace search endpoint is its own strict contract beside the
    // listing and read: the authorization base plus the query/filters, the
    // answer re-validated against the wire shape before it is framed, and
    // only vocabulary entries reach the browser (ADR-0054 P5).
    if (endpoint === REMOTE_FILES_SEARCH) {
      const parsedSearch = remoteFilesSearchRequest.safeParse(payload)
      if (!parsedSearch.success) {
        return { ok: false, error: { code: 'panel/bad-request', message: 'invalid remoteFiles.search request', details: {} } }
      }
      panelSessionId = parsedSearch.data.sessionId
      const service = ctx.multiRootRegistry.remoteFilesService
      if (service === undefined) {
        return {
          ok: false,
          error: { code: 'provider-unavailable', message: 'the remote listing service is not mounted', details: { retryable: true } },
        }
      }
      try {
        const searched = remoteFilesSearchResult.safeParse(await service.search(parsedSearch.data, signal))
        if (!searched.success) {
          return {
            ok: false,
            error: { code: 'invalid-search', message: REMOTE_FILES_FAILURES['invalid-search'].message, details: { retryable: REMOTE_FILES_FAILURES['invalid-search'].retryable } },
          }
        }
        return { ok: true, value: searched.data }
      } catch (error: unknown) {
        if (error instanceof RemoteFilesError) {
          return { ok: false, error: { code: error.code, message: error.message, details: { retryable: error.retryable } } }
        }
        throw error
      }
    }
    // The bounded download trio (ADR-0054 P4): `downloadStart` mints the
    // opaque transfer id and answers with the verified size; `downloadNext`
    // serves exactly one 256 KiB pull frame (metadata over JSON plus one
    // `bytes` attachment, including the final empty commit frame); the
    // idempotent `downloadCancel` tears a transfer down. All three carry
    // the full minting identity — the transfer id is lookup, never
    // authority — and only vocabulary entries reach the browser.
    if (endpoint === REMOTE_FILES_DOWNLOAD_START) {
      const parsedStart = remoteFilesDownloadStartRequest.safeParse(payload)
      if (!parsedStart.success) {
        return { ok: false, error: { code: 'panel/bad-request', message: 'invalid remoteFiles.downloadStart request', details: {} } }
      }
      panelSessionId = parsedStart.data.sessionId
      const service = ctx.multiRootRegistry.remoteFilesService
      if (service === undefined) {
        return {
          ok: false,
          error: { code: 'provider-unavailable', message: 'the remote listing service is not mounted', details: { retryable: true } },
        }
      }
      try {
        const started = remoteFilesDownloadStartResult.safeParse(await service.downloadStart(parsedStart.data, signal))
        if (!started.success) throw new RemoteFilesError('invalid-download')
        return { ok: true, value: started.data }
      } catch (error: unknown) {
        if (error instanceof RemoteFilesError) {
          return { ok: false, error: { code: error.code, message: error.message, details: { retryable: error.retryable } } }
        }
        throw error
      }
    }
    if (endpoint === REMOTE_FILES_DOWNLOAD_NEXT) {
      const parsedNext = remoteFilesDownloadNextRequest.safeParse(payload)
      if (!parsedNext.success) {
        return { ok: false, error: { code: 'panel/bad-request', message: 'invalid remoteFiles.downloadNext request', details: {} } }
      }
      panelSessionId = parsedNext.data.sessionId
      const service = ctx.multiRootRegistry.remoteFilesService
      if (service === undefined) {
        return {
          ok: false,
          error: { code: 'provider-unavailable', message: 'the remote listing service is not mounted', details: { retryable: true } },
        }
      }
      try {
        const chunk = remoteFilesDownloadChunk.safeParse(await service.downloadNext(parsedNext.data, signal))
        if (!chunk.success) throw new RemoteFilesError('invalid-download')
        const { bytes, ...metadata } = chunk.data
        const response = { ok: true as const, value: { ...metadata, bytes: null }, attachments: [{ path: ['bytes'], bytes }] }
        return response
      } catch (error: unknown) {
        if (error instanceof RemoteFilesError) {
          return { ok: false, error: { code: error.code, message: error.message, details: { retryable: error.retryable } } }
        }
        throw error
      }
    }
    if (endpoint === REMOTE_FILES_DOWNLOAD_CANCEL) {
      const parsedCancel = remoteFilesDownloadCancelRequest.safeParse(payload)
      if (!parsedCancel.success) {
        return { ok: false, error: { code: 'panel/bad-request', message: 'invalid remoteFiles.downloadCancel request', details: {} } }
      }
      panelSessionId = parsedCancel.data.sessionId
      const service = ctx.multiRootRegistry.remoteFilesService
      if (service === undefined) {
        return {
          ok: false,
          error: { code: 'provider-unavailable', message: 'the remote listing service is not mounted', details: { retryable: true } },
        }
      }
      try {
        const cancelled = remoteFilesDownloadCancelResult.safeParse(await service.downloadCancel(parsedCancel.data, signal))
        if (!cancelled.success) throw new RemoteFilesError('invalid-download')
        return { ok: true, value: cancelled.data }
      } catch (error: unknown) {
        if (error instanceof RemoteFilesError) {
          return { ok: false, error: { code: error.code, message: error.message, details: { retryable: error.retryable } } }
        }
        throw error
      }
    }
    // The authorization lease is its own read-only endpoint beside the
    // listing: an authenticated metadata wait (never a filesystem watch),
    // same strict-before-touch discipline and the same fixed vocabulary.
    if (endpoint === REMOTE_FILES_AUTHORIZATION_WAIT) {
      const parsedWait = remoteFilesAuthorizationRequest.safeParse(payload)
      if (!parsedWait.success) {
        return { ok: false, error: { code: 'panel/bad-request', message: 'invalid remotes.waitForAuthorizationChange request', details: {} } }
      }
      panelSessionId = parsedWait.data.sessionId
      const service = ctx.multiRootRegistry.remoteFilesService
      if (service === undefined) {
        return {
          ok: false,
          error: { code: 'provider-unavailable', message: 'the remote listing service is not mounted', details: { retryable: true } },
        }
      }
      try {
        await service.waitForAuthorizationChange(parsedWait.data, signal)
        return { ok: true, value: { unchanged: true } }
      } catch (error: unknown) {
        if (error instanceof RemoteFilesError) {
          return { ok: false, error: { code: error.code, message: error.message, details: { retryable: error.retryable } } }
        }
        throw error
      }
    }
    if ((REMOTE_ENDPOINTS as readonly string[]).includes(endpoint)) {
      const parsedRemote = parseRemoteRequest(payload)
      if (!parsedRemote.ok) {
        return { ok: false, error: { code: 'panel/bad-request', message: parsedRemote.message, details: {} } }
      }
      const registry = ctx.multiRootRegistry
      const { sessionId, environmentId, rootId } = parsedRemote.value
      panelSessionId = sessionId
      const primaryRoot = resolvePanelPrimaryRoot(ctx, sessionId)
      if (endpoint !== 'remotes') {
        if (environmentId === undefined || rootId === undefined) {
          throw new RootValidationError('invalid-ref', 'environmentId and rootId are required')
        }
        const ref = { environmentId, rootId }
        if (endpoint === 'addRemote') await registry.addRemote(primaryRoot, ref)
        else await registry.removeRemote(primaryRoot, ref)
      }
      return { ok: true, value: await remotesViewOf(ctx, registry, primaryRoot, sessionId) }
    }
    const parsed = parsePanelCall(endpoint, payload)
    if (!parsed.ok) return panelParseFailure(endpoint, payload, parsed.message)
    const request = parsed.value
    panelSessionId = request.sessionId
    const registry = ctx.multiRootRegistry
    const primaryRoot = resolvePanelPrimaryRoot(ctx, request.sessionId)
    switch (request.endpoint) {
      case 'list':
        return { ok: true, value: await rootsViewOf(ctx, registry, primaryRoot, request, signal) }
      case 'add': {
        if (request.path === undefined || request.path === '') {
          throw new RootValidationError('missing', 'a directory path is required')
        }
        await registry.add(primaryRoot, {
          path: request.path,
          ...(request.alias === undefined ? {} : { alias: request.alias }),
          ...(request.access === undefined ? {} : { access: request.access }),
        })
        return { ok: true, value: await rootsViewOf(ctx, registry, primaryRoot, request, signal) }
      }
      case 'setSkillsEnabled':
        if (request.skillsEnabled === undefined) throw new RootValidationError('invalid-ref', 'skillsEnabled is required')
        await registry.setSkillsEnabled(primaryRoot, requireEntry(request), request.skillsEnabled)
        return { ok: true, value: await rootsViewOf(ctx, registry, primaryRoot, request, signal) }
      case 'setAliasId':
        if (request.aliasId === undefined) throw new RootValidationError('invalid-alias-id', 'aliasId is required')
        await registry.setAliasId(primaryRoot, requireEntry(request), request.aliasId)
        return { ok: true, value: await rootsViewOf(ctx, registry, primaryRoot, request, signal) }
      case 'setAccess': {
        if (request.access === undefined) {
          throw new RootValidationError('invalid-ref', 'an access level is required')
        }
        await registry.setAccess(primaryRoot, requireEntry(request), request.access)
        return { ok: true, value: await rootsViewOf(ctx, registry, primaryRoot, request, signal) }
      }
      case 'remove':
        await registry.removeAt(primaryRoot, requireEntry(request))
        return { ok: true, value: await rootsViewOf(ctx, registry, primaryRoot, request, signal) }
      case 'alias':
        await registry.setAlias(primaryRoot, requireEntry(request), request.alias)
        return { ok: true, value: await rootsViewOf(ctx, registry, primaryRoot, request, signal) }
      case 'move':
        await registry.move(
          primaryRoot,
          requireEntry(request),
          request.beforeEntry !== undefined
            ? entryRefOf(request.beforeEntry)
            : request.beforeId === undefined ? undefined : { kind: 'id', id: request.beforeId },
        )
        return { ok: true, value: await rootsViewOf(ctx, registry, primaryRoot, request, signal) }
      case 'reveal': {
        const ref = requireEntry(request)
        // The reference is resolved against the re-checked list, so revealing a
        // root whose directory changed still targets the current spelling.
        const target = resolveRootRef(await registry.refresh(primaryRoot), ref)
        await revealRoot(ctx, target.path)
        // The ONE endpoint that does not answer with a roots view: it reports
        // what it revealed, and the panel leaves its list as it is.
        const value: RevealedView = { revealed: target.path }
        return { ok: true, value }
      }
      case 'search':
        // The one file operation the upstream wire cannot route: the endpoint
        // names an additional root by id, and the host resolves/authorizes it.
        return { ok: true, value: await searchAdditionalRoot(ctx, primaryRoot, request, signal) }
    }
  } catch (error: unknown) {
    if (error instanceof RootValidationError) {
      // `session-not-found` names three states — no sessions service, no live
      // session, a live session without a usable cwd — and only the first two
      // mean "exists but was not usable during this request". A resolver that
      // would now succeed is a race that resolved between the throw and this
      // catch; `stat` proving durable existence is writer-held or mid-resume.
      // Both invite the retry `session-not-live` promises. A live session
      // that still cannot name a root keeps `session-not-found`: it is live,
      // not "not live", and retry cannot heal it. The reclassify is bound to
      // this channel's own session resolution — AuthorityRpcError carries
      // its own vocabulary and never enters it.
      const code = error.code === 'session-not-found'
        && panelSessionId !== undefined
        && (panelSessionResolvable(ctx, panelSessionId)
          || (liveSessionAbsent(ctx, panelSessionId)
            && await persistedSessionExists(ctx, panelSessionId, signal)))
        ? 'session-not-live'
        : error.code
      return { ok: false, error: { code, message: error.message, details: {} } }
    }
    if (error instanceof HelperInstallError) {
      return { ok: false, error: { code: error.code, message: error.message, details: error.details } }
    }
    // Every coded domain error keeps its stable code: the panel localizes it
    // and `submit` branches on it (a `personal-config-conflict` reloads the
    // state). Laundering any of these into `panel/internal` loses both.
    if (error instanceof AuthorityRpcError || error instanceof WorktreeError || error instanceof RemoteAdmissionError
      || error instanceof ManifestError || error instanceof CredentialError || error instanceof RemoteOperationError
      || error instanceof SshEnvironmentError) {
      return { ok: false, error: { code: error.code, message: error.message, details: {} } }
    }
    const workspaceFile = workspaceFileFailureOf(error)
    if (workspaceFile !== undefined) {
      // The panel localizes this vocabulary (`workspace-file/*` rows), so the
      // refusal keeps its code and message instead of becoming panel/internal.
      return { ok: false, error: workspaceFile }
    }
    return {
      ok: false,
      error: { code: 'panel/internal', message: error instanceof Error ? error.message : String(error), details: {} },
    }
  }
}

/**
 * The upstream workspace-file failure codes this channel may relay.
 *
 * The search endpoint is the one panel operation that runs the upstream
 * `workspaceFiles` implementation in-process, so its refusals arrive as
 * `RemoteError`s from that vocabulary — both the plugin's own admission
 * refusals (`outside-workspace`) and the upstream search's own failures
 * (`not-found`, `not-directory`, `search-failed`). The browser localizes
 * those codes, so the channel must not fold them into `panel/internal`.
 */
const WORKSPACE_FILE_FAILURE_CODES: ReadonlySet<string> = new Set([
  'workspace-file/not-found',
  'workspace-file/not-directory',
  'workspace-file/not-regular-file',
  'workspace-file/not-text',
  'workspace-file/too-large',
  'workspace-file/outside-workspace',
  'workspace-file/search-failed',
  'workspace-file/watch-unsupported',
])

/** One recognized upstream file failure, read structurally. */
interface WorkspaceFileFailure {
  readonly code: string
  readonly message: string
  readonly details: Record<string, unknown>
}

/**
 * Recognize an upstream `workspaceFiles` failure structurally: a code from the
 * declared vocabulary and a string message. The code set is deliberately
 * closed — any other `code` (or a thrown object without one) is not an
 * upstream file failure and stays normalized by the caller.
 * @param error - the caught value.
 * @returns the failure to relay, or `undefined` when this is not one.
 */
function workspaceFileFailureOf(error: unknown): WorkspaceFileFailure | undefined {
  const record = error as { readonly code?: unknown; readonly message?: unknown; readonly details?: unknown } | null | undefined
  if (typeof record?.code !== 'string' || !WORKSPACE_FILE_FAILURE_CODES.has(record.code)) return undefined
  const details = typeof record.details === 'object' && record.details !== null
    ? record.details as Record<string, unknown>
    : {}
  return { code: record.code, message: typeof record.message === 'string' ? record.message : '', details }
}

/** Convert a validated wire snapshot to the registry's exact-entry reference. */
function entryRefOf(entry: RootEntryView): RootRef {
  return { kind: 'entry', ...entry }
}

/** Require the exact list row a mutating panel request must carry. */
function requireEntry(request: PanelCall): RootRef {
  if (request.entry !== undefined) return entryRefOf(request.entry)
  if (request.id !== undefined && request.id !== '') return { kind: 'id', id: request.id }
  throw new RootValidationError('invalid-ref', 'an exact root entry is required')
}

/**
 * Open the composed directory picker when one exists, and answer `undefined`
 * otherwise (the command then reports the missing affordance).
 *
 * Only the `native` capability can answer a host-side command: the `browse`
 * capability is an in-app dialog that only the browser panel can render.
 */
async function pickRootPath(ctx: Context, signal: AbortSignal): Promise<string | undefined> {
  const picker = ctx.get('directoryPicker')
  if (picker === undefined) return undefined
  const capability = picker.capability()
  if (capability.kind !== 'native') return undefined
  const picked = await capability.pick(signal)
  return picked ?? undefined
}

/** The per-platform argv that reveals one directory in the OS file manager. */
export function revealArgv(platform: NodeJS.Platform, path: string): readonly string[] {
  switch (platform) {
    case 'darwin':
      return ['open', '-R', path]
    case 'win32':
      return ['explorer', `/select,${path}`]
    default:
      return ['xdg-open', path]
  }
}

/**
 * Whether the file manager's exit code means the reveal was accepted.
 * `explorer.exe` answers 1 even when it successfully selected the item, so on
 * Windows both 0 and 1 are success; the other managers honor the usual 0.
 */
export function revealAccepted(platform: NodeJS.Platform, exitCode: number | null): boolean {
  return exitCode === 0 || (platform === 'win32' && exitCode === 1)
}

/**
 * Reveal one directory in the OS file manager through `ctx.subprocess`.
 *
 * This runs no confined command and grants the agent nothing: it is an
 * operator action taken from the panel or the command line, and the process is
 * the platform's own file manager. Failures are reported to the caller.
 */
async function revealRoot(ctx: Context, path: string): Promise<void> {
  const subprocess = ctx.get('subprocess')
  if (subprocess === undefined) {
    throw new RootValidationError(
      'reveal-unavailable',
      'revealing a root needs a process runtime, which this composition does not mount',
    )
  }
  const argv = revealArgv(process.platform, path)
  const [program = '', ...args] = argv
  const executable = await subprocess.resolveExecutable(program)
  const handle = subprocess.spawn({
    argv: [executable, ...args],
    cwd: path,
    // The file manager's own chatter is collected boundedly and never shown:
    // all this action reports is whether the platform accepted the request.
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
    graceMs: 3000,
  })
  const outcome = await handle.done
  await handle.waitForExit()
  if (!revealAccepted(process.platform, outcome.exitCode)) {
    throw new RootValidationError('reveal-unavailable', `the file manager exited with ${String(outcome.exitCode)}`)
  }
}
