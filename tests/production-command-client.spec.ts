/**
 * Focused S6-6A production-path proofs:
 * - the real root `/workspace-folders` command handlers execute the accepted
 *   package `parseWorkspaceCommand` / `commandRequestToRootCommand` seam;
 * - the client files providers and row actions consume the accepted
 *   `distribution/client` capability and identity composition surface while
 *   preserving absent-port and present-port behavior.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  filesPreviewDestinationAvailable,
} from '@dsh-plugin-multi-root-workspace/distribution/client'
import * as CommandModule from '../src/command.ts'
import type { FilesMenuSeat } from '../src/client/files-tree/context-menu.ts'
import {
  providerKey,
  rowActions,
  type FilesProviderIdentity,
  type WorkspaceFilesProvider,
  type WorkspaceRootRef,
} from '../src/client/files-tree/provider.ts'
import { createLocalWorkspaceProvider } from '../src/client/files-tree/providers/local.ts'
import { createSshWorkspaceProvider } from '../src/client/files-tree/providers/ssh.ts'
import type { RemoteFilesClient } from '../src/client/remote-files-client.ts'
import { fileNodeIdentity } from '../packages/features/src/files.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

const commandSeam = vi.hoisted(() => ({
  parse: [] as unknown[],
  convert: [] as unknown[],
}))

vi.mock('@dsh-plugin-multi-root-workspace/hosts/commands', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/hosts/src/commands.ts')>()
  return {
    ...actual,
    parseWorkspaceCommand(raw: unknown) {
      commandSeam.parse.push(raw)
      return actual.parseWorkspaceCommand(raw)
    },
    commandRequestToRootCommand(
      command: Parameters<typeof actual.commandRequestToRootCommand>[0],
      bindCandidate?: Parameters<typeof actual.commandRequestToRootCommand>[1],
    ) {
      commandSeam.convert.push(command)
      return actual.commandRequestToRootCommand(command, bindCandidate)
    },
  }
})

const clientSeam = vi.hoisted(() => ({
  derive: 0,
  capability: 0,
  identity: 0,
  preview: 0,
}))

vi.mock('@dsh-plugin-multi-root-workspace/distribution/client', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/distribution/src/client.ts')>()
  return {
    ...actual,
    deriveFilesCapabilitySurfaces(...args: Parameters<typeof actual.deriveFilesCapabilitySurfaces>) {
      clientSeam.derive += 1
      return actual.deriveFilesCapabilitySurfaces(...args)
    },
    filesCapabilityAvailable(...args: Parameters<typeof actual.filesCapabilityAvailable>) {
      clientSeam.capability += 1
      return actual.filesCapabilityAvailable(...args)
    },
    fileNodeIdentity(...args: Parameters<typeof actual.fileNodeIdentity>) {
      clientSeam.identity += 1
      return actual.fileNodeIdentity(...args)
    },
    filesPreviewDestinationAvailable(...args: Parameters<typeof actual.filesPreviewDestinationAvailable>) {
      clientSeam.preview += 1
      return actual.filesPreviewDestinationAvailable(...args)
    },
  }
})

let fixture: FixtureWorkspace
let storeRoot: string
let primary: string
let stacks: RegistryStack[] = []
const registered = new Map<string, CommandDefinition>()

async function mountCommand(): Promise<RegistryStack> {
  const stack = await mountRegistryStack(storeRoot, {}, {})
  stacks.push(stack)
  registered.clear()
  stack.ctx.provide('commands', {
    register: (definition: CommandDefinition) => {
      registered.set(definition.name, definition)
      return () => {}
    },
  } as never)
  stack.ctx.provide('sandboxPolicy', {
    resolve: () => ({ mode: 'workspace-write', workspaceRoot: primary }),
  } as never)
  await stack.ctx.plugin(CommandModule, {})
  return stack
}

async function run(rawInput: string, name = 'workspace-folders'): Promise<{ kind: string; text?: string }> {
  const definition = registered.get(name)
  if (definition === undefined) throw new Error(`the module registered no command named ${name}`)
  return await definition.handler({
    commandId: 'cmd-1',
    agent: { session: { header: { cwd: primary } } },
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  } as never) as { kind: string; text?: string }
}

beforeEach(() => {
  fixture = createFixtureWorkspace('production-command-client')
  storeRoot = join(fixture.base, 'storages')
  mkdirSync(storeRoot)
  primary = canonicalPath(fixture.workspace)
  commandSeam.parse.length = 0
  commandSeam.convert.length = 0
  clientSeam.derive = 0
  clientSeam.capability = 0
  clientSeam.identity = 0
  clientSeam.preview = 0
})

afterEach(async () => {
  const pending = stacks
  stacks = []
  for (const stack of pending.reverse()) await stack.dispose()
  fixture.dispose()
})

describe('root slash command production seam', () => {
  it('routes real root operations through package parsing and root-command conversion', async () => {
    await mountCommand()
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)

    const added = await run(`add ${extra}`)
    expect(added.kind).toBe('success')
    expect(commandSeam.parse.at(-1)).toMatchObject({
      name: '/workspace-folders',
      subcommand: 'add',
      args: [extra],
    })
    expect(commandSeam.convert.at(-1)).toMatchObject({ kind: 'add', path: extra, access: 'inherit' })

    const aliased = await run('alias 1 my folder')
    expect(aliased.kind).toBe('success')
    expect(commandSeam.parse.at(-1)).toMatchObject({ subcommand: 'alias' })
    expect((commandSeam.parse.at(-1) as { readonly args: readonly string[] }).args[1]).toBe('my folder')
    expect(commandSeam.convert.at(-1)).toMatchObject({ kind: 'alias', alias: 'my folder' })

    const accessed = await run('access 1 read-only')
    expect(accessed.kind).toBe('success')
    expect(commandSeam.parse.at(-1)).toMatchObject({ subcommand: 'access', args: [expect.any(String), 'read-only'] })
    expect(commandSeam.convert.at(-1)).toMatchObject({ kind: 'access', access: 'read-only' })

    const skills = await run('skills 1 off')
    expect(skills.kind).toBe('success')
    expect(commandSeam.parse.at(-1)).toMatchObject({ subcommand: 'skills', args: [expect.any(String), 'off'] })
    expect(commandSeam.convert.at(-1)).toMatchObject({ kind: 'skills', skillsEnabled: false })

    const aliasId = await run('alias-id 1 command-root')
    expect(aliasId.kind).toBe('success')
    expect(commandSeam.parse.at(-1)).toMatchObject({ subcommand: 'alias-id', args: [expect.any(String), 'command-root'] })
    expect(commandSeam.convert.at(-1)).toMatchObject({ kind: 'alias-id', aliasId: 'command-root' })

    const removed = await run('remove 1')
    expect(removed.kind).toBe('success')
    expect(commandSeam.parse.at(-1)).toMatchObject({ subcommand: 'remove' })
    expect(commandSeam.convert.at(-1)).toMatchObject({ kind: 'remove', member: expect.any(String) })

    const addedAlias = join(fixture.base, 'add-dirs-extra')
    mkdirSync(addedAlias)
    const aliasAdded = await run(`  "${addedAlias}" --read-only  `, 'add-dirs')
    expect(aliasAdded.kind).toBe('success')
    expect(commandSeam.parse.at(-1)).toMatchObject({ subcommand: 'add', args: [addedAlias, 'read-only'] })
    expect(commandSeam.convert.at(-1)).toMatchObject({ kind: 'add', path: addedAlias, access: 'read-only' })
  })

  it('translates a package parser rejection back to the stable root error shape', async () => {
    await mountCommand()
    commandSeam.parse.length = 0
    commandSeam.convert.length = 0
    const result = await run('add relative/dir')
    expect(result.kind).toBe('error')
    expect(result.text).toBe('/workspace-folders: not-absolute: pass an absolute directory path')
    expect(commandSeam.parse).toMatchObject([{ subcommand: 'add', args: ['relative/dir'] }])
    expect(commandSeam.convert).toHaveLength(0)
  })
})

const SESSION = 'session-proof' as SessionId
const OWNER = 'tab-proof' as TabId
const LOCAL_ROOT = '/proof/workspace'
const AUTH = 'a'.repeat(64)

type LocalIdentity = FilesProviderIdentity & {
  readonly root: Extract<WorkspaceRootRef, { readonly kind: 'additional' }>
}
type RemoteIdentity = FilesProviderIdentity & {
  readonly root: Extract<WorkspaceRootRef, { readonly kind: 'remote' }>
}

const localIdentity: LocalIdentity = {
  sessionId: SESSION,
  root: { kind: 'additional', rootId: 'root-proof' },
  incarnation: 'inc-proof',
}
const remoteIdentity: RemoteIdentity = {
  sessionId: SESSION,
  root: { kind: 'remote', environmentId: 'env-proof', rootId: 'root-proof' },
  incarnation: AUTH,
}

function baseProvider(overrides: Partial<WorkspaceFilesProvider> = {}): WorkspaceFilesProvider {
  return {
    identity: localIdentity,
    treeRoot: LOCAL_ROOT,
    resource: (treePath) => {
      if (treePath === LOCAL_ROOT) return { root: localIdentity.root, relativePath: '' }
      const prefix = `${LOCAL_ROOT}/`
      return treePath.startsWith(prefix)
        ? { root: localIdentity.root, relativePath: treePath.slice(prefix.length) }
        : undefined
    },
    listDirectory: async () => ({ ok: true, value: { entries: [], truncated: false } }),
    ...overrides,
  }
}

describe('client files distribution composition seam', () => {
  it('derives provider identity and row actions through distribution/client', () => {
    const expectedKey = fileNodeIdentity({
      sessionId: localIdentity.sessionId,
      root: localIdentity.root,
      incarnation: localIdentity.incarnation,
    })
    expect(providerKey(localIdentity)).toBe(expectedKey)
    expect(clientSeam.identity).toBeGreaterThan(0)

    const rows = rowActions(baseProvider(), new AbortController().signal, OWNER)
    expect(rows.canOpen(`${LOCAL_ROOT}/file.ts`)).toBe(false)
    expect(rows.open).toBeUndefined()
    expect(rows.menu).toBeUndefined()
    expect(clientSeam.derive).toBeGreaterThan(0)
    expect(clientSeam.capability).toBeGreaterThan(0)

    const beforePreview = clientSeam.preview
    expect(filesPreviewDestinationAvailable({ canOpenIn: () => true }, {}, 'sidebar')).toBe(true)
    expect(filesPreviewDestinationAvailable(undefined, {}, 'sidebar')).toBe(false)
    expect(clientSeam.preview).toBeGreaterThan(beforePreview)
  })

  it('preserves local provider optional-port capability behavior through distribution/client', () => {
    const ports = {
      list: async () => ({ ok: true as const, value: { entries: [], truncated: false } }),
      watch: () => (async function* (): AsyncGenerator<'ready' | 'change'> { yield 'ready' })(),
      open: vi.fn(),
    }
    const beforeAbsent = clientSeam.derive
    const absent = createLocalWorkspaceProvider(localIdentity, LOCAL_ROOT, ports)
    expect(absent.search).toBeUndefined()
    expect(absent.rowMenu).toBeUndefined()
    expect(absent.preview).toBeDefined()
    expect(clientSeam.derive).toBeGreaterThan(beforeAbsent)
    const absentRows = rowActions(absent, new AbortController().signal)
    expect(absentRows.open).toBeDefined()
    expect(absentRows.menu).toBeUndefined()
    expect(absentRows.canOpen(`${LOCAL_ROOT}/file.ts`)).toBe(true)

    const menu: FilesMenuSeat = { trigger: vi.fn(() => ({ 'data-bound': '' })) }
    const search = vi.fn(async () => ({ root: LOCAL_ROOT, matches: [], truncated: false, incomplete: false }))
    const canOpen = vi.fn(() => true)
    const beforePresent = clientSeam.derive
    const present = createLocalWorkspaceProvider(localIdentity, LOCAL_ROOT, { ...ports, menu, search, canOpen })
    expect(present.search).toBeTypeOf('function')
    expect(present.rowMenu).toBeDefined()
    expect(present.preview?.canOpen({ root: localIdentity.root, relativePath: 'file.ts' })).toBe(true)
    expect(clientSeam.derive).toBeGreaterThan(beforePresent)
    const presentRows = rowActions(present, new AbortController().signal)
    expect(presentRows.open).toBeDefined()
    expect(presentRows.menu?.trigger(`${LOCAL_ROOT}/file.ts`, 'file')).toEqual({ 'data-bound': '' })
  })

  it('preserves SSH provider capability absence and exposure through distribution/client', () => {
    const client: RemoteFilesClient = {
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
    }
    const beforeBare = clientSeam.derive
    const bare = createSshWorkspaceProvider(remoteIdentity, client, code => code, () => {})
    expect(bare.preview).toBeUndefined()
    expect(bare.rowMenu).toBeUndefined()
    expect(bare.search).toBeUndefined()
    expect(clientSeam.derive).toBeGreaterThan(beforeBare)
    const bareRows = rowActions(bare, new AbortController().signal)
    expect(bareRows.open).toBeUndefined()
    expect(bareRows.menu).toBeUndefined()
    expect(bareRows.canOpen('/mrfw/file.ts')).toBe(false)

    const rowMenu = vi.fn(() => ({ 'data-bound': '' }))
    const searchable = {
      ...client,
      search: vi.fn(async () => ({ matches: [], truncated: false, incomplete: false })),
    } as RemoteFilesClient
    const beforePresent = clientSeam.derive
    const present = createSshWorkspaceProvider(
      remoteIdentity,
      searchable,
      code => code,
      () => {},
      undefined,
      rowMenu,
      true,
    )
    expect(present.rowMenu).toBe(rowMenu)
    expect(present.menuOnlyRows).toBe(true)
    expect(present.search).toBeTypeOf('function')
    expect(clientSeam.derive).toBeGreaterThan(beforePresent)
    const presentRows = rowActions(present, new AbortController().signal)
    expect(presentRows.open).toBeUndefined()
    expect(presentRows.menu?.menuOnlyRows).toBe(true)
    expect(presentRows.menu?.trigger('/mrfw/file.ts', 'file')).toEqual({ 'data-bound': '' })
  })
})
