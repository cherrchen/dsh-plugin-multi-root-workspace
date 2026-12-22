/**
 * Production command seam between the root `/workspace-folders` slash grammar
 * and the accepted private host/application command model.
 *
 * The root command parser owns the operator grammar (ordinals, paths, quoted
 * words, `add` flags, aliases with spaces, picker fallback); once a reference
 * is resolved to a member id and the operation is structured, validation and
 * conversion run through `parseWorkspaceCommand` and
 * `commandRequestToRootCommand`. Rejections are translated back to the root
 * surface's stable `RootValidationError` shape so existing output/error text
 * contracts remain unchanged.
 */

import type { Id } from '@dsh-plugin-multi-root-workspace/domain'
import type { Opaque } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { RootCommand } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  commandRequestToRootCommand,
  isAbsoluteCandidate,
  parseWorkspaceCommand,
  type CommandRequest,
} from '@dsh-plugin-multi-root-workspace/hosts/commands'
import { expandRootInput, RootValidationError, type RootAccess } from '../roots.ts'

/** One structured slash operation after root-side reference resolution. */
export type RootSlashCommand =
  | Readonly<{ kind: 'add'; path: string; access?: RootAccess }>
  | Readonly<{ kind: 'remove'; member: string }>
  | Readonly<{ kind: 'reveal'; member: string }>
  | Readonly<{ kind: 'access'; member: string; access: RootAccess }>
  | Readonly<{ kind: 'alias'; member: string; alias: string }>
  | Readonly<{ kind: 'alias-id'; member: string; aliasId: string }>
  | Readonly<{ kind: 'skills'; member: string; skillsEnabled: boolean }>

const COMMAND_NAME = '/workspace-folders'

function rawCommandOf(command: RootSlashCommand): Record<string, unknown> | undefined {
  switch (command.kind) {
    case 'add': {
      const path = expandRootInput(command.path)
      return {
        name: COMMAND_NAME,
        subcommand: 'add',
        args: command.access === undefined ? [path] : [path, command.access],
      }
    }
    case 'remove':
      return { name: COMMAND_NAME, subcommand: 'remove', args: [command.member] }
    case 'reveal':
      return { name: COMMAND_NAME, subcommand: 'reveal', args: [command.member] }
    case 'access':
      return { name: COMMAND_NAME, subcommand: 'access', args: [command.member, command.access] }
    case 'alias':
      // The package CLI grammar requires a non-empty alias argument; clearing
      // an alias remains a root-grammar operation converted directly below.
      return command.alias === ''
        ? undefined
        : { name: COMMAND_NAME, subcommand: 'alias', args: [command.member, command.alias] }
    case 'alias-id':
      return command.aliasId === ''
        ? undefined
        : { name: COMMAND_NAME, subcommand: 'alias-id', args: [command.member, command.aliasId] }
    case 'skills':
      return {
        name: COMMAND_NAME,
        subcommand: 'skills',
        args: [command.member, command.skillsEnabled ? 'on' : 'off'],
      }
  }
}

function directRequestOf(command: RootSlashCommand): CommandRequest | undefined {
  switch (command.kind) {
    case 'alias':
      return command.alias === '' ? { kind: 'alias', member: command.member as Id, alias: '' } : undefined
    case 'alias-id':
      return command.aliasId === '' ? { kind: 'alias-id', member: command.member as Id, aliasId: '' } : undefined
    default:
      return undefined
  }
}

function rejectParse(command: RootSlashCommand, message: string): never {
  if (command.kind === 'add') {
    const expanded = expandRootInput(command.path)
    if (!isAbsoluteCandidate(expanded)) {
      throw new RootValidationError(
        'not-absolute',
        `"${expanded}" is not an absolute path; give an absolute directory or one starting with "~/"`,
        { reference: expanded },
      )
    }
  }
  throw new RootValidationError('invalid-ref', message)
}

/**
 * Validate one structured slash operation through the accepted package
 * parser/converter and return its application root command.
 *
 * `reveal` is parsed for contract validation but returns no root command: it
 * is a reveal operation, not a root mutation, and the application conversion
 * deliberately rejects it.
 */
export function validateRootSlashCommand(command: RootSlashCommand): RootCommand | undefined {
  const raw = rawCommandOf(command)
  let request = directRequestOf(command)
  if (raw !== undefined) {
    const parsed = parseWorkspaceCommand(raw)
    if (!parsed.ok) rejectParse(command, parsed.error.message)
    request = parsed.value
  }
  if (command.kind === 'reveal') return undefined
  if (request === undefined) {
    throw new RootValidationError('invalid-ref', 'the slash operation did not produce a root request')
  }
  const converted = commandRequestToRootCommand(request, (path): Opaque => path as unknown as Opaque)
  if (!converted.ok) throw new RootValidationError('invalid-ref', converted.error.message)
  return converted.value
}
