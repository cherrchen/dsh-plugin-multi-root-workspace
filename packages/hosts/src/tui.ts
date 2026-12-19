/**
 * TUI Host contribution: keyboard/status/settings surfaces over the same
 * Application views and command validation as Web and CLI.
 */

import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createHostCore,
  parsePanelCall,
  resolveLiveSession,
  bindHostRequest,
  type HostContribution,
  type HostContributionOptions,
  type HostRequestContext,
} from './internal/core.ts'
import { parseWorkspaceCommand, formatCommandOutput, type CommandRequest } from './commands.ts'

export type TuiHostOptions = Omit<HostContributionOptions, 'kind'> & {
  execute(context: HostRequestContext, command: CommandRequest): Promise<Result<unknown>>
}

export interface TuiHostContribution extends HostContribution {
  execute(raw: unknown): Promise<Result<{ context: HostRequestContext; output: string }>>
  readonly settingsPage: true
  readonly statusPage: true
}

/** Create the TUI host contribution; non-DSH kernels receive no surface. */
export function createTuiHost(options: TuiHostOptions): TuiHostContribution {
  const core = createHostCore({ ...options, kind: 'tui' })
  return Object.assign(core, {
    settingsPage: true as const,
    statusPage: true as const,
    async execute(raw: unknown) {
      if (!options.kernelTrusted) return fail('kernel-untrusted', 'the host kernel is not a trusted DSH instance')
      if (core.isDisposed()) return fail('host-disposed', 'the TUI contribution is disposed')
      const command = parseWorkspaceCommand(raw)
      if (!command.ok) return command
      const input = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
      const sessionId = input.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return fail('invalid-session', 'a TUI command requires a live sessionId')
      }
      const session = resolveLiveSession(options.sessions(), sessionId as never)
      if (!session.ok) return session
      const context = bindHostRequest(options.run, session.value, 0)
      if (!context.ok) return context
      const result = await options.execute(context.value, command.value)
      return ok({ context: context.value, output: formatCommandOutput(result) })
    },
  })
}

export { parsePanelCall }
