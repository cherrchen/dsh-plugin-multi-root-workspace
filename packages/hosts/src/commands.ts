/**
 * Commands and panel request validation shared by Web, Desktop, TUI and CLI.
 * Every request resolves a live Session object; client-supplied authority
 * fields are refused before any Registry call.
 */

import type { Id } from '@dsh-plugin-multi-root-workspace/domain'
import { fail, ok, type Opaque, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  addRootCommand,
  parseToolAccess,
  removeRootCommand,
  reorderRootCommand,
  restoreRootsCommand,
  revokeRootCommand,
  setRootAccessCommand,
  setRootAliasCommand,
  setRootAliasIdCommand,
  setRootSkillsCommand,
  type RootCommand,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  bindHostRequest,
  createHostCore,
  parseFeaturePanelCall,
  parsePanelCall,
  resolveLiveSession,
  type HostContribution,
  type HostContributionOptions,
  type HostRequestContext,
} from './internal/core.ts'

export { parsePanelCall, parseFeaturePanelCall, resolveLiveSession, bindHostRequest }
export type {
  HostContribution,
  HostContributionOptions,
  HostControlPort,
  HostKind,
  HostPlanConfirmationOutcome,
  HostPlanConfirmationRequest,
  HostProtectedSettingsInput,
  HostRequestContext,
  HostSession,
  FeatureName,
  HostFeatureRequest,
  HostFeatureResponse,
  HostSettingsView,
  PanelEndpoint,
} from './internal/core.ts'

export type CommandRequest =
  | { readonly kind: 'list' }
  | { readonly kind: 'add'; readonly path: string; readonly access: 'inherit' | 'read-only' | 'read-write' }
  | { readonly kind: 'remove'; readonly member: Id }
  | { readonly kind: 'revoke'; readonly member: Id }
  | { readonly kind: 'access'; readonly member: Id; readonly access: 'inherit' | 'read-only' | 'read-write' }
  | { readonly kind: 'alias'; readonly member: Id; readonly alias: string }
  | { readonly kind: 'alias-id'; readonly member: Id; readonly aliasId: string }
  | { readonly kind: 'skills'; readonly member: Id; readonly skillsEnabled: boolean }
  | { readonly kind: 'order'; readonly member: Id; readonly before: Id | null }
  | { readonly kind: 'restore'; readonly selection: Opaque }
  | { readonly kind: 'reveal'; readonly member: Id }
  | { readonly kind: 'confirm'; readonly planId: Id }
  | { readonly kind: 'cancel'; readonly planId: Id }

const COMMAND_NAMES = ['/workspace-folders', '/add-dirs'] as const
const SUBCOMMANDS = ['list', 'add', 'remove', 'revoke', 'access', 'alias', 'alias-id', 'skills', 'sort', 'restore', 'reveal', 'confirm', 'cancel'] as const
const COMMAND_FIELDS = ['name', 'subcommand', 'args', 'sessionId', 'confirm', 'autoConfirm', 'fromModel', 'pipe'] as const

export const COMMAND_HELP_EN = [
  '/workspace-folders list | add <abs-path> [inherit|read-only|read-write] | remove <id> | revoke <id>',
  '  access <id> [inherit|read-only|read-write] | alias <id> <alias> | alias-id <id> <alias-id> | skills <id> on|off',
  '  sort <id> [before-id] | reveal <id> | restore <plan-ref> | confirm <plan-id> | cancel <plan-id>',
  '/add-dirs <abs-path> [inherit|read-only|read-write]',
].join('\n')

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function isAbsoluteCandidate(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path)
}

/** Parse one CLI/TUI command without accepting confirmations from model or pipe input. */
export function parseWorkspaceCommand(raw: unknown): Result<CommandRequest> {
  const input = objectOf(raw)
  if (input === undefined) return fail('invalid-arguments', 'command must be an object')
  const extra = Object.keys(input).find(key => !(COMMAND_FIELDS as readonly string[]).includes(key))
  if (extra !== undefined) return fail('invalid-arguments', `command has unknown field ${extra}`)
  if (input.confirm === true || input.autoConfirm === true || input.fromModel === true || input.pipe === true) {
    return fail('confirmation-required', 'commands cannot confirm a plan from model, pipe or automatic input')
  }
  const name = input.name
  if (typeof name !== 'string' || !(COMMAND_NAMES as readonly string[]).includes(name)) {
    return fail('invalid-arguments', 'unknown command; use /workspace-folders or /add-dirs')
  }
  const sub = name === '/add-dirs' ? 'add' : input.subcommand
  if (typeof sub !== 'string' || !(SUBCOMMANDS as readonly string[]).includes(sub)) {
    return fail('invalid-arguments', 'unknown /workspace-folders subcommand')
  }
  const args = input.args === undefined ? [] : input.args
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    return fail('invalid-arguments', 'command arguments must be strings')
  }
  const values = args as string[]
  const access = (value: string | undefined): 'inherit' | 'read-only' | 'read-write' | undefined => {
    if (value === undefined) return 'inherit'
    return value === 'inherit' || value === 'read-only' || value === 'read-write' ? value : undefined
  }
  switch (sub) {
    case 'list':
      if (values.length !== 0) return fail('invalid-arguments', 'list takes no arguments')
      return ok({ kind: 'list' })
    case 'add': {
      const path = values[0]
      if (!text(path) || !isAbsoluteCandidate(path)) return fail('invalid-arguments', 'add requires an absolute candidate path')
      if (values.length > 2) return fail('invalid-arguments', 'add accepts a path and an optional access level')
      const selected = access(values[1])
      if (selected === undefined) return fail('invalid-arguments', 'access must be inherit, read-only or read-write')
      return ok({ kind: 'add', path, access: selected })
    }
    case 'remove':
    case 'revoke':
    case 'reveal':
    case 'confirm':
    case 'cancel': {
      if (!text(values[0]) || values.length !== 1) return fail('invalid-arguments', `${sub} requires one identifier`)
      return sub === 'remove'
        ? ok({ kind: 'remove', member: values[0] as Id })
        : sub === 'revoke'
          ? ok({ kind: 'revoke', member: values[0] as Id })
          : sub === 'reveal'
            ? ok({ kind: 'reveal', member: values[0] as Id })
            : ok({ kind: sub, planId: values[0] as Id })
    }
    case 'access': {
      if (!text(values[0])) return fail('invalid-arguments', 'access requires a member id')
      const selected = access(values[1])
      if (selected === undefined) return fail('invalid-arguments', 'access must be inherit, read-only or read-write')
      return ok({ kind: 'access', member: values[0] as Id, access: selected })
    }
    case 'alias': {
      if (!text(values[0]) || !text(values[1])) return fail('invalid-arguments', 'alias requires a member id and alias')
      return ok({ kind: 'alias', member: values[0] as Id, alias: values[1] })
    }
    case 'alias-id': {
      if (!text(values[0]) || !text(values[1])) return fail('invalid-arguments', 'alias-id requires a member id and alias id')
      return ok({ kind: 'alias-id', member: values[0] as Id, aliasId: values[1] })
    }
    case 'skills': {
      if (!text(values[0]) || (values[1] !== 'on' && values[1] !== 'off')) {
        return fail('invalid-arguments', 'skills requires a member id and on|off')
      }
      return ok({ kind: 'skills', member: values[0] as Id, skillsEnabled: values[1] === 'on' })
    }
    case 'sort': {
      if (!text(values[0]) || values.length > 2 || (values[1] !== undefined && !text(values[1]))) {
        return fail('invalid-arguments', 'sort requires a member id and optional before id')
      }
      return ok({ kind: 'order', member: values[0] as Id, before: values[1] === undefined ? null : values[1] as Id })
    }
    case 'restore': {
      if (!text(values[0]) || values.length !== 1) return fail('invalid-arguments', 'restore requires one plan reference')
      return ok({ kind: 'restore', selection: values[0] as Opaque })
    }
  }
  return fail('invalid-arguments', 'unknown command request')
}

/** Convert a parsed command into an Application root command where applicable. */
export function commandRequestToRootCommand(command: CommandRequest, bindCandidate?: (path: string) => Opaque): Result<RootCommand> {
  switch (command.kind) {
    case 'add': {
      if (bindCandidate === undefined) return fail('invalid-ref', 'candidate reference is not bound to a live host channel')
      return ok(addRootCommand(bindCandidate(command.path), command.access))
    }
    case 'remove': return ok(removeRootCommand(command.member))
    case 'revoke': return ok(revokeRootCommand(command.member))
    case 'access': return ok(setRootAccessCommand(command.member, command.access))
    case 'alias': return ok(setRootAliasCommand(command.member, command.alias))
    case 'alias-id': return ok(setRootAliasIdCommand(command.member, command.aliasId))
    case 'skills': return ok(setRootSkillsCommand(command.member, command.skillsEnabled))
    case 'order': return ok(reorderRootCommand(command.member, command.before))
    case 'restore': return ok(restoreRootsCommand(command.selection))
    default: return fail('invalid-arguments', 'this command is not a root mutation')
  }
}

const SECRET_PATH = new RegExp('(?:' + ['/Users/', '/home/', 'C:\\\\Users\\\\'].map(escape).join('|') + ')[^\\s"]*', 'gu')
function escape(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') }

/** Format one command result in stable English; never localizes or echoes home paths. */
export function formatCommandOutput(result: Result<unknown>): string {
  if (!result.ok) {
    const error = result.error
    const message = sanitizeOutput(error.message)
    return `error ${error.code}: ${message}`
  }
  const value = result.value
  if (Array.isArray(value)) {
    if (value.length === 0) return 'No additional roots are registered. Use /add-dirs <absolute-path> to add one.'
    return value.map(item => sanitizeOutput(typeof item === 'string' ? item : JSON.stringify(item))).join('\n')
  }
  if (value === null || value === undefined) return 'No additional roots are registered. Use /add-dirs <absolute-path> to add one.'
  return sanitizeOutput(typeof value === 'string' ? value : JSON.stringify(value))
}

export function sanitizeOutput(text: string): string {
  return text.replace(SECRET_PATH, '$DSH_HOME').replace(/[\r\n]+/gu, ' ').slice(0, 512)
}

export type CommandHostOptions = Omit<HostContributionOptions, 'kind'> & {
  execute(context: HostRequestContext, command: CommandRequest): Promise<Result<unknown>>
}

/** Create the CLI/commands host contribution sharing the same panel validation. */
export function createCommandsHost(options: CommandHostOptions): HostContribution & {
  execute(raw: unknown): Promise<Result<{ context: HostRequestContext; output: string }>>
} {
  const core = createHostCore({ ...options, kind: 'cli' })
  return Object.assign(core, {
    async execute(raw: unknown) {
      if (!core.available) {
        return fail(core.isDisposed() ? 'host-disposed' : 'kernel-untrusted', 'the Host contribution cannot execute commands')
      }
      const command = parseWorkspaceCommand(raw)
      if (!command.ok) return command
      const input = objectOf(raw)
      const sessionId = input?.sessionId
      if (!text(sessionId)) return fail('invalid-session', 'a CLI command requires a live sessionId')
      const session = resolveLiveSession(options.sessions(), sessionId as Id)
      if (!session.ok) return session
      const context = bindHostRequest(options.run, session.value, 0)
      if (!context.ok) return context
      try {
        const result = await options.execute(context.value, command.value)
        return ok({ context: context.value, output: formatCommandOutput(result) })
      } catch {
        return fail('host-request-failed', 'the host request failed without exposing raw diagnostics')
      }
    },
  })
}

/** Parse one settings tool-access field using the shared application validator. */
export type ToolAccessParse = Readonly<{
  caps: Readonly<Record<string, 'read-only'>>
  invalid: boolean
  cappedTools: readonly string[]
}>

export function parseToolAccessField(value: unknown): Result<ToolAccessParse> {
  try {
    return ok(parseToolAccess(value))
  } catch {
    return fail('invalid-arguments', 'toolAccess must map tool names to read-only')
  }
}
