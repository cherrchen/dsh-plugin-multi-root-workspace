/**
 * Standalone Authority host process for S6-2 real multi-process tests.
 *
 * Usage: node <this file> <config.json>. Prints one JSON line when ready, then
 * serves newline-delimited JSON commands on stdin and prints one JSON response
 * line per command. Test-only harness; never a production launcher.
 */

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { startAuthorityTestHost, type AuthorityTestHost } from './authority-host.ts'
import type { BoundSelection } from '@dsh-plugin-multi-root-workspace/application/ports'

type Config = Parameters<typeof startAuthorityTestHost>[0]

type Command = {
  readonly id: number
  readonly command: string
  readonly args?: Record<string, unknown>
}

function writeLine(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + '\n')
}

let host: AuthorityTestHost | undefined

async function handle(command: Command): Promise<unknown> {
  const current = host
  if (current === undefined) return { ok: false, error: { code: 'authority-unavailable', message: 'host is not started' } }
  const args = command.args ?? {}
  switch (command.command) {
    case 'register':
      return current.register(
        Array.isArray(args.domains) ? args.domains as never : [],
        typeof args.version === 'string' ? args.version as never : undefined,
      )
    case 'bindOrigin':
      return current.bindOrigin()
    case 'list':
      return current.list()
    case 'refresh':
      return current.refresh()
    case 'add':
      return current.addRoot(String(args.path), (args.access ?? 'inherit') as never)
    case 'remove':
      return current.removeRoot(String(args.member))
    case 'revoke':
      return current.revokeRoot(String(args.member))
    case 'setAccess':
      return current.setAccess(String(args.member), String(args.access) as never)
    case 'setAlias':
      return current.setAlias(String(args.member), String(args.alias))
    case 'setAliasId':
      return current.setAliasId(String(args.member), String(args.aliasId))
    case 'setSkills':
      return current.setSkills(String(args.member), args.skillsEnabled === true)
    case 'reorder':
      return current.reorder(String(args.member), args.before === null || args.before === undefined ? null : String(args.before))
    case 'restore':
      return current.restore(args.selection as BoundSelection)
    case 'receipt':
      return current.receipt(String(args.request) as never)
    case 'admit':
      return current.admit(current.invocation(Array.isArray(args.targets) ? args.targets as never : []))
    case 'generation':
      return { ok: true, value: { generation: current.authorityHost.generation, role: current.authorityHost.role } }
    case 'disconnect':
      await current.facade.disconnect()
      return { ok: true, value: 'disconnected' }
    case 'stop':
      await current.dispose()
      host = undefined
      return { ok: true, value: 'stopped' }
    case 'crash':
      process.stdout.write(JSON.stringify({ id: command.id, ok: true, value: 'crashing' }) + '\n', () => process.exit(137))
      return undefined
    default:
      return { ok: false, error: { code: 'invalid-command', message: 'unknown command: ' + command.command } }
  }
}

async function main(): Promise<void> {
  const configPath = process.argv[2]
  if (configPath === undefined) throw new Error('missing config path')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Config
  try {
    host = await startAuthorityTestHost(config)
    writeLine({ ready: true, role: host.authorityHost.role, generation: host.authorityHost.generation })
  } catch (error) {
    writeLine({ ready: false, error: { code: 'start-failed', message: error instanceof Error ? error.message : String(error) } })
    process.exitCode = 1
    return
  }
  const lines = createInterface({ input: process.stdin })
  for await (const line of lines) {
    if (line.trim() === '') continue
    let command: Command
    try {
      command = JSON.parse(line) as Command
    } catch {
      writeLine({ id: -1, ok: false, error: { code: 'invalid-command', message: 'invalid JSON' } })
      continue
    }
    try {
      const result = await handle(command)
      if (result !== undefined) {
        const record = result as { ok?: boolean; value?: unknown; error?: unknown }
        writeLine({ id: command.id, ok: record.ok === true, ...(record.ok === true ? { value: record.value } : { error: record.error }) })
        if (command.command === 'stop') break
      }
    } catch (error) {
      writeLine({ id: command.id, ok: false, error: { code: 'command-failed', message: error instanceof Error ? error.message : String(error) } })
    }
    if (command.command === 'stop') break
  }
  if (host !== undefined) await host.dispose().catch(() => undefined)
}

void main()
