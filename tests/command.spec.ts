/**
 * The operator-facing surface: the `/workspace-folders` grammar and the panel
 * channel's endpoint contract.
 *
 * The command is exercised through the definition it registers (a stub command
 * registry captures it) and the channel through the handler it hands to
 * Connection, so both are tested on the exact objects a real composition would
 * receive. The end-to-end path — a real `ctx.commands.execute()` and a real
 * browser panel — belongs to `smoke:behavior` and the client spec.
 */

import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import Commands, { type CommandDefinition } from '@deepseek-ai/dsh-commands'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthorityRpcError } from '../src/authority/protocol.ts'
import * as CommandModule from '../src/command.ts'
import * as IndexModule from '../src/index.ts'
import { stageAuthorityLaunch } from '../src/production/installed-authority.ts'
import { SshEnvironmentError } from '../src/remote/ssh-environment.ts'
import { parseFoldersCommand, renderRootsReport, revealAccepted, revealArgv } from '../src/command.ts'
import { PANEL_CHANNEL, type PanelRequest, type RootsView } from '../src/contract.ts'
import { SSH_SETTINGS_CHANNEL } from '../src/remote/personal-contract.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { loadWindowsBridgeDeployments } from '../src/remote/personal/windows-bridge-deployment.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { primaryKey } from '../src/roots.ts'
import type { RootStatus } from '../src/roots.ts'
import { mountRegistryStack, type RegistryStack, type RegistryStackOptions } from './support/registry-stack.ts'
import { createFixtureWorkspace, symlinkUnsupportedReason, type FixtureWorkspace } from './support/temp-workspace.ts'

let fixture: FixtureWorkspace
let storeRoot: string
let primary: string
let stacks: RegistryStack[] = []
let contexts: Context[] = []

/** The definitions the module registered on a stub command registry. */
const registered = new Map<string, CommandDefinition>()
/** The channel handler the module handed to the stub Connection. */
type PanelHandler = (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown>
const handlers = new Map<string, PanelHandler>()
/** Every argv the stub subprocess was asked to run. */
let spawned: string[][] = []

/** The session id panel tests send unless a case names another. */
const PANEL_SESSION = 's-1'

/** Mount a stack plus the stub registries the module needs. */
async function mount(options: {
  withPicker?: boolean
  withConnection?: boolean
  withSubprocess?: boolean
  spawnExitCode?: number
  /** Session id → cwd. `false` leaves the sessions service absent. */
  sessions?: Record<string, string> | Map<string, string> | false
  /** The `stat` the persisted-session probe consults; absent or `false` mounts no backend. */
  sessionPersistence?: { stat: (id: string, options?: { signal?: AbortSignal }) => Promise<unknown> } | false
  /** The row's config, as the patch supplies it (`dshHome` for isolate-profiles). */
  config?: { dshHome?: string }
  /** Overlay onto the registry row's own config (`remoteEnvironments` etc.). */
  registry?: Parameters<typeof mountRegistryStack>[1]
  /** TEST-ONLY registry seams (enumeration, WSL Bridge installer). */
  stack?: RegistryStackOptions
  /** A `workspaceFiles` service face; its `search` is the seam the search endpoint calls. */
  workspaceSearch?: (scope: unknown, request: unknown, signal: AbortSignal) => Promise<unknown>
} = {}): Promise<RegistryStack> {
  const stack = await mountRegistryStack(storeRoot, options.registry, options.stack)
  stacks.push(stack)
  const ctx = stack.ctx
  registered.clear()
  handlers.clear()
  spawned = []
  ctx.provide('commands', {
    register: (definition: CommandDefinition) => {
      registered.set(definition.name, definition)
      return () => {}
    },
  } as never)
  ctx.provide('sandboxPolicy', {
    resolve: () => ({ mode: 'workspace-write', workspaceRoot: primary }),
  } as never)
  if (options.withPicker === true) {
    ctx.provide('directoryPicker', {
      capability: () => ({ kind: 'native', pick: async () => join(fixture.base, 'picked') }),
    } as never)
  }
  if (options.withConnection === true) {
    // The channel registration waits for both services and reads the service
    // off the root context (see src/command.ts); both stubs land here because
    // this spec's context IS the root.
    ctx.provide('webServer', {} as never)
    ctx.provide('connection', {
      rpc: {
        handle: (channel: string, registeredHandler: PanelHandler) => {
          handlers.set(channel, registeredHandler)
          return async () => {}
        },
      },
    } as never)
  }
  if (options.withSubprocess === true) {
    ctx.provide('subprocess', {
      resolveExecutable: async (program: string) => `/usr/bin/${program}`,
      spawn: (spec: { argv: readonly string[] }) => {
        spawned.push([...spec.argv])
        return {
          done: Promise.resolve({ exitCode: options.spawnExitCode ?? 0, signal: null }),
          waitForExit: async () => true,
        }
      },
    } as never)
  }
  const fiber = await ctx.plugin(CommandModule, options.config ?? {})
  if (options.workspaceSearch !== undefined) {
    ctx.provide('workspaceFiles', { search: options.workspaceSearch } as never)
  }
  contexts.push(ctx)
  void fiber
  if (options.withConnection === true && options.sessions !== false) {
    await provideSessions(ctx, options.sessions ?? { [PANEL_SESSION]: primary })
  }
  if (options.sessionPersistence !== undefined && options.sessionPersistence !== false) {
    const persistence = options.sessionPersistence
    await ctx.plugin({
      name: 'sibling-session-persistence',
      apply(fiber: Context) {
        fiber.provide('sessionPersistence' as never, persistence as never)
      },
    })
  }
  return stack
}

/** Mount sessions as a sibling plugin so the lookup matches a real composition. */
async function provideSessions(
  ctx: Context,
  table: Record<string, string> | Map<string, string>,
): Promise<void> {
  await ctx.plugin({
    name: 'sibling-sessions',
    apply(fiber: Context) {
      fiber.provide('sessions', {
        get: (id: string) => {
          const cwd = table instanceof Map ? table.get(id) : table[id]
          return cwd === undefined ? undefined : { header: { cwd } }
        },
      } as never)
    },
  })
}

/** Run one command line through the registered definition. */
async function run(rawInput: string, name = 'workspace-folders', header: { cwd?: string } = { cwd: primary }): Promise<{ kind: string; text?: string }> {
  const definition = registered.get(name)
  if (definition === undefined) throw new Error(`the module registered no command named ${name}`)
  const result = await definition.handler({
    commandId: 'cmd-1',
    agent: { session: { header } },
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  } as never)
  return result as { kind: string; text?: string }
}

/** What one channel call answered. The value is shaped per endpoint. */
interface PanelAnswer {
  readonly ok: boolean
  readonly value?: Partial<RootsView> & Partial<{
    revealed: string
    root: string
    matches: readonly unknown[]
    truncated: boolean
    incomplete: boolean
  }>
  readonly error?: { code: string }
}

/** Call one panel endpoint through the registered channel handler. */
async function callPanel(endpoint: string, payload: unknown = {}): Promise<PanelAnswer> {
  const handler = handlers.get(PANEL_CHANNEL)
  if (handler === undefined) throw new Error('the module registered no panel channel')
  return await handler(endpoint, payload, new AbortController().signal) as PanelAnswer
}

beforeEach(() => {
  fixture = createFixtureWorkspace('command')
  storeRoot = join(fixture.base, 'storages')
  mkdirSync(storeRoot)
  primary = canonicalPath(fixture.workspace)
})

afterEach(async () => {
  const pending = stacks
  stacks = []
  contexts = []
  for (const stack of pending.reverse()) await stack.dispose()
  fixture.dispose()
})

describe('parseFoldersCommand', () => {
  it('defaults to list and trims', () => {
    expect(parseFoldersCommand('')).toEqual({ verb: 'list', rest: '' })
    expect(parseFoldersCommand('   ')).toEqual({ verb: 'list', rest: '' })
    expect(parseFoldersCommand('  list  ')).toEqual({ verb: 'list', rest: '' })
  })

  it('keeps a path with spaces whole', () => {
    expect(parseFoldersCommand('add /a b/c')).toEqual({ verb: 'add', rest: '/a b/c' })
    expect(parseFoldersCommand('alias 1 my folder')).toEqual({ verb: 'alias', rest: '1 my folder' })
  })

  it('accepts every subcommand', () => {
    for (const verb of ['list', 'add', 'remove', 'revoke', 'alias', 'alias-id', 'skills', 'access', 'reveal', 'sort', 'restore', 'confirm', 'cancel', 'isolate-profiles', 'help']) {
      expect(parseFoldersCommand(`${verb} x`).verb).toBe(verb)
    }
    expect(parseFoldersCommand('isolate-profiles --apply')).toEqual({ verb: 'isolate-profiles', rest: '--apply' })
  })

  it('returns the same bounded hint for unknown verbs in the parser and ordinary command', async () => {
    await mount()
    const message = 'unknown subcommand; try /workspace-folders help'
    for (const input of ['nope', 'x'.repeat(4096), '目录🌐'.repeat(512), 'bad\u001b[31mverb\u0007', '/synthetic/home/private', 'bad\r\nargument']) {
      expect(() => parseFoldersCommand(input)).toThrowError(expect.objectContaining({ code: 'invalid-ref', message }))
      expect(await run(input)).toEqual({ kind: 'error', text: '/workspace-folders: invalid-ref: ' + message })
    }
  })

  it('preserves only local RPC and root codes through both real managed command handlers', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(Commands)
      const get = vi.fn()
      ctx.provide('sessions', { get } as never)
      stageAuthorityLaunch(ctx, { profile: {}, supervisedEntry: true } as never)
      CommandModule.apply(ctx)
      const agent = { session: { id: 'session', append: () => {} } }
      const message = 'synthetic failure /synthetic/home/private'
      const failures: [unknown, string][] = [
        [new AuthorityRpcError('authority-disconnected', message), 'authority-disconnected'],
        [new AuthorityRpcError('duplicate', message), 'duplicate'],
        ...['unknown-code', 'constructor', '__proto__', 'duplicate\npath', message, 'x'.repeat(675)]
          .map((code): [unknown, string] => [new AuthorityRpcError(code, message), 'authority-unavailable']),
        [Object.assign(new Error(message), { code: 'duplicate' }), 'authority-unavailable'],
        [new Error(message), 'authority-unavailable'],
      ]
      for (const [failure, expected] of failures) {
        get.mockImplementation(() => { throw failure })
        for (const line of ['/workspace-folders list', '/add-dirs /synthetic/root']) {
          const answer = await ctx.commands.execute(agent as never, line, [], AbortSignal.timeout(5000))
          expect(answer?.result).toMatchObject({ kind: 'error', text: '/workspace-folders: ' + expected })
        }
      }
      expect(get).toHaveBeenCalledTimes(failures.length * 2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('bounds ordinary rejection text and preserves actionable hints without exposing the input', async () => {
    const stack = await mount()
    const before = await run('list')
    const input = '/synthetic/home/' + '目录'.repeat(675) + '\u0007'
    for (const [verb, hint] of [
      ['isolate-profiles', 'invalid-ref: isolate-profiles accepts only --apply or nothing'],
      ['remove', 'not-found: run /workspace-folders list and check the root reference'],
      ['access 1', 'invalid-ref: use a root reference and inherit, read-only, or read-write'],
      ['cancel', 'not-found: no matching pending workspace-folder plan'],
      ['restore', 'confirmation-required: restore requires a trusted local Host confirmation'],
      ['confirm', 'confirmation-required: confirm requires a trusted local Host confirmation'],
    ]) {
      expect(await run(verb + ' ' + input)).toEqual({ kind: 'error', text: '/workspace-folders: ' + hint })
    }
    const refresh = vi.spyOn(stack.registry, 'refresh')
    try {
      for (const error of [new Error(input), new AuthorityRpcError('unknown-code', input), input]) {
        refresh.mockRejectedValueOnce(error)
        expect(await run('list')).toEqual({ kind: 'error', text: '/workspace-folders: registry-error: check registry status before another change' })
      }
    } finally { refresh.mockRestore() }
    expect(await run('list')).toEqual(before)
  })
})

describe('renderRootsReport', () => {
  const status = (over: Partial<RootStatus> & { path: string }): RootStatus => ({
    id: 'id-1' as RootStatus['id'],
    addedAt: '2026-09-12T00:00:00.000Z',
    state: 'available',
    access: 'read-write',
    ...over,
  })

  it('reports the primary root, an empty list, and how to add one', () => {
    const text = renderRootsReport('/ws', [])
    expect(text).toContain('Workspace root (primary; access follows the current sandbox mode): /ws')
    expect(text).toContain('No additional roots')
  })

  it('numbers additional roots from 1 and shows aliases and states', () => {
    const text = renderRootsReport('/ws', [
      status({ path: '/extra', alias: 'payments' }),
      status({ path: '/gone', state: 'missing', detail: 'the directory is not present right now' }),
      status({ path: '/nested', state: 'invalid', detail: 'overlaps /extra' }),
    ])
    expect(text).toContain('  1 /extra [payments] (read-write)')
    expect(text).toContain('  2 /gone (read-write) (missing:')
    expect(text).toContain('  3 /nested (read-write) (invalid:')
    expect(text).toContain('Writable additional roots: 1 of 3.')
    expect(text).toContain('2 root(s) are registered but not writable right now')
  })

  it('explains an unusable store instead of showing an empty list', () => {
    const text = renderRootsReport('/ws', [], 'multi_root_workspace: file is not valid JSON')
    expect(text).toContain('Root registry unavailable:')
    expect(text).not.toContain('No additional roots')
    expect(text).not.toContain('multi_root_workspace')
  })

  it('reports the configured limit and warns on a historical over-limit store', () => {
    const statuses = [status({ path: '/a' }), status({ path: '/b' }), status({ path: '/c' })]
    const text = renderRootsReport('/ws', statuses, undefined, 16)
    expect(text).toContain('3 of 16 additional roots.')
    expect(text).not.toContain('exceeds the configured limit')

    const over = renderRootsReport('/ws', statuses, undefined, 2)
    expect(over).toContain('3 of 2 additional roots.')
    expect(over).toContain('exceeds the configured limit of 2')
  })
})

describe('revealArgv', () => {
  it('uses the platform file manager', () => {
    expect(revealArgv('darwin', '/tmp/x')).toEqual(['open', '-R', '/tmp/x'])
    expect(revealArgv('win32', 'C:\\x')).toEqual(['explorer', '/select,C:\\x'])
    expect(revealArgv('linux', '/tmp/x')).toEqual(['xdg-open', '/tmp/x'])
  })
})

describe('revealAccepted', () => {
  it('treats explorer exit code 1 as success on Windows only', () => {
    // explorer.exe answers 1 even when it did select the item.
    expect(revealAccepted('win32', 0)).toBe(true)
    expect(revealAccepted('win32', 1)).toBe(true)
    expect(revealAccepted('win32', 2)).toBe(false)
    for (const platform of ['darwin', 'linux'] as const) {
      expect(revealAccepted(platform, 0)).toBe(true)
      expect(revealAccepted(platform, 1)).toBe(false)
    }
    expect(revealAccepted('win32', null)).toBe(false)
  })
})

describe('the /add-dirs alias', () => {
  it('never substitutes the policy root for a missing or relative session origin', async () => {
    const stack = await mount()
    const add = vi.spyOn(stack.ctx.multiRootRegistry, 'add')
    for (const header of [{}, { cwd: '' }, { cwd: 'relative' }]) {
      expect((await run('help', 'workspace-folders', header)).kind).toBe('success')
      expect((await run('list', 'workspace-folders', header)).kind).toBe('error')
      expect((await run(fixture.base, 'add-dirs', header)).kind).toBe('error')
    }
    expect(add).not.toHaveBeenCalled()
  })

  it('registers an add-only command with its own input hint', async () => {
    await mount()
    expect(registered.get('add-dirs')).toMatchObject({
      name: 'add-dirs',
      description: expect.stringContaining('/workspace-folders add'),
      input: { hint: '[absolute path] [--inherit|--read-only|--read-write]' },
    })
    expect(registered.has('add-dir')).toBe(false)
  })

  it.each(['', '--inherit', '--read-only', '--read-write'])(
    'shares quoted paths, access flags and the root table with the canonical command: %s',
    async flag => {
      const stack = await mount()
      const extra = join(fixture.base, 'with space')
      mkdirSync(extra)

      const added = await run(`  "${extra}" ${flag}  `, 'add-dirs')
      expect(added.kind).toBe('success')
      expect(added.text).toContain(`(${flag === '' ? 'inherit' : flag.slice(2)})`)
      expect((await run('list')).text).toBe(added.text)
      expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([canonicalPath(extra)])
      expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).writableRoots).toEqual(flag === '--read-only' ? [] : [canonicalPath(extra)])

      const duplicate = await run(`add "${extra}"`)
      expect(duplicate.kind).toBe('error')
      expect(duplicate.text).toContain('duplicate')
      expect((await run('remove 1')).kind).toBe('success')
      expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])
    },
  )

  it.each(['relative/dir', '--invalid-access', 'remove 1'])(
    'returns the same validation error as the canonical add without executing another verb: %s',
    async input => {
      const stack = await mount()
      expect(await run(input, 'add-dirs')).toEqual(await run(`add ${input}`))
      expect((await run(input, 'add-dirs')).kind).toBe('error')
      expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])
    },
  )

  it('uses the same picker and no-picker failure when the path is omitted', async () => {
    const stack = await mount({ withPicker: true })
    const picked = join(fixture.base, 'picked')
    mkdirSync(picked)
    const added = await run('--read-only', 'add-dirs')
    expect(added.kind).toBe('success')
    expect(added.text).toContain(`${canonicalPath(picked)} (read-only)`)
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).writableRoots).toEqual([])

    await mount()
    const withoutPicker = await run('', 'add-dirs')
    expect(withoutPicker.kind).toBe('error')
    expect(withoutPicker).toEqual(await run('add'))
  })

  it('preserves a withheld root\'s read-only access when re-added without a flag', async () => {
    const stack = await mount()
    const extra = join(fixture.base, 'revived')
    mkdirSync(extra)
    await run(`add ${extra} --read-only`)
    rmSync(extra, { recursive: true, force: true })
    await run('list')
    mkdirSync(extra)

    const revived = await run(extra, 'add-dirs')
    expect(revived.kind).toBe('success')
    expect(revived.text).toContain(`${canonicalPath(extra)} (read-only)`)
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).writableRoots).toEqual([])
  })
})

describe('the /workspace-folders command', () => {
  it('attaches both settings to a late TUI service and withdraws them when it leaves', async () => {
    const { ctx } = await mount()
    const dispose = vi.fn()
    const register = vi.fn(() => dispose)
    const tui = await ctx.plugin({
      apply(scope: Context) {
        scope.provide('tuiSettingsSections', { register } as never)
      },
    })
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1))
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      ns: 'multi-root-skills',
      fields: [
        expect.objectContaining({ path: ['enabled'], kind: 'boolean' }),
        expect.objectContaining({ path: ['preferEnhanced'], kind: 'boolean', label: expect.stringContaining('restart required'), hint: expect.stringContaining('restarting the DSH host') }),
      ],
    }))
    await tui.dispose()
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1))
    expect(registered.has('workspace-folders')).toBe(true)
  })

  it('registers the command with a hint and an English description', async () => {
    await mount()
    const definition = registered.get('workspace-folders')
    expect(definition?.name).toBe('workspace-folders')
    expect(definition?.description.length).toBeGreaterThan(0)
    expect(definition?.input?.hint).toContain('add')
  })

  it('lists, adds, aliases, moves nothing, removes, and reveals', async () => {
    const stack = await mount({ withSubprocess: true })
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)

    expect((await run('list')).text).toContain('No additional roots')
    const added = await run(`add ${extra}`)
    expect(added.kind).toBe('success')
    expect(added.text).toContain(canonicalPath(extra))
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([canonicalPath(extra)])

    const aliased = await run(`alias 1 payments`)
    expect(aliased.text).toContain('[payments]')

    const cleared = await run('alias 1')
    expect(cleared.text).not.toContain('[payments]')

    const revealed = await run('reveal 1')
    expect(revealed.kind).toBe('success')
    // The file manager is the platform's (open / explorer / xdg-open): the argv
    // under test is compared with the argv the plugin computes for THIS host.
    const argvUnderTest = revealArgv(process.platform, canonicalPath(extra))
    expect(spawned[0]?.slice(1)).toEqual([...argvUnderTest.slice(1)])

    const removed = await run('remove 1')
    expect(removed.text).toContain('No additional roots')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])
  })

  it('sorts quoted paths and ordinal references without losing grants', async () => {
    const stack = await mount()
    const a = join(fixture.base, 'first root')
    const b = join(fixture.base, 'second root')
    for (const dir of [a, b]) {
      mkdirSync(dir)
      expect((await run(`add "${dir}"`)).kind).toBe('success')
    }
    const roots = () => stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots
    expect((await run(`sort "${b}" before 1`)).kind).toBe('success')
    expect(roots()).toEqual([canonicalPath(b), canonicalPath(a)])
    expect((await run('sort 1')).kind).toBe('success')
    expect(roots()).toEqual([canonicalPath(a), canonicalPath(b)])
    expect(await run('sort')).toMatchObject({ kind: 'error', text: expect.stringContaining('invalid-ref') })
    expect(await run('sort 2 before 99')).toMatchObject({ kind: 'error' })
    expect(roots()).toEqual([canonicalPath(a), canonicalPath(b)])
  })

  it('rejects missing and forged plan references before touching the registry', async () => {
    const stack = await mount()
    for (const verb of ['cancel', 'restore', 'confirm']) {
      expect(await run(verb)).toMatchObject({ kind: 'error', text: expect.stringContaining('missing:') })
      const code = verb === 'cancel' ? 'not-found:' : 'confirmation-required:'
      expect(await run(verb + ' forged')).toMatchObject({ kind: 'error', text: expect.stringContaining(code) })
    }
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])
  })

  it('accepts a quoted path and a path reference', async () => {
    const stack = await mount()
    const spaced = join(fixture.base, 'with space')
    mkdirSync(spaced)

    expect((await run(`add "${spaced}"`)).kind).toBe('success')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([canonicalPath(spaced)])
    expect((await run(`remove "${spaced}"`)).kind).toBe('success')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])
  })

  it('reports failures as error results with the stable code', async () => {
    await mount()
    const missing = join(fixture.base, 'nope')

    const missingResult = await run(`add ${missing}`)
    expect(missingResult.kind).toBe('error')
    expect(missingResult.text).toContain('missing')

    const relative = await run('add relative/dir')
    expect(relative.kind).toBe('error')
    expect(relative.text).toContain('not-absolute')

    const unknownRef = await run('remove 7')
    expect(unknownRef.kind).toBe('error')
    expect(unknownRef.text).toContain('not-found')

    const badVerb = await run('frobnicate')
    expect(badVerb.kind).toBe('error')
    expect(badVerb.text).toContain('unknown subcommand')
  })

  it('refuses to add the workspace root itself', async () => {
    await mount()
    const result = await run(`add ${primary}`)
    expect(result.kind).toBe('error')
    expect(result.text).toContain('equals-primary')
  })

  it('uses the composed picker when no path is given, and reports when there is none', async () => {
    await mount({ withPicker: true })
    const picked = join(fixture.base, 'picked')
    mkdirSync(picked)
    const withPicker = await run('add')
    expect(withPicker.kind).toBe('success')
    expect(withPicker.text).toContain(canonicalPath(picked))

    await mount()
    const withoutPicker = await run('add')
    expect(withoutPicker.kind).toBe('error')
    expect(withoutPicker.text).toContain('no directory was selected')
  })

  it('re-checks the directories on every list, so a vanished root stops being writable', async () => {
    const stack = await mount()
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    await run(`add ${extra}`)
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([canonicalPath(extra)])

    rmSync(extra, { recursive: true, force: true })
    const gone = await run('list')
    expect(gone.text).toContain('missing')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])

    mkdirSync(extra)
    const back = await run('list')
    expect(back.text).not.toContain('missing')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([canonicalPath(extra)])
  })

  it('explains itself on help', async () => {
    await mount()
    const text = (await run('help')).text ?? ''
    expect(text).toContain('/workspace-folders add')
    expect(text).toContain('/add-dirs')
    expect(text).toContain('alias')
    expect(text).toContain('revoke')
    expect(text).toContain('sort')
    expect(text).toContain('restore')
    expect(text).toContain('confirm')
    expect(text).toContain('cancel')
    expect(text).toContain('isolate-profiles')
  })

  it('refuses confirm without a trusted local interaction', async () => {
    await mount()
    const answer = await run('confirm forged-plan')
    expect(answer.kind).toBe('error')
    expect(answer.text).toContain('/workspace-folders: confirmation-required:')
  })

  it('isolate-profiles reports the home, the profiles, and the scan counts — read-only by default', async () => {
    const dshHome = join(fixture.base, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'default')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dsh: { profile: {} } }))
    await mount({ config: { dshHome } })

    const check = await run('isolate-profiles')
    expect(await run('isolate-profiles', 'workspace-folders', {})).toEqual(check)
    expect(check.kind).toBe('success')
    expect(check.text).toContain('isolate-profiles')
    expect(check.text).toContain(canonicalPath(dshHome))
    expect(check.text).toContain('default: packageImportMethod is unset')
    expect(check.text).toMatch(/scanned \d+ dirs\/\d+ files, \d+ multi-link files, \d+ uninspectable/)
    expect(check.text).toContain('--apply')
    // Read-only: nothing was written.
    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).not.toContain('copy')
    expect(() => readFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'utf8')).toThrow()
  })

  it('isolate-profiles --apply writes the copy import and prints the remediation', async () => {
    const dshHome = join(fixture.base, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'main')
    mkdirSync(join(profileDir, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dsh: { profile: {} } }))
    writeFileSync(join(profileDir, 'node_modules', 'dep', 'index.js'), 'dep')
    await mount({ config: { dshHome } })

    const applied = await run('isolate-profiles --apply')
    expect(applied.kind).toBe('success')
    expect(applied.text).toContain('main: written')
    expect(applied.text).toContain('Remove-Item -Recurse -Force')
    expect(applied.text).toContain(`pnpm --dir '${join(canonicalPath(dshHome), 'profiles', 'main')}' install`)
    expect(applied.text).toContain('does not isolate existing dependencies')
    expect(applied.text).toContain('no automatic reset')
    expect(readFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'utf8')).toContain('packageImportMethod: copy')

    const again = await run('isolate-profiles')
    expect(again.text).toContain('main: packageImportMethod: copy')
  })

  it('isolate-profiles rejects any argument other than --apply', async () => {
    const dshHome = join(fixture.base, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    await mount({ config: { dshHome } })
    for (const input of ['isolate-profiles --force', 'isolate-profiles --apply --apply', 'isolate-profiles extra']) {
      const result = await run(input)
      expect(result.kind, input).toBe('error')
      expect(result.text, input).toContain('invalid-ref')
    }
  })

  it('isolate-profiles fails clearly when dshHome is missing or not absolute', async () => {
    await mount()
    const missing = await run('isolate-profiles')
    expect(missing.kind).toBe('error')
    expect(missing.text).toContain('config-invalid')
    expect(missing.text).toContain('dshHome')

    await mount({ config: { dshHome: 'relative/home' } })
    const relative = await run('isolate-profiles')
    expect(relative.kind).toBe('error')
    expect(relative.text).toContain('config-invalid')
  })

  it('isolate-profiles has no panel endpoint — the channel still rejects it', async () => {
    await mount({ withConnection: true })
    const answer = await callPanel('isolate-profiles', { sessionId: PANEL_SESSION })
    expect(answer.ok).toBe(false)
    expect(answer.error?.code).toBe('panel/bad-request')
  })
})

describe('the panel channel', () => {
  it('registers nothing when no host Connection is composed', async () => {
    await mount()
    expect(handlers.size).toBe(0)
  })

  it('lists, adds, aliases, moves, reveals, and removes through ids', async () => {
    await mount({ withConnection: true, withSubprocess: true })
    const first = join(fixture.base, 'first')
    const second = join(fixture.base, 'second')
    mkdirSync(first)
    mkdirSync(second)
    const payload: PanelRequest = { sessionId: PANEL_SESSION }

    const empty = await callPanel('list', payload)
    expect(empty.ok).toBe(true)
    expect(empty.value?.primaryRoot).toBe(primary)
    expect(empty.value?.roots).toEqual([])

    await callPanel('add', { ...payload, path: first, alias: 'one' })
    const added = await callPanel('add', { ...payload, path: second })
    expect(added.value?.roots.map(root => root.path)).toEqual([canonicalPath(first), canonicalPath(second)])
    expect(added.value?.roots[0]?.alias).toBe('one')

    const firstId = added.value?.roots[0]?.id ?? ''
    const secondId = added.value?.roots[1]?.id ?? ''
    const renamed = await callPanel('alias', { ...payload, id: firstId, alias: 'renamed' })
    expect(renamed.value?.roots[0]?.alias).toBe('renamed')

    const moved = await callPanel('move', { ...payload, id: secondId, beforeId: firstId })
    expect(moved.value?.roots.map(root => root.path)).toEqual([canonicalPath(second), canonicalPath(first)])

    const revealed = await callPanel('reveal', { ...payload, id: firstId })
    expect(revealed.ok).toBe(true)
    // This endpoint answers with the revealed path, NOT with a roots view: the
    // panel parses the two differently, so the host must not blur them.
    expect(revealed.value).toEqual({ revealed: canonicalPath(first) })
    expect(revealed.value?.roots).toBeUndefined()
    expect(spawned).toHaveLength(1)

    const removed = await callPanel('remove', { ...payload, id: firstId })
    expect(removed.value?.roots.map(root => root.path)).toEqual([canonicalPath(second)])
  })

  it('isolates grants and refreshes across live sessions with different primary roots', async () => {
    const other = join(fixture.base, 'other')
    const first = join(fixture.base, 'first')
    const second = join(fixture.base, 'second')
    for (const path of [other, first, second]) mkdirSync(path)
    const a = { sessionId: PANEL_SESSION }
    const b = { sessionId: 'other-session' }
    await mount({ withConnection: true, sessions: {
      [a.sessionId]: primary,
      [b.sessionId]: canonicalPath(other),
    } })

    const added = await callPanel('add', { ...a, path: first })
    const id = added.value?.roots?.[0]?.id
    expect(id).toBeTruthy()
    expect((await callPanel('list', b)).value?.roots).toEqual([])
    const peer = await callPanel('add', { ...b, path: second })
    expect(peer.value?.roots).toHaveLength(1)
    const peerId = peer.value?.roots?.[0]?.id
    expect(peerId).toBeTruthy()
    expect(peerId).not.toBe(id)
    const refused = await callPanel('remove', { ...b, id })
    expect(refused).toMatchObject({ ok: false, error: { code: 'not-found' } })

    rmSync(first, { recursive: true })
    const [left, right] = await Promise.all([callPanel('list', a), callPanel('list', b)])
    expect(left.value).toMatchObject({
      primaryRoot: primary,
      roots: [{ id, state: 'missing' }],
    })
    expect(right.value).toMatchObject({
      primaryRoot: canonicalPath(other),
      roots: [{ id: peerId, path: canonicalPath(second), state: 'available' }],
    })
    expect((await callPanel('remove', { ...b, id: peerId })).value?.roots).toEqual([])
  })

  it('derives the workspace root from the live session and never from a client path', async () => {
    const sessionRoot = canonicalPath(join(fixture.base, 'session-workspace'))
    mkdirSync(sessionRoot)
    await mount({ withConnection: true, sessions: { [PANEL_SESSION]: sessionRoot } })

    const view = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(view.ok).toBe(true)
    expect(view.value?.primaryRoot).toBe(sessionRoot)

    const missing = await callPanel('list', {})
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe('panel/bad-request')

    const emptyId = await callPanel('list', { sessionId: '' })
    expect(emptyId.ok).toBe(false)
    expect(emptyId.error?.code).toBe('invalid-arguments')

    const unknown = await callPanel('list', { sessionId: 'unknown' })
    expect(unknown.ok).toBe(false)
    expect(unknown.error?.code).toBe('session-not-found')

    const spoof = await callPanel('list', { sessionId: PANEL_SESSION, primaryRoot: primary })
    expect(spoof.ok).toBe(false)
    expect(spoof.error?.code).toBe('invalid-arguments')
  })

  it('answers the remote section from the control plane and refuses remote actions while it is off', async () => {
    await mount({ withConnection: true })
    const listed = await callPanel('remotes', { sessionId: PANEL_SESSION })
    expect(listed.ok).toBe(true)
    expect(listed.value).toMatchObject({ status: { state: 'disabled' }, endpoints: [] })
    const add = await callPanel('addRemote', { sessionId: PANEL_SESSION, environmentId: 'build', rootId: 'app' })
    expect(add.ok).toBe(false)
    expect(add.error?.code).toBe('remote-unavailable')
    // The primary root is host-derived; a client-named path is out of contract.
    const spoof = await callPanel('remotes', { sessionId: PANEL_SESSION, primaryRoot: '/elsewhere' })
    expect(spoof.error?.code).toBe('panel/bad-request')
  })

  it.skipIf(process.platform !== 'win32')('manages the Windows SSH initiator only through the scoped settings CAS API', async () => {
    const personalPath = join(fixture.base, 'private', 'remote-personal.json')
    const credentialRoot = join(fixture.base, 'remote-credentials')
    await saveWindowsInitiatorSelection(personalPath, 0, null)
    await mount({ withConnection: true, sessions: false,
      registry: { remoteEnvironments: { enabled: true, mode: 'personal', personalPath, credentialRoot,
        wslRuntimePaths: { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64) } } } } },
      // Without a seam the stack mounts the bare Registry and the picker would
      // enumerate this machine's real distributions; pin the installed set.
      stack: { listWslDistributionsForTesting: async () => [] },
    })
    const handle = handlers.get(SSH_SETTINGS_CHANNEL)!
    const call = async (endpoint: string, payload: object = {}) => await handle(endpoint, payload, new AbortController().signal) as never as { ok: boolean; value?: any; error?: { code?: string } }

    await expect(call('sshState')).resolves.toMatchObject({
      ok: true,
      value: { revision: 0, linked: false, bindings: [], environments: [], credentials: [] },
    })

    const initial = await call('status')
    expect(initial.ok).toBe(true)
    expect(initial.value.initiator).toMatchObject({
      revision: 1,
      selection: null,
      effective: null,
      wslDistributions: ['Ubuntu 24.04'],
    })
    // Names are a Settings projection only: trusted runtime paths and pins stay Host-side.
    expect(JSON.stringify(initial.value.initiator)).not.toContain('/opt/')
    expect(JSON.stringify(initial.value.initiator)).not.toContain('a'.repeat(32))
    expect(JSON.stringify(initial.value.initiator)).not.toContain('b'.repeat(64))

    const selected = await call('sshInitiatorSelect', { revision: 1, choice: { kind: 'windows-openssh' } })
    expect(selected.ok).toBe(true)
    expect(selected.value).toMatchObject({
      revision: 2,
      selection: { kind: 'windows-openssh' },
      wslDistributions: ['Ubuntu 24.04'],
    })

    const stale = await call('sshInitiatorSelect', { revision: 1, choice: null })
    expect(stale.ok).toBe(false)
    expect(stale.error?.code).toBe('personal-config-conflict')

    const malformed = await call('sshInitiatorSelect', { revision: 2, choice: { kind: 'wsl', distribution: ' Debian' } })
    expect(malformed.ok).toBe(false)
    expect(malformed.error?.code).toBe('panel/bad-request')

    const untrusted = await call('sshInitiatorSelect', { revision: 2, choice: { kind: 'wsl', distribution: 'Debian' } })
    expect(untrusted.ok).toBe(false)
    expect(untrusted.error?.code).toBe('wsl-distribution-untrusted')

    // A stored choice is not admission; after clearing it, no backend can Link.
    await expect(call('sshInitiatorSelect', { revision: 2, choice: null }))
      .resolves.toMatchObject({ ok: true, value: { revision: 3, selection: null } })
    await expect(call('sshConfigLink')).resolves.toMatchObject({ ok: false, error: { code: 'windows-initiator-unset' } })
  })

  it.skipIf(process.platform !== 'win32')('enumerates installed WSL distributions and records a Host-minted Bridge deployment', async () => {
    const personalPath = join(fixture.base, 'private-wsl', 'remote-personal.json')
    const credentialRoot = join(fixture.base, 'remote-credentials-wsl')
    await saveWindowsInitiatorSelection(personalPath, 0, null)
    const pinned = { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64) }
    await mount({ withConnection: true, sessions: false,
      registry: { remoteEnvironments: { enabled: true, mode: 'personal', personalPath, credentialRoot } },
      stack: {
        listWslDistributionsForTesting: async () => ['Ubuntu'],
        wslBridgeInitializerForTesting: async () => pinned,
      },
    })
    const handle = handlers.get(SSH_SETTINGS_CHANNEL)!
    const call = async (endpoint: string, payload: object = {}) => await handle(endpoint, payload, new AbortController().signal) as never as { ok: boolean; value?: any; error?: { code?: string } }

    const initial = await call('status')
    expect(initial.ok).toBe(true)
    expect(initial.value.initiator).toMatchObject({ wslDistributions: ['Ubuntu'], initializedDistributions: [] })

    const unknown = await call('sshInitiatorInitialize', { distribution: 'Debian', node: '/usr/bin/node', ssh: '/usr/bin/ssh', npm: '/usr/bin/npm' })
    expect(unknown.ok).toBe(false)
    expect(unknown.error?.code).toBe('wsl-distribution-untrusted')

    const relativePath = await call('sshInitiatorInitialize', { distribution: 'Ubuntu', node: 'node', ssh: '/usr/bin/ssh', npm: '/usr/bin/npm' })
    expect(relativePath.ok).toBe(false)
    expect(relativePath.error?.code).toBe('wsl-deployment-invalid')

    const deployed = await call('sshInitiatorInitialize', { distribution: 'Ubuntu', node: '/usr/bin/node', ssh: '/usr/bin/ssh', npm: '/usr/bin/npm' })
    expect(deployed.ok).toBe(true)
    expect(deployed.value).toMatchObject({ wslDistributions: ['Ubuntu'], initializedDistributions: ['Ubuntu'] })
    // The view never exposes the pin, its tree hash, or the runtime paths.
    expect(JSON.stringify(deployed.value)).not.toContain('a'.repeat(32))
    expect(JSON.stringify(deployed.value)).not.toContain('b'.repeat(64))
    expect(JSON.stringify(deployed.value)).not.toContain('/usr/bin/')
    expect(loadWindowsBridgeDeployments(personalPath).deployments.Ubuntu)
      .toEqual({ ...pinned, node: '/usr/bin/node', ssh: '/usr/bin/ssh' })
  })

  it.skipIf(process.platform === 'win32')('keeps the Windows initiator settings endpoint closed on POSIX', async () => {
    const personalPath = join(fixture.base, 'remote-personal.json')
    const credentialRoot = join(fixture.base, 'remote-credentials')
    await mount({ withConnection: true, sessions: false,
      registry: { remoteEnvironments: { enabled: true, mode: 'personal', personalPath, credentialRoot } },
    })
    const handle = handlers.get(SSH_SETTINGS_CHANNEL)!
    const call = async (endpoint: string, payload: object = {}) => await handle(endpoint, payload, new AbortController().signal) as never as { ok: boolean; value?: any; error?: { code?: string } }
    const status = await call('status')
    expect(status.ok).toBe(true)
    expect(status.value.initiator).toBeUndefined()
    const selected = await call('sshInitiatorSelect', { revision: 0, choice: { kind: 'windows-openssh' } })
    expect(selected.ok).toBe(false)
    expect(selected.error?.code).toBe('remote-personal-unavailable')
  })

  it.skipIf(process.platform === 'win32')('manages SSH connections from settings without a session and rejects workspace operations', async () => {
    const personalPath = join(fixture.base, 'remote-personal.json')
    const credentialRoot = join(fixture.base, 'remote-credentials')
    await mount({ withConnection: true, sessions: false,
      registry: { remoteEnvironments: { enabled: true, mode: 'personal', personalPath, credentialRoot } },
    })
    const handle = handlers.get(SSH_SETTINGS_CHANNEL)!
    const call = async (endpoint: string, payload: object = {}) => await handle(endpoint, payload, new AbortController().signal)
    await expect(call('status')).resolves.toMatchObject({ ok: true, value: { custodyMode: 'personal', status: { state: 'ready' } } })
    await expect(call('sshState')).resolves.toMatchObject({ ok: true, value: { bindings: [], credentials: [] } })
    await expect(call('sshCredentialPassword', { label: 'setup', password: 'test-secret' }))
      .resolves.toMatchObject({ ok: true, value: { bindings: [], credentials: [{ label: 'setup', kind: 'password' }] } })
    for (const endpoint of ['sshBindingSave', 'sshBindingRemove', 'sshListDirectories', 'addRemote', 'removeRemote']) {
      await expect(call(endpoint)).resolves.toMatchObject({ ok: false, error: { code: 'panel/bad-request' } })
    }
    await expect(call('sshState', { sessionId: 'spoofed' })).resolves.toMatchObject({ ok: false, error: { code: 'panel/bad-request' } })
    await expect(callPanel('sshState')).resolves.toMatchObject({ ok: false, error: { code: 'panel/bad-request' } })
  })

  it('projects the personal user@host:port target into the remote panel row', async () => {
    const personalPath = join(fixture.base, 'remote-personal.json')
    const credentialRoot = join(fixture.base, 'remote-credentials')
    mkdirSync(credentialRoot, { recursive: true })
    writeFileSync(personalPath, JSON.stringify({
      schemaVersion: 1,
      revision: 0,
      environments: [{
        environmentId: 'dev-box',
        platform: 'linux',
        endpoint: { hostname: 'dev.example', port: 2222, user: 'deploy' },
        credential: { kind: 'ssh-config', alias: 'dev' },
        hostKey: `SHA256:${'A'.repeat(43)}`,
        helper: null,
        workspace: '/srv/app',
      }],
      bindings: [{ primary, environmentId: 'dev-box', rootId: 'app', path: '/srv/app', actions: ['read', 'write'] }],
    }), { mode: 0o600 })
    await mount({
      withConnection: true,
      sessions: { [PANEL_SESSION]: primary },
      registry: { remoteEnvironments: { enabled: true, mode: 'personal', personalPath, credentialRoot } },
    })
    const listed = await callPanel('remotes', { sessionId: PANEL_SESSION })
    expect(listed.ok).toBe(true)
    if (process.platform === 'win32') {
      expect(listed.value).toMatchObject({ status: { state: 'platform-deferred' }, custodyMode: 'personal', endpoints: [] })
      return
    }
    expect(listed.value).toMatchObject({
      status: { state: 'ready' },
      custodyMode: 'personal',
      endpoints: [{
        environmentId: 'dev-box',
        target: 'ssh://deploy@dev.example:2222',
        path: '/srv/app',
      }],
    })
  })

  it('formats the row target from the personal endpoint or the deployment manifest', () => {
    // Deployment manifests carry an account and an SSH host alias, no port.
    expect(CommandModule.remoteTargetOf({ account: 'builder', connection: { host: 'build-host' } }))
      .toBe('ssh://builder@build-host')
    // Personal environments resolve the exact user@host:port at scan time.
    expect(CommandModule.remoteTargetOf(
      { account: 'deploy', connection: { host: 'dsh-env' } },
      { endpoint: { user: 'deploy', hostname: 'prod.internal', port: 2222 } },
    )).toBe('ssh://deploy@prod.internal:2222')
    expect(CommandModule.remoteTargetOf(
      { account: 'builder', connection: { host: 'build-host' } },
      { endpoint: { user: 'deploy', hostname: '2001:db8::4', port: 2222 } },
    )).toBe('ssh://deploy@[2001:db8::4]:2222')
  })

  it('rejects a panel call when the session disappears during the request', async () => {
    const table = new Map<string, string>([[PANEL_SESSION, primary]])
    await mount({ withConnection: true, sessions: table })

    const listed = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(listed.ok).toBe(true)
    expect(listed.value?.primaryRoot).toBe(primary)

    table.delete(PANEL_SESSION)
    const gone = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(gone.ok).toBe(false)
    expect(gone.error?.code).toBe('session-not-found')
  })

  it('rejects a panel call when the sessions service is absent', async () => {
    await mount({ withConnection: true, sessions: false })
    const result = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('session-not-found')
  })

  it('passes personal-domain error codes through dispatch instead of laundering them', async () => {
    // A malformed personal config makes sshState throw ManifestError; its
    // stable code must survive the channel so the client can localize it —
    // collapsing to panel/internal is the failure this regression watches.
    // Windows reads the same malformed bytes through the protected store;
    // what must never appear is panel/internal or the local fixture path.
    const personalPath = process.platform === 'win32' ? join(fixture.base, 'private', 'personal.json') : join(fixture.base, 'personal.json')
    if (process.platform === 'win32') {
      const files = openWindowsPersonalFiles(personalPath, true)
      try {
        files.writeBytes(personalPath, Buffer.from('{ not json'))
      } finally {
        files.close()
      }
    } else {
      writeFileSync(personalPath, '{ not json', { mode: 0o600 })
    }
    const stack = await mount({
      withConnection: true,
      registry: { remoteEnvironments: { enabled: true, mode: 'personal', personalPath, credentialRoot: join(fixture.base, 'cred') } },
    })
    expect(stack.registry.remoteMode).toBe('personal')
    const answer = await callPanel('sshState', { sessionId: PANEL_SESSION })
    expect(answer.ok).toBe(false)
    expect(answer.error?.code).toBe('invalid-manifest')
    if (process.platform === 'win32') expect(JSON.stringify(answer.error)).not.toContain(JSON.stringify(fixture.base).slice(1, -1))
  })

  it('relays helper-outdated from remotes.add instead of laundering it', async () => {
    const stack = await mount({ withConnection: true })
    vi.spyOn(stack.registry, 'addRemote').mockRejectedValue(new SshEnvironmentError('helper-outdated', 'reinstall the Helper'))
    const answer = await callPanel('addRemote', { sessionId: PANEL_SESSION, environmentId: 'dev-box', rootId: 'app' })
    expect(answer.ok).toBe(false)
    expect(answer.error?.code).toBe('helper-outdated')
    expect(answer.error?.message).toContain('reinstall')
  })

  it('reports session-not-live when the session persists but is not live in this process', async () => {
    // A persisted session another Host still owns (or one still resuming)
    // never enters this process's SessionStore; `stat` proves it exists, so
    // the failure is classified by existence, not by the live lookup alone.
    await mount({
      withConnection: true,
      sessions: { [PANEL_SESSION]: primary },
      sessionPersistence: { stat: async id => id === 's-held' ? { header: { cwd: primary } } : undefined },
    })

    const held = await callPanel('list', { sessionId: 's-held' })
    expect(held.ok).toBe(false)
    expect(held.error?.code).toBe('session-not-live')

    const heldAdd = await callPanel('add', { sessionId: 's-held', path: join(fixture.base, 'elsewhere') })
    expect(heldAdd.ok).toBe(false)
    expect(heldAdd.error?.code).toBe('session-not-live')
  })

  it('reports session-not-live when the sessions service is absent but the session persists', async () => {
    // The same classification applies when the whole sessions service is
    // missing: nothing here is live, but durable existence is still provable.
    await mount({ withConnection: true, sessions: false, sessionPersistence: { stat: async () => ({ header: { cwd: primary } }) } })
    const result = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('session-not-live')
  })

  it('keeps session-not-found when stat reports the session absent', async () => {
    await mount({ withConnection: true, sessionPersistence: { stat: async () => undefined } })
    const result = await callPanel('list', { sessionId: 's-gone' })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('session-not-found')
  })

  it('keeps session-not-found when the stat probe itself fails', async () => {
    // A backend that cannot even read the header cannot prove existence; the
    // classification falls back to the code the flow already had.
    await mount({
      withConnection: true,
      sessionPersistence: { stat: async () => { throw new Error('corrupt header') } },
    })
    const result = await callPanel('list', { sessionId: 's-corrupt' })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('session-not-found')
  })

  it('reports session-not-live when the session closes mid-request but persists', async () => {
    // Counter-backed store: live exactly once, so `resolvePanelPrimaryRoot`
    // passes and the `rootsViewOf` re-check is the gate that trips — the same
    // `session-not-found` code, produced by the second resolver.
    const stack = await mount({
      withConnection: true,
      sessions: false,
      sessionPersistence: { stat: async () => ({ header: { cwd: primary } }) },
    })
    let lookups = 0
    await stack.ctx.plugin({
      name: 'sibling-sessions-closing',
      apply(fiber: Context) {
        fiber.provide('sessions', {
          get: () => ++lookups === 1 ? { header: { cwd: primary } } : undefined,
        } as never)
      },
    })

    const gone = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(gone.ok).toBe(false)
    expect(gone.error?.code).toBe('session-not-live')
  })

  it('reports session-not-live when the session becomes resolvable before the failure is classified', async () => {
    // Live on the first lookup, absent only for the `rootsViewOf` re-check,
    // live again when the catch re-runs the resolver: a race that resolved —
    // the request genuinely hit a non-live window, and the retry the new
    // code promises is the healing step, not "open a session first".
    const stack = await mount({ withConnection: true, sessions: false, sessionPersistence: { stat: async () => ({ header: { cwd: primary } }) } })
    let lookups = 0
    await stack.ctx.plugin({
      name: 'sibling-sessions-flapping',
      apply(fiber: Context) {
        fiber.provide('sessions', {
          get: () => ++lookups === 2 ? undefined : { header: { cwd: primary } },
        } as never)
      },
    })

    const flapped = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(flapped.ok).toBe(false)
    expect(flapped.error?.code).toBe('session-not-live')
  })

  it('keeps session-not-found when the session is live but cannot name a workspace root', async () => {
    // A session that IS live but has no usable cwd throws the same
    // `session-not-found` at the resolver. `stat` could prove it exists on
    // disk, but "not live" would be false — the live re-check exists for
    // exactly this case, and the probe never runs.
    const stat = vi.fn(async () => ({ header: { cwd: primary } }))
    const stack = await mount({ withConnection: true, sessions: false, sessionPersistence: { stat } })
    await stack.ctx.plugin({
      name: 'sibling-sessions-broken',
      apply(fiber: Context) {
        fiber.provide('sessions', {
          get: (id: string) => id === 's-nocwd' ? { header: {} }
            : id === 's-relative' ? { header: { cwd: 'relative/path' } }
            : undefined,
        } as never)
      },
    })

    for (const sessionId of ['s-nocwd', 's-relative']) {
      const result = await callPanel('list', { sessionId })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('session-not-found')
    }
    expect(stat).not.toHaveBeenCalled()
  })

  it('reports session-not-live for a mutation whose session closed mid-request but persists', async () => {
    // The mutation commits before the view re-check trips; the failure is
    // classified the same way as `list` because both share the dispatch
    // catch. Retry stays safe: the panel's Retry re-runs `list` (a
    // reconciliation read), it does not replay the mutation.
    const stack = await mount({
      withConnection: true,
      sessions: false,
      sessionPersistence: { stat: async () => ({ header: { cwd: primary } }) },
    })
    const target = join(fixture.base, 'mid-request-add')
    mkdirSync(target)
    let lookups = 0
    await stack.ctx.plugin({
      name: 'sibling-sessions-closing',
      apply(fiber: Context) {
        fiber.provide('sessions', {
          get: () => ++lookups === 1 ? { header: { cwd: primary } } : undefined,
        } as never)
      },
    })

    const added = await callPanel('add', { sessionId: PANEL_SESSION, path: target })
    expect(added.ok).toBe(false)
    expect(added.error?.code).toBe('session-not-live')
    // Committed despite the error response: the root is already registered.
    expect(stack.registry.list(primary).map(status => status.path)).toContain(canonicalPath(target))
  })

  it('passes authority errors through without consulting the persistence probe', async () => {
    const stat = vi.fn(async () => ({ header: { cwd: primary } }))
    const stack = await mount({ withConnection: true, sessionPersistence: { stat } })
    vi.spyOn(stack.registry, 'refresh').mockRejectedValueOnce(new AuthorityRpcError('authority/contended', 'registry is contended'))

    const contended = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(contended.ok).toBe(false)
    expect(contended.error?.code).toBe('authority/contended')
    expect(stat).not.toHaveBeenCalled()
  })

  it('keeps session-not-found when the live lookup itself throws during classification', async () => {
    // First lookup answers "absent" so the resolver throws; the catch-time
    // resolver re-run and the live re-check then throw — an unanswerable
    // live state cannot prove "not live", so the probe never runs and the
    // flow's own code stands.
    const stat = vi.fn(async () => ({ header: { cwd: primary } }))
    const stack = await mount({ withConnection: true, sessions: false, sessionPersistence: { stat } })
    let lookups = 0
    await stack.ctx.plugin({
      name: 'sibling-sessions-exploding',
      apply(fiber: Context) {
        fiber.provide('sessions', {
          get: () => { if (++lookups === 1) return undefined; throw new Error('sessions exploded') },
        } as never)
      },
    })

    const exploded = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(exploded.ok).toBe(false)
    expect(exploded.error?.code).toBe('session-not-found')
    expect(stat).not.toHaveBeenCalled()
  })

  it('does not probe persistence for non-session failures', async () => {
    const stat = vi.fn(async () => ({ header: { cwd: primary } }))
    await mount({ withConnection: true, sessionPersistence: { stat } })

    const missing = await callPanel('add', { sessionId: PANEL_SESSION, path: join(fixture.base, 'does-not-exist') })
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe('missing')
    expect(stat).not.toHaveBeenCalled()
  })

  it('carries the workspace title as primaryName when the registry knows it', async () => {
    // Membership wins: the session belongs to a workspace, and its upstream
    // title is what the primary row displays.
    const memberStack = await mount({ withConnection: true })
    await memberStack.ctx.plugin({
      name: 'sibling-workspace-registry',
      apply(ctx: Context) {
        ctx.provide('workspaceRegistry', {
          list: () => [{ title: 'Payments Platform', sessionIds: [PANEL_SESSION] }],
          resolveByPath: async () => {
            throw new Error('membership must resolve the name before the path does')
          },
        } as never)
      },
    })
    const member = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(member.value?.primaryName).toBe('Payments Platform')

    // No membership: the session cwd resolves by path.
    const pathStack = await mount({ withConnection: true })
    await pathStack.ctx.plugin({
      name: 'sibling-workspace-registry-path',
      apply(ctx: Context) {
        ctx.provide('workspaceRegistry', {
          list: () => [],
          resolveByPath: async (path: string) => (path === primary ? { title: 'Path Match' } : undefined),
        } as never)
      },
    })
    const byPath = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(byPath.value?.primaryName).toBe('Path Match')

    // Neither resolves: the field stays absent and the panel falls back to the
    // path basename.
    const emptyStack = await mount({ withConnection: true })
    await emptyStack.ctx.plugin({
      name: 'sibling-workspace-registry-empty',
      apply(ctx: Context) {
        ctx.provide('workspaceRegistry', {
          list: () => [],
          resolveByPath: async () => undefined,
        } as never)
      },
    })
    const absent = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(absent.value?.primaryName).toBeUndefined()
  })

  it('reports contract failures with codes instead of throwing', async () => {
    await mount({ withConnection: true })
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    await callPanel('add', { sessionId: PANEL_SESSION, path: extra })

    const duplicate = await callPanel('add', { sessionId: PANEL_SESSION, path: extra })
    expect(duplicate.ok).toBe(false)
    expect(duplicate.error?.code).toBe('duplicate')

    const unknownEndpoint = await callPanel('frobnicate', { sessionId: PANEL_SESSION })
    expect(unknownEndpoint.error?.code).toBe('panel/bad-request')

    const noId = await callPanel('remove', { sessionId: PANEL_SESSION })
    expect(noId.error?.code).toBe('invalid-ref')
  })

  it('re-checks the directories on every list, exactly like the command does', async () => {
    const stack = await mount({ withConnection: true })
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    await callPanel('add', { sessionId: PANEL_SESSION, path: extra })

    rmSync(extra, { recursive: true, force: true })
    const gone = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(gone.value?.roots?.[0]?.state).toBe('missing')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])

    mkdirSync(extra)
    const back = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(back.value?.roots?.[0]?.state).toBe('available')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([canonicalPath(extra)])
  })

  it('withholds a root whose directory was swapped for a symlink', async (context) => {
    const noSymlinks = symlinkUnsupportedReason()
    if (noSymlinks !== undefined) context.skip(noSymlinks)
    const stack = await mount({ withConnection: true, withSubprocess: true })
    // Canonical spellings up front: after the swap, `canonicalPath(granted)`
    // IS `elsewhere`, so the test must compare against the pre-swap names.
    const granted = canonicalPath(join(fixture.base, 'granted'))
    const elsewhere = canonicalPath(join(fixture.base, 'elsewhere'))
    mkdirSync(granted)
    mkdirSync(elsewhere)
    const added = await callPanel('add', { sessionId: PANEL_SESSION, path: granted })
    const id = added.value?.roots?.[0]?.id ?? ''

    rmSync(granted, { recursive: true, force: true })
    symlinkSync(elsewhere, granted)

    const view = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(view.value?.roots?.[0]?.state).toBe('redirected')
    // The registration still names the directory the operator gave; where it
    // resolves now is reported as the reason, not as the path.
    expect(view.value?.roots?.[0]?.path).toBe(granted)
    expect(view.value?.roots?.[0]?.detail).toContain(elsewhere)
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])
    // Revealing reports what it revealed, and revealing is still allowed: it is
    // an operator action, not a grant.
    const revealed = await callPanel('reveal', { sessionId: PANEL_SESSION, id })
    expect(revealed.value?.revealed).toBe(granted)
  })

  it('reports a reveal that cannot run as reveal-unavailable, not a storage failure', async () => {
    // Reveal has nothing to do with the root registry's store; its failures get
    // their own code so the panel cannot render the storage-repair guidance.
    await mount({ withConnection: true })
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    await callPanel('add', { sessionId: PANEL_SESSION, path: extra })

    const withoutRuntime = await callPanel('reveal', { sessionId: PANEL_SESSION })
    expect(withoutRuntime.ok).toBe(false)
    expect(withoutRuntime.error?.code).toBe('invalid-ref')

    const added = await callPanel('list', { sessionId: PANEL_SESSION })
    const id = added.value?.roots?.[0]?.id ?? ''
    const noSubprocess = await callPanel('reveal', { sessionId: PANEL_SESSION, id })
    expect(noSubprocess.ok).toBe(false)
    expect(noSubprocess.error?.code).toBe('reveal-unavailable')
    expect((await run('reveal 1')).text).toContain('reveal-unavailable')
  })

  it('reports a failing file manager as reveal-unavailable', async () => {
    // Exit code 1 is a SUCCESS on Windows (explorer.exe semantics), so the
    // failing file manager must report a code that is a failure everywhere.
    await mount({ withConnection: true, withSubprocess: true, spawnExitCode: 2 })
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    await callPanel('add', { sessionId: PANEL_SESSION, path: extra })
    const added = await callPanel('list', { sessionId: PANEL_SESSION })
    const id = added.value?.roots?.[0]?.id ?? ''

    const failed = await callPanel('reveal', { sessionId: PANEL_SESSION, id })
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe('reveal-unavailable')
    expect(spawned).toHaveLength(1)
  })

  it('removes exactly one record when two records share an id', async () => {
    const stack = await mount({ withConnection: true })
    const extra = join(fixture.base, 'extra')
    const twinned = join(fixture.base, 'twinned')
    mkdirSync(extra)
    mkdirSync(twinned)
    await callPanel('add', { sessionId: PANEL_SESSION, path: extra })

    // Hand-write the duplicate into the store, then restart the registry.
    const storeFile = join(storeRoot, 'multi_root_workspace.json')
    const document = JSON.parse(readFileSync(storeFile, 'utf8')) as {
      tables: { roots: Record<string, { roots: { id: string; path: string; recordedPath: string; addedAt: string }[] }> }
    }
    const record = document.tables.roots[primaryKey(primary)]!
    const [entry] = record.roots
    record.roots.push({ ...entry!, path: twinned, recordedPath: canonicalPath(twinned) })
    writeFileSync(storeFile, JSON.stringify(document))
    await stack.dispose()
    stacks = stacks.filter(candidate => candidate !== stack)
    const restarted = await mount({ withConnection: true })

    const listed = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(listed.value?.roots?.map(root => root.state)).toEqual(['invalid', 'invalid'])
    expect(restarted.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([])

    const listedEntry = listed.value!.roots![1]!
    const removed = await callPanel('remove', {
      sessionId: PANEL_SESSION,
      entry: {
        ordinal: listedEntry.ordinal,
        id: listedEntry.id,
        path: listedEntry.path,
        addedAt: listedEntry.addedAt,
      },
    })
    expect(removed.value?.roots).toHaveLength(1)
    expect(removed.value?.roots?.[0]?.path).toBe(canonicalPath(extra))
  })

  it('keeps the command ordinal when duplicate ids make id lookup ambiguous', async () => {
    const stack = await mount()
    const first = join(fixture.base, 'first')
    const second = join(fixture.base, 'second')
    mkdirSync(first)
    mkdirSync(second)
    await stack.registry.add(primary, { path: first })
    const storeFile = join(storeRoot, 'multi_root_workspace.json')
    const document = JSON.parse(readFileSync(storeFile, 'utf8')) as {
      tables: { roots: Record<string, { roots: { id: string; path: string; recordedPath: string; addedAt: string }[] }> }
    }
    const entry = document.tables.roots[primaryKey(primary)]!.roots[0]!
    document.tables.roots[primaryKey(primary)]!.roots.push({ ...entry, path: second, recordedPath: canonicalPath(second) })
    writeFileSync(storeFile, JSON.stringify(document))
    await stack.dispose()
    stacks = stacks.filter(candidate => candidate !== stack)
    await mount()

    const result = await run('remove 2')

    expect(result.kind).toBe('success')
    expect(result.text).toContain(canonicalPath(first))
    expect(result.text).not.toContain(canonicalPath(second))
  })

  it('rejects a removal whose path spelling hits two records as ambiguous-target, writing nothing', async () => {
    const stack = await mount()
    const first = join(fixture.base, 'first')
    const other = join(fixture.base, 'other')
    mkdirSync(first)
    mkdirSync(other)
    await stack.registry.add(primary, { path: first })

    // A corrupted or legacy store can hold two memberships whose paths resolve
    // to the same canonical root — add-time validation refuses the duplicate,
    // so it is hand-written here. The second row's recorded grant names a
    // different directory (no boundary conflict), which classifies it
    // redirected while its stored path still locates the first root.
    const storeFile = join(storeRoot, 'multi_root_workspace.json')
    const document = JSON.parse(readFileSync(storeFile, 'utf8')) as {
      tables: { roots: Record<string, { roots: { id: string; path: string; recordedPath: string; addedAt: string }[] }> }
    }
    const entry = document.tables.roots[primaryKey(primary)]!.roots[0]!
    document.tables.roots[primaryKey(primary)]!.roots.push({
      ...entry,
      id: `${entry.id}-twin`,
      path: canonicalPath(first),
      recordedPath: canonicalPath(other),
    })
    writeFileSync(storeFile, JSON.stringify(document))
    await stack.dispose()
    stacks = stacks.filter(candidate => candidate !== stack)
    await mount()

    const persisted = readFileSync(storeFile, 'utf8')
    const result = await run(`remove "${first}"`)

    expect(result.kind).toBe('error')
    expect(result.text).toContain('ambiguous-target')
    expect(readFileSync(storeFile, 'utf8')).toBe(persisted)
  })

  it('rejects a payload that is not a request body', async () => {
    await mount({ withConnection: true })

    const notAnObject = await callPanel('list', 'primary' as never)
    expect(notAnObject.error?.code).toBe('panel/bad-request')

    const unknownKey = await callPanel('list', { sessionId: PANEL_SESSION, sneaky: true })
    expect(unknownKey.error?.code).toBe('panel/bad-request')

    const wrongType = await callPanel('list', { sessionId: 7 })
    expect(wrongType.error?.code).toBe('panel/bad-request')

    const namedRoot = await callPanel('list', { sessionId: PANEL_SESSION, primaryRoot: primary })
    expect(namedRoot.error?.code).toBe('invalid-arguments')
  })

  it('rejects list authority injection before looking up even an unknown session', async () => {
    await mount({ withConnection: true })
    const before = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(before.ok).toBe(true)
    for (const sessionId of [PANEL_SESSION, 'unknown']) {
      for (const key of ['primaryRoot', 'store', 'storePath', 'effectiveCwd', 'hostRun', 'origin']) {
        const reply = await callPanel('list', { sessionId, [key]: 'untrusted-input' })
        expect(reply).toEqual({
          ok: false, error: { code: 'invalid-arguments', message: 'Invalid list authority arguments.', details: {} },
        })
      }
    }
    expect(await callPanel('list', { sessionId: PANEL_SESSION })).toEqual(before)
  })

  it('surfaces registry failures as errors rather than an empty list', async () => {
    const stack = await mount({ withConnection: true })
    // A registry that cannot read its store reports the reason on every read.
    Object.defineProperty(stack.registry, 'unavailable', { get: () => 'multi_root_workspace: file is not valid JSON' })
    const view = await callPanel('list', { sessionId: PANEL_SESSION })
    expect(view.ok).toBe(true)
    expect(view.value?.unavailable).toContain('multi_root_workspace')
  })
})

it('shows effective cwd while root management stays bound to the session origin', async () => {
  const stack = await mount({ withConnection: true })
  await stack.ctx.plugin({ name: 'directory-display', apply(ctx: Context) {
    ctx.provide('workingDirectory' as never, { get: () => fixture.outside } as never)
  } })
  const result = await callPanel('list', { sessionId: PANEL_SESSION })
  expect(result.value?.primaryRoot).toBe(primary)
  expect(result.value?.effectiveCwd).toBe(fixture.outside)
  expect(result.value?.roots).toEqual([])
})

describe('per-root access on the command and the panel', () => {
  it('registers a read-only root with `add <path> --read-only` and reports access in list', async () => {
    const stack = await mount()
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)

    const added = await run(`add ${extra} --read-only`)
    expect(added.kind).toBe('success')
    expect(added.text).toContain(`${canonicalPath(extra)} (read-only)`)
    // A read-only member stays registered but is not a writable root.
    expect(added.text).toContain('Writable additional roots under the current mode: 0 of 1.')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).additionalRoots).toEqual([canonicalPath(extra)])
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).writableRoots).toEqual([])
  })

  it('toggles access with `access <ref> read-only|read-write` and rejects other levels', async () => {
    const stack = await mount()
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    await run(`add ${extra}`)

    const downgraded = await run(`access 1 read-only`)
    expect(downgraded.kind).toBe('success')
    expect(downgraded.text).toContain('(read-only)')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).writableRoots).toEqual([])

    const upgraded = await run(`access 1 read-write`)
    expect(upgraded.kind).toBe('success')
    expect(upgraded.text).toContain('(read-write)')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).writableRoots).toEqual([canonicalPath(extra)])

    const bad = await run(`access 1 readwrite`)
    expect(bad.kind).toBe('error')
    expect(bad.text).toContain('inherit, read-only, or read-write')
  })

  it('revives a withheld read-only root without upgrading it, unless a flag says so', async () => {
    const stack = await mount()
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    await run(`add ${extra} --read-only`)

    // Withhold the record, let the operator OBSERVE it missing, then bring the
    // directory back: the bare re-add is a revive — the withheld last
    // observation is exactly what revive detection looks at — not a new
    // registration, so the stored access must be kept.
    rmSync(extra, { recursive: true, force: true })
    await run('list')
    mkdirSync(extra)

    // No flag may not send a level at all: the command used to forward its own
    // read-write default, which the registry then honored as an explicit
    // upgrade and the root gained write authority silently.
    const revived = await run(`add ${extra}`)
    expect(revived.kind).toBe('success')
    expect(revived.text).toContain(`${canonicalPath(extra)} (read-only)`)
    expect(revived.text).not.toContain('(read-write)')
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).writableRoots).toEqual([])

    // An explicit flag is the upgrade on the same revive path.
    rmSync(extra, { recursive: true, force: true })
    await run('list')
    mkdirSync(extra)
    const upgraded = await run(`add ${extra} --read-write`)
    expect(upgraded.kind).toBe('success')
    expect(upgraded.text).toContain(`${canonicalPath(extra)} (read-write)`)
    expect(stack.scope.snapshot({ mode: 'workspace-write', workspaceRoot: primary }).writableRoots).toEqual([canonicalPath(extra)])
  })

  it('manages namespace and Skills through command and matching panel mutations', async () => {
    await mount({ withConnection: true })
    const root = join(fixture.base, 'skills-command')
    mkdirSync(root)
    expect((await run(`add ${root}`)).kind).toBe('success')
    expect((await run('skills 1 off')).kind).toBe('success')
    expect((await run('alias-id 1 command-root')).kind).toBe('success')
    const payload = { sessionId: PANEL_SESSION }
    const listed = await callPanel('list', payload)
    expect(listed.ok).toBe(true)
    const entry = listed.value!.roots[0]!
    expect(entry).toMatchObject({ skillsEnabled: false, aliasId: 'command-root' })
    const enabled = await callPanel('setSkillsEnabled', { ...payload, id: entry.id, skillsEnabled: true })
    expect(enabled).toMatchObject({ ok: true, value: { roots: [expect.objectContaining({ skillsEnabled: true })] } })
    expect(await callPanel('setAliasId', { ...payload, id: entry.id, aliasId: 'panel-root' })).toMatchObject({ ok: true })
    expect(await callPanel('setSkillsEnabled', { ...payload, id: entry.id, skillsEnabled: 'yes' })).toMatchObject({ ok: false })
  })

  it('carries access through the panel add/setAccess endpoints as a RootsView', async () => {
    await mount({ withConnection: true })
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    const payload: PanelRequest = { sessionId: PANEL_SESSION }

    const added = await callPanel('add', { ...payload, path: extra, access: 'read-only' })
    expect(added.ok).toBe(true)
    expect(added.value?.roots[0]?.access).toBe('read-only')
    const root = added.value?.roots[0]!
    const entry = { ordinal: root.ordinal, id: root.id, path: root.path, addedAt: root.addedAt }

    const missing = await callPanel('setAccess', { ...payload, entry })
    expect(missing.error?.code).toBe('invalid-ref')

    const upgraded = await callPanel('setAccess', { ...payload, entry, access: 'read-write' })
    expect(upgraded.ok).toBe(true)
    expect(upgraded.value?.roots[0]?.access).toBe('read-write')
  })

  it('rejects an out-of-contract access value at the wire boundary', async () => {
    await mount({ withConnection: true })
    const result = await callPanel('add', { sessionId: PANEL_SESSION, path: fixture.outside, access: 'execute' })
    expect(result.error?.code).toBe('panel/bad-request')
  })
})

it.each(['duplicate', 'authority-disconnected'])('preserves shared authority errors on command and panel surfaces: %s', async code => {
  const stack = await mount({ withConnection: true })
  const message = code === 'authority-disconnected' ? 'registry request result is unknown; resynchronize before another mutation' : 'duplicate root'
  const peerMessage = 'peer diagnostic /synthetic/home/private'
  const spy = vi.spyOn(stack.registry, 'add').mockRejectedValue(new AuthorityRpcError(code, peerMessage))
  try {
    expect((await run(`add ${fixture.outside}`)).text).toBe(`/workspace-folders: ${code}: ${message}`)
    expect(await callPanel('add', { sessionId: PANEL_SESSION, path: fixture.outside })).toMatchObject({ ok: false, error: { code, message: peerMessage } })
  } finally { spy.mockRestore() }
})

describe('the additional-root search endpoint', () => {
  /** Add one additional root and answer its registration id. */
  async function addRoot(stack: RegistryStack, name: string): Promise<{ readonly id: string; readonly path: string }> {
    const directory = join(fixture.base, name)
    mkdirSync(directory)
    const statuses = await stack.registry.add(primary, { path: directory })
    const status = statuses.find(row => row.path === canonicalPath(directory))
    if (status === undefined) throw new Error('the root was not registered')
    return { id: status.id, path: status.path }
  }

  /** The answer of one search call, with the endpoint's own value type. */
  async function search(payload: Record<string, unknown>): Promise<PanelAnswer> {
    return await callPanel('search', { sessionId: PANEL_SESSION, ...payload })
  }

  it('searches a registered additional root, mapping the query and the answer', async () => {
    const captured: Array<{ readonly scope: unknown; readonly request: unknown }> = []
    const stack = await mount({
      withConnection: true,
      workspaceSearch: async (scope, request) => {
        captured.push({ scope, request })
        return { matches: [{ path: 'src/a.ts', type: 'file' }], truncated: true, incomplete: false }
      },
    })
    const root = await addRoot(stack, 'searchme')
    const answer = await search({
      rootId: root.id,
      query: '  a.ts  ',
      excludedPaths: ['dist'],
      includeHidden: true,
    })
    expect(answer.ok).toBe(true)
    expect(answer.value).toEqual({
      root: root.path,
      matches: [{ path: 'src/a.ts', type: 'file' }],
      truncated: true,
      incomplete: false,
    })
    // The endpoint hands the wrapped service the additional root plus the
    // host-internal primary marker; the wrapper, not this endpoint, admits it.
    expect(captured).toEqual([{
      scope: { sessionId: PANEL_SESSION, workspaceRoot: root.path, primaryRoot: primary },
      request: { query: 'a.ts', excludedPaths: ['dist'], includeHidden: true, respectGitignore: true },
    }])
  })

  it('refuses a blank query or a missing root id before any search runs', async () => {
    let searches = 0
    const stack = await mount({
      withConnection: true,
      workspaceSearch: async () => { searches += 1; return { matches: [], truncated: false, incomplete: false } },
    })
    const root = await addRoot(stack, 'blank')
    expect((await search({ rootId: root.id, query: '   ' })).error?.code).toBe('invalid-ref')
    expect((await search({ query: 'a' })).error?.code).toBe('invalid-ref')
    expect((await search({ rootId: '', query: 'a' })).error?.code).toBe('panel/bad-request')
    expect(searches).toBe(0)
  })

  it('refuses an unregistered root id and an unavailable directory before any search runs', async () => {
    let searches = 0
    const stack = await mount({
      withConnection: true,
      workspaceSearch: async () => { searches += 1; return { matches: [], truncated: false, incomplete: false } },
    })
    expect((await search({ rootId: 'nope', query: 'a' })).error?.code).toBe('not-found')

    const missing = await addRoot(stack, 'later-missing')
    rmSync(missing.path, { recursive: true, force: true })
    expect((await search({ rootId: missing.id, query: 'a' })).error?.code).toBe('root-unavailable')
    expect(searches).toBe(0)
  })

  it('reports search-unavailable on a host without the upstream search method', async () => {
    const stack = await mount({ withConnection: true })
    const root = await addRoot(stack, 'old-host')
    const answer = await search({ rootId: root.id, query: 'a' })
    expect(answer.ok).toBe(false)
    expect(answer.error?.code).toBe('search-unavailable')
  })

  it('relays an upstream workspace-file refusal instead of normalizing it', async () => {
    // The search endpoint runs the upstream implementation in-process, so the
    // admission refusal and the search's own failures arrive as RemoteErrors
    // from the workspace-file vocabulary the panel localizes.
    const { RemoteError } = await import('@deepseek-ai/dsh-typert-protocol')
    const stack = await mount({
      withConnection: true,
      workspaceSearch: async () => {
        throw new RemoteError('workspace-file/outside-workspace', '"x" is no longer in this workspace', { path: 'x' })
      },
    })
    const root = await addRoot(stack, 'denied')
    const answer = await search({ rootId: root.id, query: 'a' })
    expect(answer.ok).toBe(false)
    expect(answer.error?.code).toBe('workspace-file/outside-workspace')
    expect(answer.error?.message).toBe('"x" is no longer in this workspace')
  })

  it('relays search-failed and still normalizes an unrecognized rejection', async () => {
    const { RemoteError } = await import('@deepseek-ai/dsh-typert-protocol')
    let call = 0
    const stack = await mount({
      withConnection: true,
      workspaceSearch: async () => {
        call += 1
        if (call === 1) throw new RemoteError('workspace-file/search-failed', 'Workspace file search requires a subprocess provider', {})
        throw new Error('boom')
      },
    })
    const root = await addRoot(stack, 'search-failures')
    const failed = await search({ rootId: root.id, query: 'a' })
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe('workspace-file/search-failed')

    const unknown = await search({ rootId: root.id, query: 'b' })
    expect(unknown.error?.code).toBe('panel/internal')
  })

  it('keeps the panel session authority and rejects an unknown wire field', async () => {
    await mount({ withConnection: true, workspaceSearch: async () => ({ matches: [], truncated: false, incomplete: false }) })
    expect((await callPanel('search', { rootId: 'x', query: 'a' })).error?.code).toBe('panel/bad-request')
    expect((await callPanel('search', { sessionId: 'ghost', rootId: 'x', query: 'a' })).error?.code).toBe('session-not-found')
    expect((await search({ rootId: 'x', query: 'a', rootPath: primary })).error?.code).toBe('panel/bad-request')
  })
})

describe('the workspace-folders-status command', () => {
  const STATUS = 'workspace-folders-status'
  const statusContexts: Context[] = []

  afterEach(async () => {
    const pending = statusContexts
    for (const ctx of pending.splice(0).reverse()) await ctx.fiber.dispose()
  })

  /** A bare root context plus the stubs the bare entry's inject list needs. */
  async function mountStatus(options: { compat?: boolean; home?: string; registry?: boolean } = {}): Promise<void> {
    const ctx = new Context()
    statusContexts.push(ctx)
    registered.clear()
    ctx.provide('commands', {
      register: (definition: CommandDefinition) => {
        registered.set(definition.name, definition)
        return () => {}
      },
    } as never)
    if (options.compat !== false) ctx.provide('multiRootCompat', {} as never)
    if (options.registry === true) ctx.provide('multiRootRegistry', {} as never)
    if (options.home !== undefined) ctx.provide('profileContext', { home: options.home } as never)
    IndexModule.apply(ctx)
    for (let i = 0; i < 100 && !registered.has(STATUS); i += 1) {
      await new Promise(resolve => setImmediate(resolve))
    }
  }

  function status(rawInput = ''): Promise<{ kind: string; text?: string }> {
    return run(rawInput, STATUS)
  }

  function storages(): string {
    return join(fixture.base, 'home', 'storages')
  }

  /** Every file under `home` with its digest — must be identical after a read-only status call. */
  function homeSnapshot(): Map<string, string> {
    const dir = join(fixture.base, 'home')
    const files = new Map<string, string>()
    for (const name of readdirSync(dir, { recursive: true })) {
      const path = join(dir, name)
      try {
        files.set(name, createHash('sha256').update(readFileSync(path)).digest('hex'))
      } catch {
        files.set(name, '<entry>')
      }
    }
    return files
  }

  it('registers only where the compat gate and a command registry are composed', async () => {
    await mountStatus({ compat: false, home: join(fixture.base, 'home') })
    expect(registered.has(STATUS)).toBe(false)
    await mountStatus({ compat: true, home: join(fixture.base, 'home') })
    const definition = registered.get(STATUS)
    expect(definition).toMatchObject({ recordInput: false })
    expect(definition?.description).toContain('installation')
  })

  it('walks one captured command through fresh, unmanaged documents and a journal', async () => {
    mkdirSync(join(fixture.base, 'home'), { recursive: true })
    await mountStatus({ home: join(fixture.base, 'home') })
    expect((await status()).text).toContain('initialization-required')
    expect(homeSnapshot()).toEqual(new Map())
    mkdirSync(storages(), { recursive: true })
    writeFileSync(join(storages(), 'multi_root_workspace.json'), '{}')
    writeFileSync(join(storages(), 'multi_root_workspace_remote.json'), '{}')
    const withDocs = homeSnapshot()
    const migrated = await status()
    expect(migrated.text).toContain('migration-required')
    expect(migrated.text).toContain('Additional roots unavailable')
    mkdirSync(join(storages(), '.multi-root-installation-v1'))
    const journaled = await status()
    expect(journaled.text).toContain('verification-required')
    expect(journaled.text).toContain('Additional roots unavailable')
    expect(homeSnapshot()).toEqual(new Map([...withDocs, [join('storages', '.multi-root-installation-v1'), '<entry>']]))
  })

  it('reports migration-required for either single retained document and keeps the bytes', async () => {
    for (const name of ['multi_root_workspace.json', 'multi_root_workspace_remote.json']) {
      mkdirSync(storages(), { recursive: true })
      const original = JSON.stringify({ roots: [name] })
      writeFileSync(join(storages(), name), original)
      const before = homeSnapshot()
      await mountStatus({ home: join(fixture.base, 'home') })
      const result = await status()
      expect(result.kind).toBe('success')
      expect(result.text).toContain('migration-required')
      expect(result.text).not.toContain(fixture.base)
      expect(homeSnapshot()).toEqual(before)
      rmSync(join(fixture.base, 'home'), { recursive: true, force: true })
    }
  })

  it('reports legacy-present when a Registry row is composed, ahead of any disk names', async () => {
    mkdirSync(storages(), { recursive: true })
    writeFileSync(join(storages(), 'multi_root_workspace.json'), '{}')
    const before = homeSnapshot()
    await mountStatus({ home: join(fixture.base, 'home'), registry: true })
    const result = await status()
    expect(result.kind).toBe('success')
    expect(result.text).toContain('legacy-present')
    expect(result.text).not.toContain(fixture.base)
    expect(homeSnapshot()).toEqual(before)
  })

  it('reports installation-unknown on hard-linked or malformed entries and bad homes', async () => {
    mkdirSync(storages(), { recursive: true })
    writeFileSync(join(storages(), 'multi_root_workspace.json'), '{}')
    linkSync(join(storages(), 'multi_root_workspace.json'), join(storages(), 'multi_root_workspace_remote.json'))
    await mountStatus({ home: join(fixture.base, 'home') })
    expect((await status()).text).toContain('installation-unknown')
    rmSync(join(fixture.base, 'home'), { recursive: true, force: true })
    mkdirSync(join(storages(), 'multi_root_workspace.json'), { recursive: true })
    await mountStatus({ home: join(fixture.base, 'home') })
    expect((await status()).text).toContain('installation-unknown')
    await mountStatus({ home: 'relative/not-absolute' })
    expect((await status()).text).toContain('installation-unknown')
  })

  it('lets a staged launch take precedence over any disk names', async () => {
    mkdirSync(storages(), { recursive: true })
    writeFileSync(join(storages(), 'multi_root_workspace.json'), '{}')
    writeFileSync(join(storages(), 'multi_root_workspace_remote.json'), '{}')
    await mountStatus({ home: join(fixture.base, 'home') })
    const ctx = statusContexts[statusContexts.length - 1]
    stageAuthorityLaunch(ctx, {
      profile: {}, root: '', endpointDirectory: '', locator: '',
      budget: { signal: new AbortController().signal }, hostKind: 'cli',
      config: '', connection: '', artifact: '', install: '', health: '', activation: '',
    } as never)
    expect((await status()).text).toContain('managed-unavailable')
  })

  it('rejects any arguments without touching the medium', async () => {
    mkdirSync(join(fixture.base, 'home'), { recursive: true })
    await mountStatus({ home: join(fixture.base, 'home') })
    for (const rawInput of ['x', ' --force', 'add /tmp/anything']) {
      const result = await status(rawInput)
      expect(result.kind, rawInput).toBe('error')
      expect(result.text).toContain('accepts no arguments')
    }
    expect(homeSnapshot()).toEqual(new Map())
  })
})
