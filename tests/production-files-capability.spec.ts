/**
 * Focused production checks for ACC-FILES-013: the root Files providers and
 * row-action adapters derive optional-port capability surfaces through the
 * package helper, so absent viewer/local/remote/menu ports stay inert.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import {
  deriveFilesCapabilitySurfaces,
  filesCapabilityAvailable,
  filesPreviewDestinationAvailable,
  filesViewerDestinations,
} from '../packages/features/src/files.ts'
import {
  rowActions,
  type FilesProviderIdentity,
  type WorkspaceFilesProvider,
  type WorkspaceRootRef,
} from '../src/client/files-tree/provider.ts'
import {
  createLocalWorkspaceProvider,
  type LocalWorkspacePorts,
} from '../src/client/files-tree/providers/local.ts'
import { createSshWorkspaceProvider } from '../src/client/files-tree/providers/ssh.ts'
import type { FilesMenuSeat } from '../src/client/files-tree/context-menu.ts'
import type { RemoteFilesClient } from '../src/client/remote-files-client.ts'
import { nativeTreeInput } from '../src/compat/files-tree.ts'

const SESSION = 'session-proof' as SessionId
const OWNER = 'tab-proof' as TabId
const LOCAL_ROOT = '/proof/workspace'
const REMOTE_ROOT = '/mrfw'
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

function localPorts(overrides: Partial<LocalWorkspacePorts> = {}): LocalWorkspacePorts {
  return {
    list: vi.fn(async () => ({ ok: true as const, value: { entries: [], truncated: false } })),
    watch: () => (async function* (): AsyncGenerator<'ready' | 'change'> { yield 'ready' })(),
    open: vi.fn(),
    ...overrides,
  }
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

const previewPort = () => {
  const open = vi.fn()
  return {
    canOpen: vi.fn(() => true),
    canOpenIn: vi.fn(() => true),
    open,
  }
}

describe('package Files capability seam', () => {
  it('keeps absent local/remote/viewer/open/menu ports capability-missing', () => {
    const absent = deriveFilesCapabilitySurfaces()
    expect(absent).toEqual({
      local: 'capability-missing',
      remote: 'capability-missing',
      viewer: 'capability-missing',
      open: 'capability-missing',
      menu: 'capability-missing',
      search: 'capability-missing',
      menuOnlyRows: false,
    })
    expect(filesCapabilityAvailable(absent.open)).toBe(false)
    expect(filesViewerDestinations(undefined)).toEqual([])
  })

  it('derives available surfaces and preview destinations only from mounted ports', () => {
    const viewer = { canOpen: () => true, hasFloatController: () => true }
    const preview = previewPort()
    const menu = vi.fn()
    const surfaces = deriveFilesCapabilitySurfaces({
      local: { list: async () => ({ ok: true, value: [] }) },
      remote: { list: async () => ({ entries: [], truncated: false }) },
      viewerCandidates: viewer,
      preview,
      menu,
      search: async () => ({ root: LOCAL_ROOT, matches: [], truncated: false, incomplete: false }),
      menuOnlyRows: true,
    })
    expect(surfaces).toEqual({
      local: 'available',
      remote: 'available',
      viewer: 'available',
      open: 'available',
      menu: 'available',
      search: 'available',
      menuOnlyRows: true,
    })
    expect(filesCapabilityAvailable(surfaces.open)).toBe(true)
    expect(filesViewerDestinations(viewer)).toEqual(['sidebar'])
    expect(filesViewerDestinations(viewer, true)).toEqual(['sidebar', 'float'])
    expect(filesPreviewDestinationAvailable(preview, {}, 'sidebar')).toBe(true)
    expect(filesPreviewDestinationAvailable(undefined, {}, 'sidebar')).toBe(false)
    expect(filesPreviewDestinationAvailable({ canOpenIn: () => { throw new Error('dead port') } }, {}, 'float'))
      .toBe(false)
    // The open surface needs a live viewer port unless a legacy host opts in.
    expect(deriveFilesCapabilitySurfaces({ preview }).open).toBe('capability-missing')
    expect(deriveFilesCapabilitySurfaces({ preview, legacyOpenable: true }).open).toBe('available')
  })
})

describe('root provider and row-action capability surfaces', () => {
  it('omits local search and row-menu ports that were not injected', () => {
    const ports = localPorts()
    const provider = createLocalWorkspaceProvider(localIdentity, LOCAL_ROOT, ports)
    const rows = rowActions(provider, new AbortController().signal)
    expect(provider.preview).toBeDefined()
    expect(provider.search).toBeUndefined()
    expect(provider.rowMenu).toBeUndefined()
    expect(provider.menuOnlyRows).toBeUndefined()
    expect(rows.open).toBeDefined()
    expect(rows.canOpen(`${LOCAL_ROOT}/a.txt`)).toBe(true)
    expect(rows.menu).toBeUndefined()

    const capabilities = deriveFilesCapabilitySurfaces({
      local: ports,
      preview: provider.preview,
      viewerCandidates: undefined,
      menu: undefined,
      search: undefined,
      legacyOpenable: true,
    })
    expect(capabilities).toMatchObject({
      local: 'available',
      viewer: 'capability-missing',
      open: 'available',
      menu: 'capability-missing',
      search: 'capability-missing',
    })
    expect(filesCapabilityAvailable(capabilities.open)).toBe(true)
  })

  it('exposes local viewer, menu, and search only through injected ports', () => {
    const menu: FilesMenuSeat = {
      trigger: vi.fn(() => ({ 'data-menu': '' })),
    }
    const search = vi.fn(async () => ({
      root: LOCAL_ROOT,
      matches: [],
      truncated: false,
      incomplete: false,
    }))
    const canOpen = vi.fn(() => false)
    const ports = localPorts({ canOpen, menu, search })
    const provider = createLocalWorkspaceProvider(localIdentity, LOCAL_ROOT, ports)
    expect(provider.search).toBeTypeOf('function')
    expect(provider.rowMenu).toBeDefined()
    expect(provider.menuOnlyRows).toBeUndefined()
    const ref = provider.resource(`${LOCAL_ROOT}/a.txt`)!
    expect(provider.preview?.canOpen(ref)).toBe(false)
    expect(canOpen).toHaveBeenCalled()
    const rows = rowActions(provider, new AbortController().signal, OWNER)
    expect(rows.canOpen(`${LOCAL_ROOT}/a.txt`)).toBe(false)
    expect(rows.menu).toBeDefined()
    expect(rows.menu?.menuOnlyRows).toBeUndefined()
    expect(rows.menu?.trigger(`${LOCAL_ROOT}/a.txt`, 'file')).toEqual({ 'data-menu': '' })
    expect(rows.menu?.trigger('/foreign/file.txt', 'file')).toBeUndefined()
    const capabilities = deriveFilesCapabilitySurfaces({
      local: ports,
      preview: provider.preview,
      viewerCandidates: canOpen,
      menu,
      search,
      legacyOpenable: true,
    })
    expect(capabilities).toMatchObject({
      viewer: 'available',
      open: 'available',
      menu: 'available',
      search: 'available',
    })
    expect(filesCapabilityAvailable(capabilities.menu)).toBe(true)
  })

  it('keeps SSH preview, search, and menu-only rows inert on absent ports', () => {
    const client: RemoteFilesClient = {
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
    }
    const bare = createSshWorkspaceProvider(remoteIdentity, client, code => code, () => {})
    expect(bare.preview).toBeUndefined()
    expect(bare.rowMenu).toBeUndefined()
    expect(bare.menuOnlyRows).toBeUndefined()
    expect(bare.search).toBeUndefined()
    const bareRows = rowActions(bare, new AbortController().signal)
    expect(bareRows.open).toBeUndefined()
    expect(bareRows.canOpen(`${REMOTE_ROOT}/file.ts`)).toBe(false)
    expect(bareRows.menu).toBeUndefined()

    const rowMenu = vi.fn(() => ({ 'data-bound': '' }))
    const menuOnly = createSshWorkspaceProvider(
      remoteIdentity, client, code => code, () => {}, undefined, rowMenu,
    )
    expect(menuOnly.preview).toBeUndefined()
    expect(menuOnly.rowMenu).toBe(rowMenu)
    expect(menuOnly.menuOnlyRows).toBe(true)
    const menuRows = rowActions(menuOnly, new AbortController().signal)
    expect(menuRows.open).toBeUndefined()
    expect(menuRows.canOpen(`${REMOTE_ROOT}/file.ts`)).toBe(false)
    expect(menuRows.menu?.menuOnlyRows).toBe(true)
    expect(menuRows.menu?.trigger(`${REMOTE_ROOT}/file.ts`, 'file')).toEqual({ 'data-bound': '' })
    expect(rowMenu).toHaveBeenCalled()
  })

  it('exposes SSH preview/menu surfaces in parity with the package capability helper', () => {
    const client: RemoteFilesClient = {
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
    }
    const preview = previewPort()
    const rowMenu = vi.fn(() => ({ 'data-bound': '' }))
    const provider = createSshWorkspaceProvider(
      remoteIdentity, client, code => code, () => {}, preview, rowMenu,
    )
    const capabilities = deriveFilesCapabilitySurfaces({
      remote: client,
      preview,
      viewerCandidates: preview,
      menu: rowMenu,
      menuOnlyRows: true,
    })
    expect(capabilities).toMatchObject({
      remote: 'available',
      viewer: 'available',
      open: 'available',
      menu: 'available',
      menuOnlyRows: true,
    })
    expect(provider.preview).toBe(preview)
    expect(provider.rowMenu).toBe(rowMenu)
    expect(provider.menuOnlyRows).toBe(true)
    const rows = rowActions(provider, new AbortController().signal)
    expect(rows.menu?.menuOnlyRows).toBe(true)
    expect(rows.canOpen(`${REMOTE_ROOT}/file.ts`)).toBe(true)
    rows.open?.(`${REMOTE_ROOT}/file.ts`)
    expect(preview.open).toHaveBeenCalledWith(
      { root: remoteIdentity.root, relativePath: 'file.ts' },
      undefined,
    )
    expect(preview.canOpenIn).not.toHaveBeenCalled()
  })

  it('exposes SSH search only with the hint and a search-capable client', () => {
    const search = vi.fn(async () => ({ matches: [], truncated: false, incomplete: false }))
    const client: RemoteFilesClient = {
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
      search,
    }
    const hinted = createSshWorkspaceProvider(
      remoteIdentity, client, code => code, () => {}, undefined, undefined, true,
    )
    expect(hinted.search).toBeTypeOf('function')
    const unhinted = createSshWorkspaceProvider(
      remoteIdentity, client, code => code, () => {}, undefined, undefined, false,
    )
    expect(unhinted.search).toBeUndefined()
    const clientWithoutSearch: RemoteFilesClient = {
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
    }
    expect(createSshWorkspaceProvider(
      remoteIdentity, clientWithoutSearch, code => code, () => {}, undefined, undefined, true,
    ).search).toBeUndefined()
  })

  it('does not fabricate open or menu controls from incomplete provider ports', () => {
    const partialPreview = baseProvider({
      preview: { canOpen: () => true } as never,
    })
    const partialRows = rowActions(partialPreview, new AbortController().signal)
    expect(partialRows.open).toBeUndefined()
    expect(partialRows.canOpen(`${LOCAL_ROOT}/a.txt`)).toBe(false)
    expect(partialRows.menu).toBeUndefined()

    const menuOnlyWithoutSeat = baseProvider({ menuOnlyRows: true })
    const noSeatRows = rowActions(menuOnlyWithoutSeat, new AbortController().signal)
    expect(noSeatRows.open).toBeUndefined()
    expect(noSeatRows.menu).toBeUndefined()
    expect(noSeatRows.canOpen(`${LOCAL_ROOT}/a.txt`)).toBe(false)

    const menuWithPreview = baseProvider({
      preview: previewPort(),
      rowMenu: () => ({ 'data-bound': '' }),
      menuOnlyRows: true,
    })
    const rows = rowActions(menuWithPreview, new AbortController().signal)
    expect(rows.open).toBeDefined()
    expect(rows.menu?.menuOnlyRows).toBe(true)
  })
})

describe('compat Files tree capability inputs', () => {
  it('forwards Factory menu/viewer capability inputs only when present', () => {
    const state = { root: LOCAL_ROOT, levels: {}, expanded: [] }
    const base = nativeTreeInput<string>(state, failure => failure, () => {}, () => {}) as Record<string, unknown>
    expect('rowTriggerProps' in base).toBe(false)
    expect('canOpen' in base).toBe(false)

    const trigger = () => ({ 'data-bound': '' })
    const canOpen = () => true
    const input = nativeTreeInput<string>(state, failure => failure, () => {}, () => {}, {
      rowTriggerProps: trigger as never,
      canOpen,
    })
    expect(input.rowTriggerProps).toBe(trigger)
    expect(input.canOpen).toBe(canOpen)
    const capabilities = deriveFilesCapabilitySurfaces({
      menu: trigger,
      viewerCandidates: canOpen,
    })
    expect(capabilities).toMatchObject({ menu: 'available', viewer: 'available' })
  })

  it('omits malformed capability inputs instead of exposing fabricated controls', () => {
    const state = { root: LOCAL_ROOT, levels: {}, expanded: [] }
    const input = nativeTreeInput<string>(state, failure => failure, () => {}, () => {}, {
      rowTriggerProps: {} as never,
      canOpen: 'yes' as never,
    }) as Record<string, unknown>
    expect('rowTriggerProps' in input).toBe(false)
    expect('canOpen' in input).toBe(false)
  })
})
