/**
 * The provider contract's regressions: identity keys, a watch-less provider's
 * explicit initial read, stale-settlement drops across a hold boundary, the
 * row-gesture dispatch through `rowActions`, and the local adapter's
 * root-admission fence plus its file-address spelling.
 *
 * The tree side runs on the real store and face — no renderer — because the
 * contract under test is the listing pipeline, not the rows: `hold` receives
 * the provider, `treeBucketId` names its bucket, and every port only ever
 * sees a `WorkspaceResourceRef`.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { createFilesStore } from '../src/client/files-tree/store.ts'
import { filesFace } from '../src/client/files-tree/face.ts'
import {
  belongsTo,
  providerKey,
  rootKey,
  rowActions,
  treeBucketId,
  validRelativePath,
  type DirectoryListing,
  type FilesProviderIdentity,
  type WorkspaceFilesProvider,
  type WorkspaceResourceRef,
  type WorkspaceRootRef,
} from '../src/client/files-tree/provider.ts'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { buildSearchTree } from '../src/client/files-tree/search-tree.ts'
import { workspaceKey } from '../src/client/files-tree/search-preferences.ts'
import { childPath, windowsRoot } from '../src/client/files-tree/resource-path.ts'
import { locateFile, relativeUnderRoot, rootForPath } from '../src/client/files-tree/locate.ts'
import { createLocalWorkspaceProvider } from '../src/client/files-tree/providers/local.ts'
import { createSshWorkspaceProvider } from '../src/client/files-tree/providers/ssh.ts'
import { createRemotePreviewPort } from '../src/client/file-preview/open-port.ts'
import type { RemotePreviewIntegration } from '../src/client/file-preview/install.tsx'
import type { SshFilesIdentity } from '../src/client/file-preview/authorization.ts'
import { RemoteFilesError, type RemoteFilesListing } from '../src/remote/files-contract.ts'
import type { RemoteFilesClient } from '../src/client/remote-files-client.ts'

const SESSION = 'session-1' as SessionId
const OWNER = 'pane-1' as TabId

/** An identity fixture — identical display paths still differ by these fields. */
const identity = (patch: Partial<FilesProviderIdentity> = {}): FilesProviderIdentity => ({
  sessionId: SESSION,
  root: { kind: 'additional', rootId: 'root-a' },
  incarnation: '2026-09-12T00:00:00.000Z',
  ...patch,
})

describe('provider identity keys', () => {
  it('keys a provider by session, root discriminant, and incarnation — never a path', () => {
    const base = providerKey(identity())
    // Another session browsing the same registration is another provider.
    expect(providerKey(identity({ sessionId: 'session-2' as SessionId }))).not.toBe(base)
    // Another registered root under the same session is another provider.
    expect(providerKey(identity({ root: { kind: 'additional', rootId: 'root-b' } }))).not.toBe(base)
    // A remote environment's root — even with a colliding root id — is another provider.
    expect(providerKey(identity({
      root: { kind: 'remote', environmentId: 'env-1', rootId: 'root-a' },
    }))).not.toBe(base)
    expect(providerKey(identity({
      root: { kind: 'remote', environmentId: 'env-2', rootId: 'root-a' },
    }))).not.toBe(base)
    // The primary root shares no key with any registered root.
    expect(providerKey(identity({ root: { kind: 'primary' } }))).not.toBe(base)
    // A re-granted root — a new incarnation — is a different provider, so the
    // old grant's records can never serve its tree.
    expect(providerKey(identity({ incarnation: '2026-11-24T00:00:00.000Z' }))).not.toBe(base)
  })

  it('keys a bucket by owner and provider, so two owners of one root never share a tree', () => {
    const id = identity()
    const bucket = treeBucketId(OWNER, id)
    expect(treeBucketId('pane-2' as TabId, id)).not.toBe(bucket)
    expect(treeBucketId(OWNER, identity({ root: { kind: 'additional', rootId: 'root-b' } }))).not.toBe(bucket)
    expect(treeBucketId(OWNER, identity({ incarnation: 'later' }))).not.toBe(bucket)
  })

  it('keeps the root reference the only identity inside rootKey', () => {
    expect(rootKey({ kind: 'remote', environmentId: 'env-1', rootId: 'r' }))
      .not.toBe(rootKey({ kind: 'remote', environmentId: 'env-2', rootId: 'r' }))
    expect(rootKey({ kind: 'additional', rootId: 'r' }))
      .not.toBe(rootKey({ kind: 'remote', environmentId: 'env-1', rootId: 'r' }))
  })

  it('admits only well-formed relative paths inside the provider root', () => {
    const id = identity()
    const root = id.root
    const ref = (relativePath: string, override?: WorkspaceRootRef): WorkspaceResourceRef => ({
      root: override ?? root,
      relativePath,
    })
    expect(belongsTo(id, ref(''))).toBe(true)
    expect(belongsTo(id, ref('src/inner.ts'))).toBe(true)
    expect(belongsTo(id, ref('../escape'))).toBe(false)
    expect(belongsTo(id, ref('a//b'))).toBe(false)
    expect(belongsTo(id, ref('a/./b'))).toBe(false)
    expect(belongsTo(id, ref('x', { kind: 'additional', rootId: 'root-b' }))).toBe(false)
    expect(validRelativePath('a\0b')).toBe(false)
  })
})

/** A list-only provider whose resources live under a synthetic tree root. */
function fakeProvider(options: {
  readonly entries?: { readonly name: string; readonly type: 'file' | 'directory' }[]
  readonly onList?: (resource: WorkspaceResourceRef) => void
  readonly gate?: () => Promise<void>
  readonly preview?: WorkspaceFilesProvider['preview']
} = {}): WorkspaceFilesProvider {
  const treeRoot = 'mrfw-root:/env-1/r-1'
  const root: WorkspaceRootRef = { kind: 'remote', environmentId: 'env-1', rootId: 'r-1' }
  return {
    identity: { sessionId: SESSION, root, incarnation: 'grant-1' },
    treeRoot,
    resource: (treePath) => {
      if (treePath === treeRoot) return { root, relativePath: '' }
      const prefix = `${treeRoot}/`
      return treePath.startsWith(prefix) ? { root, relativePath: treePath.slice(prefix.length) } : undefined
    },
    listDirectory: async (resource): Promise<DirectoryListing> => {
      options.onList?.(resource)
      if (options.gate !== undefined) await options.gate()
      return { ok: true, value: { entries: options.entries ?? [{ name: 'only.ts', type: 'file' }], truncated: false } }
    },
    ...(options.preview === undefined ? {} : { preview: options.preview }),
  }
}

describe('a watch-less provider through the real face and store', () => {
  it('performs its explicit initial read — exactly one list, no stream, one entry', async () => {
    const instance = createFilesStore().create('spec')
    const face = filesFace(instance.actions)
    const calls: WorkspaceResourceRef[] = []
    const provider = fakeProvider({ onList: resource => { calls.push(resource) } })
    const controller = new AbortController()
    const bucket = treeBucketId(OWNER, provider.identity)

    face.hold(bucket, provider, controller.signal)
    await vi.waitFor(() => {
      const level = instance.getSnapshot().byTab[bucket]?.levels[provider.treeRoot]
      expect(level?.kind).toBe('ready')
    })
    // No watchDirectory means no parked stream and no wait for a ready frame:
    // the root level's own listing is what opened it.
    expect(calls).toEqual([{ root: { kind: 'remote', environmentId: 'env-1', rootId: 'r-1' }, relativePath: '' }])
    const state = instance.getSnapshot().byTab[bucket]
    expect(state?.root).toBe(provider.treeRoot)
    const level = state?.levels[provider.treeRoot]
    expect(level?.kind === 'ready' ? level.level.entries : []).toEqual([{ name: 'only.ts', type: 'file' }])
  })

  it('drops an outstanding listing when the hold ended and a replacement asked the same path', async () => {
    const instance = createFilesStore().create('spec')
    const face = filesFace(instance.actions)
    let release: (() => void) | undefined
    const calls: WorkspaceResourceRef[] = []
    let call = 0
    // The stale answer carries `stale.ts`, the replacement `fresh.ts`.
    const entries = [
      [{ name: 'stale.ts', type: 'file' as const }],
      [{ name: 'fresh.ts', type: 'file' as const }],
    ]
    const root: WorkspaceRootRef = { kind: 'remote', environmentId: 'env-1', rootId: 'r-1' }
    const treeRoot = 'mrfw-root:/env-1/r-1'
    const gated: WorkspaceFilesProvider = {
      identity: { sessionId: SESSION, root, incarnation: 'grant-1' },
      treeRoot,
      resource: (treePath) => {
        if (treePath === treeRoot) return { root, relativePath: '' }
        const prefix = `${treeRoot}/`
        return treePath.startsWith(prefix) ? { root, relativePath: treePath.slice(prefix.length) } : undefined
      },
      listDirectory: async (resource): Promise<DirectoryListing> => {
        calls.push(resource)
        const which = call
        call += 1
        await new Promise<void>(resolve => { release = resolve })
        return { ok: true, value: { entries: entries[which] ?? entries[1]!, truncated: false } }
      },
    }
    const controller = new AbortController()
    const bucket = treeBucketId(OWNER, gated.identity)

    // First hold: the root listing parks inside its gate.
    face.hold(bucket, gated, controller.signal)
    await vi.waitFor(() => { expect(calls).toHaveLength(1) })
    // The hold ends (the body unmounted); a new hold on the same provider
    // re-opens the kept bucket and asks the same path again.
    face.release(bucket)
    face.hold(bucket, gated, controller.signal)
    await vi.waitFor(() => { expect(calls).toHaveLength(2) })
    // The stale answer lands first: its token is gone, so it writes nothing.
    release?.()
    await new Promise(resolve => setTimeout(resolve, 0))
    // The replacement's answer is what the level keeps.
    await vi.waitFor(() => {
      const level = instance.getSnapshot().byTab[bucket]?.levels[gated.treeRoot]
      expect(level?.kind).toBe('ready')
      expect(level?.kind === 'ready' ? level.level.entries : []).toEqual([{ name: 'fresh.ts', type: 'file' }])
    })
    // The stale entry never overwrote it.
    expect(JSON.stringify(instance.getSnapshot().byTab[bucket])).not.toContain('stale.ts')
  })


  it('prunes a deleted child with the provider join rule when its parent name ends in a literal backslash', async () => {
    const instance = createFilesStore().create('spec')
    const face = filesFace(instance.actions)
    const root: WorkspaceRootRef = { kind: 'remote', environmentId: 'env-1', rootId: 'r-1' }
    const treeRoot = '/mrfw'
    const parentName = 'literal\\'
    const parentKey = `${treeRoot}/${parentName}`
    const childKey = `${parentKey}/sub`
    let parentEntries: { readonly name: string; readonly type: 'directory' }[] = [{ name: 'sub', type: 'directory' }]
    let parentLists = 0
    const provider: WorkspaceFilesProvider = {
      identity: { sessionId: SESSION, root, incarnation: 'grant-1' },
      treeRoot,
      joinChild: (parent, name) => `${parent}/${name}`,
      resource: (treePath) => {
        if (treePath === treeRoot) return { root, relativePath: '' }
        const prefix = `${treeRoot}/`
        return treePath.startsWith(prefix) ? { root, relativePath: treePath.slice(prefix.length) } : undefined
      },
      listDirectory: async (resource): Promise<DirectoryListing> => {
        if (resource.relativePath === '') {
          return { ok: true, value: { entries: [{ name: parentName, type: 'directory' }], truncated: false } }
        }
        if (resource.relativePath === parentName) {
          parentLists++
          return { ok: true, value: { entries: parentEntries, truncated: false } }
        }
        if (resource.relativePath === `${parentName}/sub`) {
          return { ok: true, value: { entries: [{ name: 'old.txt', type: 'file' }], truncated: false } }
        }
        return { ok: true, value: { entries: [], truncated: false } }
      },
    }
    const controller = new AbortController()
    const bucket = treeBucketId(OWNER, provider.identity)
    face.hold(bucket, provider, controller.signal)
    await vi.waitFor(() => {
      expect(instance.getSnapshot().byTab[bucket]?.levels[treeRoot]?.kind).toBe('ready')
    })

    face.toggle(bucket, treeRoot, parentKey, instance.getSnapshot().byTab[bucket]!.expanded, controller.signal)
    await vi.waitFor(() => {
      expect(instance.getSnapshot().byTab[bucket]?.levels[parentKey]?.kind).toBe('ready')
    })
    face.toggle(bucket, parentKey, childKey, instance.getSnapshot().byTab[bucket]!.expanded, controller.signal)
    await vi.waitFor(() => {
      expect(instance.getSnapshot().byTab[bucket]?.levels[childKey]?.kind).toBe('ready')
    })
    expect(instance.getSnapshot().byTab[bucket]?.expanded).toContain(childKey)

    parentEntries = []
    face.refresh(bucket)
    await vi.waitFor(() => { expect(parentLists).toBe(2) })
    await new Promise(resolve => setTimeout(resolve, 0))
    const state = instance.getSnapshot().byTab[bucket]
    expect(state?.levels[childKey]).toBeUndefined()
    expect(state?.expanded).not.toContain(childKey)
    expect(state?.expanded).toContain(parentKey)
  })
})

describe('row gestures through rowActions', () => {
  it('hands the preview port the exact resource reference and the replace-tab route', () => {
    const open = vi.fn()
    const provider = fakeProvider({
      preview: { canOpen: () => true, open },
    })
    const rows = rowActions(provider, new AbortController().signal, 'tab-9' as TabId)
    expect(rows.canOpen(`${provider.treeRoot}/file.ts`)).toBe(true)
    rows.open?.(`${provider.treeRoot}/file.ts`)
    expect(open).toHaveBeenCalledWith(
      { root: { kind: 'remote', environmentId: 'env-1', rootId: 'r-1' }, relativePath: 'file.ts' },
      { replaceTab: 'tab-9' },
    )
  })

  it('swallows gestures whose tree key maps to no resource, and dies with the signal', () => {
    const open = vi.fn()
    const canOpen = vi.fn(() => true)
    const provider = fakeProvider({ preview: { canOpen, open } })
    const controller = new AbortController()
    const rows = rowActions(provider, controller.signal)
    rows.open?.('/foreign/root/file.ts')
    expect(open).not.toHaveBeenCalled()
    controller.abort()
    rows.open?.(`${provider.treeRoot}/file.ts`)
    expect(rows.canOpen(`${provider.treeRoot}/file.ts`)).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })

  it('reports no open and no openable rows when the provider has no preview port', () => {
    const rows = rowActions(fakeProvider(), new AbortController().signal)
    expect(rows.open).toBeUndefined()
    expect(rows.canOpen('anything')).toBe(false)
    expect(rows.menu).toBeUndefined()
  })
})

describe('the local provider admission fence', () => {
  const ROOT = '/repos/payments'
  const id = identity()

  function local(overrides: {
    readonly list?: (sessionId: SessionId, path: string, signal: AbortSignal) => Promise<{ ok: true; value: { entries: never[]; truncated: boolean } }>
    readonly open?: (address: string, options?: { readonly replaceTab?: TabId }) => void
    readonly canOpen?: (address: string) => boolean
  } = {}) {
    const list = vi.fn(overrides.list ?? (async () => ({ ok: true as const, value: { entries: [], truncated: false } })))
    const open = vi.fn(overrides.open ?? (() => {}))
    const canOpen = vi.fn(overrides.canOpen ?? (() => true))
    const provider = createLocalWorkspaceProvider(
      { ...id, root: { kind: 'additional', rootId: 'root-a' } },
      ROOT,
      {
        list,
        watch: () => (async function* (): AsyncGenerator<'ready' | 'change'> { yield 'ready' })(),
        open,
        canOpen,
      },
    )
    return { provider, list, open, canOpen }
  }

  it('maps its own tree keys to resource refs and refuses foreign keys', () => {
    const { provider } = local()
    expect(provider.treeRoot).toBe(ROOT)
    expect(provider.resource(ROOT)).toEqual({ root: { kind: 'additional', rootId: 'root-a' }, relativePath: '' })
    expect(provider.resource(`${ROOT}/src/inner.ts`))
      .toEqual({ root: { kind: 'additional', rootId: 'root-a' }, relativePath: 'src/inner.ts' })
    expect(provider.resource('/repos/docs/guide')).toBeUndefined()
    expect(provider.resource(`${ROOT}/../escape`)).toBeUndefined()
  })

  it('keeps a POSIX trailing backslash distinct across tree, navigation, opening and search', async () => {
    const path = '/repos/payments\\'
    const provider = createLocalWorkspaceProvider(
      { ...id, root: { kind: 'additional', rootId: 'root-a' } }, path, {
        list: vi.fn(), watch: vi.fn(), open: vi.fn(),
        search: async () => ({ root: ROOT, matches: [], truncated: false, incomplete: false }),
      })
    const file = path + '/src\\/file'
    expect(childPath(path, 'src\\')).toBe(path + '/src\\')
    expect(relativeUnderRoot(file, path)).toBe('src\\/file')
    expect(relativeUnderRoot(file, ROOT)).toBeUndefined()
    expect(provider.resource(ROOT + '/file')).toBeUndefined()
    expect(provider.openInApp?.(provider.resource(file)!)).toBe(file)
    await expect(provider.search!({ query: 'file', excludedPaths: [], includeHidden: false, respectGitignore: true },
      new AbortController().signal)).rejects.toMatchObject({ code: 'gateway/internal' })
  })

  it.each([
    ['/\\dir\\', 'folder\\/file'],
    ['/', '\\dir\\/file'],
    ['/\\dir', 'child/file'],
    ['/normal', '\\first\\/file'],
  ])('preserves POSIX spelling through search, reveal and row ports (%s, %s)', async (path, relative) => {
    const file = path === '/' ? '/' + relative : path + '/' + relative
    const directory = file.slice(0, file.lastIndexOf('/'))
    expect(windowsRoot(path)).toBe(false)
    expect(childPath(directory, 'file')).toBe(file)
    expect(workspaceKey(path)).toBe(path)
    expect(relativeUnderRoot(file, path)).toBe(relative)
    expect(rootForPath({ primaryRoot: '/main', limit: 16, count: 1, roots: [
      { id: 'root-a', path, state: 'available', access: 'inherit', ordinal: 1, addedAt: 't' },
    ] }, file)?.id).toBe('root-a')
    const list = vi.fn(async () => ({ ok: true as const, value: { entries: [], truncated: false } }))
    const open = vi.fn()
    const canOpen = vi.fn(() => true)
    const trigger = vi.fn()
    const provider = createLocalWorkspaceProvider(
      { ...id, root: { kind: 'additional', rootId: 'root-a' } }, path, {
        list, watch: vi.fn(), open, canOpen, menu: { trigger },
        search: async () => ({ root: path, matches: [{ path: relative, type: 'file' }], truncated: false, incomplete: false }),
      })
    const signal = new AbortController().signal
    const result = await provider.search!({ query: 'file', excludedPaths: [], includeHidden: false, respectGitignore: true }, signal)
    const tree = buildSearchTree(path, result.matches, provider.joinChild)
    expect(locateFile(tree, relative).current).toBe(file)
    expect(locateFile(tree, relative.toUpperCase()).current).toBeUndefined()
    await provider.listDirectory(provider.resource(directory)!, signal)
    expect(list).toHaveBeenCalledWith(SESSION, directory, signal)
    const ref = provider.resource(file)!
    expect(ref.relativePath).toBe(relative)
    expect(provider.openInApp?.(ref)).toBe(file)
    const rows = rowActions(provider, signal)
    rows.menu?.trigger(file, 'file')
    expect(trigger).toHaveBeenCalledWith(file, 'file')
    // The pinned address encoder folds literal backslashes into separators.
    // No Viewer may receive the resulting different file.
    expect(rows.canOpen(file)).toBe(false)
    rows.open?.(file)
    provider.preview?.open(ref)
    expect(canOpen).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it('never maps a POSIX first component onto a UNC share or the reverse', async () => {
    for (const [root, foreign] of [['/\\host/share', '//host/share'], ['//host/share', '/\\host/share']] as const) {
      const provider = createLocalWorkspaceProvider(
        { ...id, root: { kind: 'additional', rootId: 'root-a' } }, root,
        { list: vi.fn(), watch: vi.fn(), open: vi.fn(),
          search: async () => ({ root: foreign, matches: [], truncated: false, incomplete: false }) })
      await expect(provider.search!({ query: 'file', excludedPaths: [], includeHidden: false, respectGitignore: true },
        new AbortController().signal)).rejects.toMatchObject({ code: 'gateway/internal' })
      expect(provider.resource(foreign + '/file')).toBeUndefined()
      expect(relativeUnderRoot(foreign + '/file', root)).toBeUndefined()
    }
  })

  it.each(['/', 'C:/', 'C:\\', '//Server/Share/', '\\\\Server\\Share\\'])(
    'keeps the filesystem or share root when opening below %s', path => {
      const open = vi.fn()
      const provider = createLocalWorkspaceProvider(
        { ...id, root: { kind: 'additional', rootId: 'root-a' } }, path,
        { list: vi.fn(), watch: vi.fn(), open })
      const file = childPath(path, 'file')
      const expected = path.replaceAll('\\', '/') + 'file'
      expect(relativeUnderRoot(expected, path)).toBe('file')
      expect(provider.openInApp?.(provider.resource(path)!)).toBe(path)
      expect(provider.resource('')).toBeUndefined()
      expect(provider.resource('C:')).toBeUndefined()
      rowActions(provider, new AbortController().signal).open?.(file)
      expect(parseFileAddress(open.mock.calls[0]![0])).toEqual({ scope: 'session', sessionId: SESSION, path: expected })
    })

  it('still joins and matches Windows drive and UNC roots across separator spellings', () => {
    for (const path of ['C:\\Repos\\', '\\\\Server\\Share\\']) {
      const provider = createLocalWorkspaceProvider(
        { ...id, root: { kind: 'additional', rootId: 'root-a' } }, path,
        { list: vi.fn(), watch: vi.fn(), open: vi.fn() })
      const file = childPath(path, 'file')
      expect(file).toBe(path.slice(0, -1) + '/file')
      expect(provider.resource(file.toLowerCase().replaceAll('\\', '/'))?.relativePath).toBe('file')
    }
  })

  it('settles a cross-root listing without a wire call', async () => {
    const { provider, list } = local()
    const foreign: WorkspaceResourceRef = { root: { kind: 'additional', rootId: 'root-b' }, relativePath: 'x' }
    const result = await provider.listDirectory(foreign, new AbortController().signal)
    expect(result.ok).toBe(false)
    expect(result.ok === false ? result.error.code : undefined).toBe('workspace-file/outside-workspace')
    expect(list).not.toHaveBeenCalled()
  })

  it('spells the session file address the viewer and open ports consume', () => {
    const { provider, open, canOpen } = local()
    const ref = provider.resource(`${ROOT}/notes.md`)!
    expect(provider.preview?.canOpen(ref)).toBe(true)
    provider.preview?.open(ref)
    const address = 'dsh-resource://file/session/session-1//repos/payments/notes.md'
    expect(canOpen).toHaveBeenCalledWith(address)
    expect(open).toHaveBeenCalledWith(address, undefined)
    provider.preview?.open(ref, { replaceTab: 'tab-9' as TabId })
    expect(open).toHaveBeenCalledWith(address, { replaceTab: 'tab-9' })
    // The open-in-app port offers the trusted local path, never a synthetic key.
    expect(provider.openInApp?.(ref)).toBe(`${ROOT}/notes.md`)
  })
})

describe('the ssh provider cancellation fence', () => {
  const id: FilesProviderIdentity = {
    sessionId: SESSION,
    root: { kind: 'remote', environmentId: 'device', rootId: 'out' },
    incarnation: 'a'.repeat(64),
  }
  const ref: WorkspaceResourceRef = { root: id.root, relativePath: 'deep' }
  const ssh = (client: RemoteFilesClient, invalidated = vi.fn()) => ({
    provider: createSshWorkspaceProvider(id, client, code => `localized:${code}`, invalidated),
    invalidated,
  })

  it('an abort landing before a late invalidating failure never evicts the current record', async () => {
    const deferred = Promise.withResolvers<never>()
    const client: RemoteFilesClient = { list: vi.fn(() => deferred.promise), wait: vi.fn(async () => {}) }
    const { provider, invalidated } = ssh(client)
    const controller = new AbortController()
    const pending = provider.listDirectory(ref, controller.signal)
    // A->B->A with the same key: this directory's signal dies while the
    // wire call is still unanswered; the late authorization failure that
    // follows must not invalidate the record the new hold already owns.
    controller.abort()
    deferred.reject(new RemoteFilesError('binding-changed'))
    const result = await pending
    expect(invalidated).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
    expect(result.ok === false ? result.error.code : undefined).toBe('gateway/internal')
  })

  it('an abort landing before a late success reports cancelled, not rows', async () => {
    const deferred = Promise.withResolvers<RemoteFilesListing>()
    const client: RemoteFilesClient = { list: vi.fn(() => deferred.promise), wait: vi.fn(async () => {}) }
    const { provider, invalidated } = ssh(client)
    const controller = new AbortController()
    const pending = provider.listDirectory(ref, controller.signal)
    controller.abort()
    deferred.resolve({ entries: [{ name: 'leaf.txt', type: 'file' }], truncated: false })
    const result = await pending
    expect(invalidated).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
  })

  it('a live request still invalidates on an authorization failure', async () => {
    const client: RemoteFilesClient = {
      list: vi.fn(async () => { throw new RemoteFilesError('root-identity-changed') }),
      wait: vi.fn(async () => {}),
    }
    const { provider, invalidated } = ssh(client)
    const result = await provider.listDirectory(ref, new AbortController().signal)
    expect(result.ok).toBe(false)
    expect(invalidated).toHaveBeenCalledTimes(1)
    expect(invalidated).toHaveBeenCalledWith('root-identity-changed')
  })

  it('a non-coded wire error localizes the connection group, never a raw message', async () => {
    const client: RemoteFilesClient = {
      list: vi.fn(async () => { throw new Error('socket hang up at 10.0.0.1:22') }),
      wait: vi.fn(async () => {}),
    }
    const { provider } = ssh(client)
    const result = await provider.listDirectory(ref, new AbortController().signal)
    expect(result.ok).toBe(false)
    if (result.ok === false) {
      expect(result.error.code).toBe('gateway/internal')
      expect(result.error.message).toBe('localized:connection-failed')
      expect(result.error.message).not.toContain('10.0.0.1')
    }
  })
})

describe('the ssh provider search port', () => {
  const id: FilesProviderIdentity = {
    sessionId: SESSION,
    root: { kind: 'remote', environmentId: 'device', rootId: 'out' },
    incarnation: 'a'.repeat(64),
  }
  const searchRequest = { query: 'x', excludedPaths: ['build'], includeHidden: true, respectGitignore: false }
  const ssh = (client: RemoteFilesClient, canSearch?: boolean, invalidated = vi.fn()) => ({
    provider: createSshWorkspaceProvider(id, client, code => `localized:${code}`, invalidated,
      undefined, undefined, canSearch),
    invalidated,
  })

  it('exposes no search port without the hint or a search-capable client', () => {
    const searching: RemoteFilesClient = {
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
      search: vi.fn(async () => ({ matches: [], incomplete: false, truncated: false })),
    }
    expect(ssh(searching).provider.search).toBeUndefined()
    expect(ssh(searching, false).provider.search).toBeUndefined()
    const listingOnly: RemoteFilesClient = {
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
    }
    expect(ssh(listingOnly, true).provider.search).toBeUndefined()
  })

  it('sends the full identity and a defensive copy of excluded paths, answering under /mrfw', async () => {
    const answer = {
      matches: [{ path: 'src/x.txt', type: 'file' as const }, { path: 'src', type: 'directory' as const }],
      incomplete: true, truncated: true,
    }
    const search = vi.fn(async () => answer)
    const { provider } = ssh({
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
      search,
    }, true)
    const request = { ...searchRequest, excludedPaths: ['build', 'dist'] }
    const result = await provider.search!(request, new AbortController().signal)
    expect(search).toHaveBeenCalledWith({
      sessionId: SESSION,
      environmentId: 'device',
      rootId: 'out',
      authorization: 'a'.repeat(64),
      query: 'x',
      excludedPaths: ['build', 'dist'],
      includeHidden: true,
      respectGitignore: false,
    }, expect.any(AbortSignal))
    // The caller's array is not handed over — a mutation cannot reach the wire.
    expect(search.mock.calls[0]?.[0].excludedPaths).not.toBe(request.excludedPaths)
    expect(result).toEqual({ root: '/mrfw', matches: answer.matches, truncated: true, incomplete: true })
  })

  it('normalizes failures like list, with localized messages and selective invalidation', async () => {
    const unauthorized = ssh({
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
      search: vi.fn(async () => { throw new RemoteFilesError('search-not-authorized') }),
    }, true)
    await expect(unauthorized.provider.search!(searchRequest, new AbortController().signal))
      .rejects.toMatchObject({ code: 'gateway/internal', message: 'localized:search-not-authorized' })
    // Non-invalidating: search loss must not evict the browsed tree.
    expect(unauthorized.invalidated).not.toHaveBeenCalled()

    const bound = ssh({
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
      search: vi.fn(async () => { throw new RemoteFilesError('binding-changed') }),
    }, true)
    await expect(bound.provider.search!(searchRequest, new AbortController().signal))
      .rejects.toMatchObject({ code: 'gateway/internal', message: 'localized:binding-changed' })
    expect(bound.invalidated).toHaveBeenCalledWith('binding-changed')

    const raw = ssh({
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
      search: vi.fn(async () => { throw new Error('socket hang up 10.0.0.1') }),
    }, true)
    await expect(raw.provider.search!(searchRequest, new AbortController().signal))
      .rejects.toMatchObject({ code: 'gateway/internal', message: 'localized:connection-failed' })
  })

  it('reports a post-response abort as cancelled, never a late answer', async () => {
    const controller = new AbortController()
    const search = vi.fn(async (_request: never, _signal: AbortSignal) => {
      controller.abort()
      return { matches: [], incomplete: false, truncated: false }
    })
    const { provider } = ssh({
      list: vi.fn(async () => ({ entries: [], truncated: false })),
      wait: vi.fn(async () => {}),
      search,
    }, true)
    await expect(provider.search!(searchRequest, controller.signal))
      .rejects.toMatchObject({ code: 'gateway/internal', message: 'localized:cancelled' })
  })
})

describe('the remote preview port', () => {
  const identity: SshFilesIdentity = {
    sessionId: SESSION,
    root: { kind: 'remote', environmentId: 'device', rootId: 'out' },
    incarnation: 'a'.repeat(64),
  }
  const ref = (relativePath: string, root = identity.root): WorkspaceResourceRef => ({ root, relativePath })
  /** A fake integration whose route answer the test flips mid-flight. */
  const fakeIntegration = () => {
    const state = { route: true }
    const open = vi.fn()
    const integration: RemotePreviewIntegration = {
      canRoute: () => state.route,
      open,
    }
    return { integration, open, state }
  }

  it('forwards the exact root, relative path, label and replace-tab to the integration', () => {
    const { integration, open } = fakeIntegration()
    const port = createRemotePreviewPort(identity, 'prod box', integration)
    const resource = ref('src/inner.ts')
    expect(port.canOpen(resource)).toBe(true)
    port.open(resource)
    expect(open).toHaveBeenCalledWith(identity, 'src/inner.ts', 'prod box', undefined, undefined)
    port.open(resource, { replaceTab: 'tab-9' as TabId })
    expect(open).toHaveBeenLastCalledWith(identity, 'src/inner.ts', 'prod box', { replaceTab: 'tab-9' }, undefined)
  })

  it('answers canOpen with the LIVE route answer, not the construction-time one', () => {
    const { integration, state } = fakeIntegration()
    const port = createRemotePreviewPort(identity, 'prod box', integration)
    const resource = ref('notes.md')
    expect(port.canOpen(resource)).toBe(true)
    state.route = false
    expect(port.canOpen(resource)).toBe(false)
    // A route refused at call time never reaches the integration.
    port.open(resource)
    expect(integration.open).not.toHaveBeenCalled()
    state.route = true
    expect(port.canOpen(resource)).toBe(true)
  })

  it('admits only its own root\'s non-empty remote-relative rows', () => {
    const { integration, open } = fakeIntegration()
    const port = createRemotePreviewPort(identity, 'prod box', integration)
    // The root row itself — no file — is never openable.
    expect(port.canOpen(ref(''))).toBe(false)
    // A foreign root's row with an admissible path is still refused.
    expect(port.canOpen(ref('src/inner.ts', { kind: 'remote', environmentId: 'device', rootId: 'other' }))).toBe(false)
    expect(port.canOpen(ref('src/inner.ts', { kind: 'additional', rootId: 'out' }))).toBe(false)
    // Lexically invalid remote paths never reach the integration.
    for (const bad of ['../escape', 'a//b', 'a/./b', 'a/../b', '\0x']) {
      expect(port.canOpen(ref(bad))).toBe(false)
    }
    // Literal backslashes are legal POSIX name bytes — admitted, not "fixed".
    expect(port.canOpen(ref('dir\\name.txt'))).toBe(true)
    port.open(ref('a//b'))
    expect(open).not.toHaveBeenCalled()
  })
})
