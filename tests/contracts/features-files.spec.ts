import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { digestValue } from '../../packages/features/src/internal/contracts.ts'
import {
  createTestFeatureGate,
  denialCode,
  featureBudget,
  featureOrigin,
  featureScope,
  type TestFeatureGate,
} from '../support/feature-fixtures.ts'
import {
  FILE_PREVIEW_RESOURCE_PREFIX,
  FILES_AUTH_ERROR_CODES,
  REMOTE_FILES_ENDPOINTS,
  REMOTE_FILES_ERROR_CODES,
  REMOTE_FILES_LIMITS,
  classifyFilesError,
  createFilesFeature,
  createPreviewResourceId,
  fileNodeIdentity,
  isAuthorizedErrorCode,
  isPreviewResourceAddress,
  localOpenAddress,
  parseRemoteFilesRequest,
  parseRemoteFilesResponse,
  remoteFilesBindingAccepts,
  remoteFilesBindingRejection,
  type FilesFeatureLimitsInput,
  type RemoteFilesAuthorizationGrant,
  type RemoteFilesAuthorizationInput,
  type RemoteFilesAuthorizationPort,
  type RemoteFilesBinding,
  type RemoteIoDownloadCancelRequest,
  type RemoteIoDownloadNextRequest,
  type RemoteIoListRequest,
  type RemoteIoReadRequest,
} from '../../packages/features/src/files.ts'

const hash = 'a'.repeat(64)

function listRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: 'session-feature',
    environmentId: 'env-one',
    rootId: 'work',
    relativePath: 'src/app.ts',
    authorization: hash,
    ...overrides,
  }
}

describe('ACC-FILES-001 node identity', () => {
  it('ACC-FILES-001 keys node identity by root reference, validated relative path, pane/tab, session and authorization incarnation', () => {
    const scope1 = featureScope({
      incarnation: 'inc-1',
      roots: [{ id: 'active', path: '/tmp/active', incarnation: 'root-inc-1' }],
    })
    const scope2 = featureScope({
      incarnation: 'inc-2',
      roots: [{ id: 'active', path: '/tmp/active', incarnation: 'root-inc-1' }],
    })
    const base = {
      sessionId: 'session-feature',
      paneId: 'pane-a',
      tabId: 'tab-1',
      root: { kind: 'additional', rootId: 'active' } as const,
      components: ['src', 'index.ts'],
    }
    const first = fileNodeIdentity({ ...base, scope: scope1 })
    const second = fileNodeIdentity({ ...base, scope: scope2 })
    expect(first).not.toBe(second)
    expect(fileNodeIdentity({ ...base, scope: scope1, paneId: 'pane-b' })).not.toBe(first)
    expect(fileNodeIdentity({ ...base, scope: scope1, tabId: 'tab-2' })).not.toBe(first)
    expect(fileNodeIdentity({ ...base, scope: scope1, sessionId: 'other-session' })).not.toBe(first)
    expect(fileNodeIdentity({ ...base, scope: scope1, root: 'primary' })).not.toBe(first)
    expect(fileNodeIdentity({ ...base, scope: scope1, components: ['src', 'other.ts'] })).not.toBe(first)
    expect(fileNodeIdentity({ ...base, scope: scope1, rootIncarnation: 'root-inc-2' })).not.toBe(first)
    const remote = fileNodeIdentity({
      ...base,
      scope: scope1,
      root: { kind: 'remote', environmentId: 'env-one', rootId: 'work' },
      rootIncarnation: 'remote-inc-1',
      displayPath: 'user@host:22/srv/root/src/index.ts',
    })
    expect(remote).not.toBe(first)
  })

  it('ACC-FILES-001 ignores display path, remote spelling and user@host:port/path when computing a node key', () => {
    const scope = featureScope({ incarnation: 'inc-1' })
    const input = {
      sessionId: 'session-feature',
      paneId: 'pane-a',
      tabId: 'tab-1',
      root: 'primary' as const,
      components: ['src', 'index.ts'],
      scope,
    }
    const plain = fileNodeIdentity(input)
    expect(fileNodeIdentity({ ...input, displayPath: '/display/only/index.ts' })).toBe(plain)
    expect(fileNodeIdentity({ ...input, remoteSpelling: 'user@host:2222/srv/primary/src/index.ts' })).toBe(plain)
    expect(fileNodeIdentity({ ...input, userAtHostPortPath: 'user@host:2222/srv/primary/src/index.ts' })).toBe(plain)
    expect(plain).not.toContain('display')
    expect(plain).not.toContain('user@host')
    expect(plain).not.toContain('/srv/primary')
    expect(plain).not.toContain('/display/only')
  })

  it('ACC-FILES-001 rejects absolute, escape and empty relative components', () => {
    const base = {
      sessionId: 'session-feature',
      paneId: 'pane-a',
      tabId: 'tab-1',
      root: 'primary' as const,
      incarnation: 'inc-1',
    }
    expect(() => fileNodeIdentity({ ...base, components: ['/abs'] })).toThrow()
    expect(() => fileNodeIdentity({ ...base, components: ['..'] })).toThrow()
    expect(() => fileNodeIdentity({ ...base, components: ['a', ''] })).toThrow()
    expect(() => fileNodeIdentity({ ...base, components: ['a/b'] })).toThrow()
    expect(() => fileNodeIdentity({ ...base, relativePath: '/abs/file' })).toThrow()
    expect(() => fileNodeIdentity({ ...base, relativePath: 'a/../b' })).toThrow()
    expect(() => fileNodeIdentity({ ...base, relativePath: 'a//b' })).toThrow()
    expect(() => fileNodeIdentity({ ...base, components: [] })).not.toThrow()
  })
})

describe('ACC-FILES-005 failure classification', () => {
  it('ACC-FILES-005 classifies only the seven authorization codes as terminal and row/request codes as nonterminal', () => {
    expect(FILES_AUTH_ERROR_CODES).toEqual([
      'provider-unavailable',
      'capability-unsupported',
      'session-unavailable',
      'root-unregistered',
      'root-identity-changed',
      'binding-changed',
      'environment-changed',
    ])
    for (const code of FILES_AUTH_ERROR_CODES) {
      expect(isAuthorizedErrorCode(code)).toBe(true)
      expect(classifyFilesError(code)).toBe('terminal')
    }
    for (const code of [
      'permission-denied',
      'resource-budget',
      'connection-failed',
      'connection-lost',
      'timeout',
      'cancelled',
      'invalid-listing',
      'invalid-request',
      'preview-not-authorized',
      'search-not-authorized',
      'download-not-authorized',
      'invalid-download',
      'file-too-large',
      'preview-expired',
    ]) {
      expect(isAuthorizedErrorCode(code)).toBe(false)
      expect(classifyFilesError(code)).toBe('nonterminal')
      expect(REMOTE_FILES_ERROR_CODES).toContain(code)
    }
  })
})

describe('ACC-FILES-003 binding opt-ins', () => {
  const readListing = { actions: ['read'], directoryListing: 'stable-path' } as const

  it('ACC-FILES-003 requires read and directoryListing together and never inherits preview/search/download opt-ins', () => {
    expect(remoteFilesBindingAccepts(readListing, 'list')).toBe(true)
    expect(remoteFilesBindingAccepts({ actions: ['read'] }, 'list')).toBe(false)
    expect(remoteFilesBindingAccepts({ directoryListing: 'stable-path' }, 'list')).toBe(false)
    expect(remoteFilesBindingAccepts({ actions: ['write'], directoryListing: 'stable-path' }, 'list')).toBe(false)

    expect(remoteFilesBindingAccepts(readListing, 'preview')).toBe(false)
    expect(remoteFilesBindingAccepts(readListing, 'search')).toBe(false)
    expect(remoteFilesBindingAccepts(readListing, 'download')).toBe(false)
    expect(remoteFilesBindingRejection(readListing, 'preview')).toBe('preview-not-authorized')
    expect(remoteFilesBindingRejection(readListing, 'search')).toBe('search-not-authorized')
    expect(remoteFilesBindingRejection(readListing, 'download')).toBe('download-not-authorized')
  })

  it('ACC-FILES-003 requires the independent assertion and matching endpoint transport for preview, search and download', () => {
    const preview = { ...readListing, filePreview: 'stable-path', previewTransport: 'sftp-binary-v1' }
    expect(remoteFilesBindingAccepts(preview, 'preview')).toBe(true)
    expect(remoteFilesBindingAccepts(preview, 'search')).toBe(false)
    expect(remoteFilesBindingAccepts({ ...readListing, filePreview: 'stable-path' }, 'preview')).toBe(false)
    expect(remoteFilesBindingAccepts({ ...readListing, filePreview: 'stable-path', preview: 'sftp-binary-v2' }, 'preview')).toBe(false)

    const search = { ...readListing, fileSearch: 'stable-path', endpoint: { search: 'sftp-search-v1' } }
    expect(remoteFilesBindingAccepts(search, 'search')).toBe(true)
    expect(remoteFilesBindingAccepts({ ...readListing, fileSearch: 'stable-path', endpoint: { search: 'sftp-search-v1' } }, 'preview')).toBe(false)
    expect(remoteFilesBindingAccepts({ ...readListing, fileSearch: 'stable-path' }, 'search')).toBe(false)

    const download = { ...readListing, fileDownload: 'stable-path', transports: { download: 'sftp-download-v1' } }
    expect(remoteFilesBindingAccepts(download, 'download')).toBe(true)
    expect(remoteFilesBindingAccepts({ ...readListing, fileDownload: 'stable-path' }, 'download')).toBe(false)
  })
})

describe('ACC-FILES-008 preview resource address', () => {
  it('ACC-FILES-008 creates an opaque random UUID resource address carrying no session, environment, root, authorization or path', () => {
    const uuid = '0fe429f0-dc60-4e4c-b8a8-1f57b6282dd4'
    const address = createPreviewResourceId(() => uuid)
    expect(address).toBe(`${FILE_PREVIEW_RESOURCE_PREFIX}${uuid}`)
    expect(address).toBe('dsh-resource://mrfw-remote/0fe429f0-dc60-4e4c-b8a8-1f57b6282dd4')
    const suffix = address.slice(FILE_PREVIEW_RESOURCE_PREFIX.length)
    expect(suffix).toBe(uuid)
    expect(suffix).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
    expect(address).not.toContain('session')
    expect(address).not.toContain('env')
    expect(address).not.toContain('root')
    expect(address).not.toContain(hash)
    expect(address).not.toContain('src')
    expect(isPreviewResourceAddress(address)).toBe(true)
    expect(isPreviewResourceAddress('dsh-resource://file/session/s//a')).toBe(false)
  })

  it('ACC-FILES-008 refuses malformed generated ids instead of embedding them', () => {
    expect(() => createPreviewResourceId(() => 'not-a-uuid')).toThrow()
    expect(() => createPreviewResourceId(() => '0FE429F0-DC60-4E4C-B8A8-1F57B6282DD4')).toThrow()
    expect(() => createPreviewResourceId(() => '0fe429f0-dc60-3e4c-b8a8-1f57b6282dd4')).toThrow()
  })
})

describe('ACC-FILES-002 local open address', () => {
  it('ACC-FILES-002 uses fileAddressFor(sessionId, undefined, absolutePath) with the cwd deliberately omitted', () => {
    expect(localOpenAddress({ sessionId: 'session-feature', path: '/root/active/a b.ts' }))
      .toBe('dsh-resource://file/session/session-feature//root/active/a%20b.ts')
    expect(localOpenAddress('session-feature', '/root/active/a b.ts'))
      .toBe('dsh-resource://file/session/session-feature//root/active/a%20b.ts')
    expect(localOpenAddress('session-feature', undefined, '/root/active/a b.ts'))
      .toBe('dsh-resource://file/session/session-feature//root/active/a%20b.ts')
    expect(localOpenAddress('session:one', undefined, 'C:\\Users\\a\\b.ts'))
      .toBe('dsh-resource://file/session/session:one/C:/Users/a/b.ts')
  })

  it('ACC-FILES-002 refuses relative and non-absolute paths', () => {
    expect(() => localOpenAddress({ sessionId: 's', path: 'relative/path.ts' })).toThrow()
    expect(() => localOpenAddress({ sessionId: '', path: '/abs.ts' })).toThrow()
  })
})

describe('ACC-FILES-010 strict wire protocol', () => {
  it('ACC-FILES-010 accepts exact panel requests for every frozen endpoint', () => {
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.list, listRequest()).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.read, listRequest()).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.downloadStart, listRequest()).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.downloadNext, {
      ...listRequest(),
      transferId: '11111111-1111-4111-8111-111111111111',
      offset: 0,
    }).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.downloadCancel, {
      ...listRequest(),
      transferId: '11111111-1111-4111-8111-111111111111',
    }).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.search, {
      sessionId: 'session-feature',
      environmentId: 'env-one',
      rootId: 'work',
      authorization: hash,
      query: 'app',
      excludedPaths: ['node_modules'],
      includeHidden: false,
      respectGitignore: true,
    }).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.waitForAuthorizationChange, {
      sessionId: 'session-feature',
      environmentId: 'env-one',
      rootId: 'work',
      authorization: hash,
    }).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.remotesList, { sessionId: 'session-feature' }).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.list, { ...listRequest(), relativePath: '' }).ok).toBe(true)
    expect(parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.read, { ...listRequest(), relativePath: 'dir/空 格\\name.ts' }).ok).toBe(true)
  })

  it('ACC-FILES-010 rejects unknown fields, raw remote paths, forged authorization fields and fixed error vocabulary leaks', () => {
    const rejected: Array<[string, Record<string, unknown>]> = [
      ['unknown field', { ...listRequest(), extra: 1 }],
      ['primaryRoot', { ...listRequest(), primaryRoot: '/tmp/primary' }],
      ['hostKey', { ...listRequest(), hostKey: 'ssh-ed25519 AAAA' }],
      ['pin', { ...listRequest(), pin: 'abc' }],
      ['raw absolute path', { ...listRequest(), relativePath: '/srv/root/secret' }],
      ['raw path field', { ...listRequest(), absolutePath: '/srv/root/secret' }],
      ['path traversal', { ...listRequest(), relativePath: '../secret' }],
      ['double slash', { ...listRequest(), relativePath: 'dir//file' }],
      ['NUL byte', { ...listRequest(), relativePath: 'dir/\0file' }],
      ['short forged token', { ...listRequest(), authorization: 'forged' }],
      ['environment local', { ...listRequest(), environmentId: 'local' }],
      ['session missing', { ...listRequest(), sessionId: '' }],
      ['search blank query', {
        sessionId: 'session-feature', environmentId: 'env-one', rootId: 'work', authorization: hash,
        query: ' ', excludedPaths: [], includeHidden: false, respectGitignore: true,
      }],
      ['search extra field', {
        sessionId: 'session-feature', environmentId: 'env-one', rootId: 'work', authorization: hash,
        query: 'x', excludedPaths: [], includeHidden: false, respectGitignore: true, raw: true,
      }],
    ]
    for (const [label, raw] of rejected) {
      const result = parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.list, raw)
      expect(result.ok, label).toBe(false)
      if (!result.ok) {
        expect(result.error.code).toBe('invalid-request')
        expect(result.error.message).not.toContain('secret')
        expect(result.error.message).not.toContain('AAAA')
        expect(result.error.message).not.toContain('/tmp/primary')
      }
    }
    const readEmpty = parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.read, { ...listRequest(), relativePath: '' })
    expect(readEmpty.ok).toBe(false)
    if (!readEmpty.ok) expect(readEmpty.error.code).toBe('invalid-request')
    for (const endpoint of ['remoteFiles.unknown', 'remoteFiles.preview.open.extra', '']) {
      const result = parseRemoteFilesRequest(endpoint, listRequest())
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('invalid-request')
    }
  })

  it('ACC-FILES-010 strictly validates listing responses with entry and serialized byte limits', () => {
    const valid = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.list, {
      entries: [{ name: 'a.ts', type: 'file' }, { name: 'dir', type: 'directory' }],
      truncated: false,
    })
    expect(valid.ok).toBe(true)
    const badShapes: unknown[] = [
      null,
      [],
      { entries: [], truncated: 'no', extra: true },
      { entries: [{ name: '../x', type: 'file' }], truncated: false },
      { entries: [{ name: 'a/b', type: 'file' }], truncated: false },
      { entries: [{ name: 'a', type: 'file' }, { name: 'a', type: 'file' }], truncated: false },
      { entries: [{ name: 'a', type: 'unknown' }], truncated: false },
      { entries: Array.from({ length: REMOTE_FILES_LIMITS.entries + 1 }, (_, index) => ({ name: `f${index}`, type: 'file' })), truncated: true },
      { entries: Array.from({ length: 600 }, (_, index) => ({ name: `${'x'.repeat(200)}${index}`, type: 'file' })), truncated: false },
    ]
    for (const raw of badShapes) {
      const parsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.list, raw)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) {
        expect(parsed.error.code).toBe('invalid-listing')
        expect(parsed.error.message).toBe('the remote returned a directory listing the host cannot trust')
      }
    }
  })

  it('ACC-FILES-010 strictly validates read, search and download responses with fixed codes and no raw error text', () => {
    const bytes = new Uint8Array([1, 2, 3])
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.read, {
      kind: 'file', size: 3, complete: true, bytes,
    }).ok).toBe(true)
    const badReads: unknown[] = [
      { kind: 'file', size: 4, complete: true, bytes },
      { kind: 'file', size: 3, complete: true, bytes: 'AQID' },
      { kind: 'file', size: 3, complete: false, bytes },
      { kind: 'file', size: 3, complete: true, bytes, ssh: 'Permission denied (publickey)' },
      { kind: 'file', size: REMOTE_FILES_LIMITS.previewBytes + 1, complete: true, bytes: new Uint8Array(REMOTE_FILES_LIMITS.previewBytes + 1) },
    ]
    for (const raw of badReads) {
      const parsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.read, raw)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) {
        expect(['invalid-content', 'file-too-large']).toContain(parsed.error.code)
        expect(parsed.error.message).not.toContain('publickey')
      }
    }
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.search, {
      matches: [{ path: 'src/app.ts', type: 'file' }], incomplete: true, truncated: false,
    }).ok).toBe(true)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.search, {
      matches: [{ path: '/abs', type: 'file' }], incomplete: false, truncated: false,
    }).ok).toBe(false)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.search, {
      matches: [], incomplete: false, truncated: false, raw: 'ssh error',
    }).ok).toBe(false)
    const uuid = '11111111-1111-4111-8111-111111111111'
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadStart, { transferId: uuid, size: 3 }).ok).toBe(true)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadStart, { transferId: uuid, size: REMOTE_FILES_LIMITS.downloadBytes + 1 }).ok).toBe(false)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadNext, { offset: 0, done: false, bytes: new Uint8Array([1]) }).ok).toBe(true)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadNext, { offset: 0, done: false, bytes: new Uint8Array() }).ok).toBe(false)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadNext, {
      offset: 3, done: true, bytes: new Uint8Array(), sha256: hash,
    }).ok).toBe(true)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadNext, {
      offset: 3, done: true, bytes: new Uint8Array([1]), sha256: hash,
    }).ok).toBe(false)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadCancel, { cancelled: true }).ok).toBe(true)
    expect(parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.waitForAuthorizationChange, { unchanged: true }).ok).toBe(true)
  })
})

describe('ACC-FILES-009 remotes.list response validation', () => {
  it('ACC-FILES-009 validates the fresh endpoint view and rejects unknown or forged fields', () => {
    const view = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.remotesList, {
      primaryRoot: '/srv/primary',
      mode: 'workspace-write',
      status: { state: 'ready' },
      endpoints: [{
        environmentId: 'env-one',
        rootId: 'work',
        path: '/srv/root',
        state: 'registered',
        actions: ['read'],
        browseAuthorization: hash,
      }],
    })
    expect(view.ok).toBe(true)
    const bad = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.remotesList, {
      endpoints: [{
        environmentId: 'env-one',
        rootId: 'work',
        path: '/srv/root',
        state: 'registered',
        actions: ['read'],
        hostKey: 'forged',
      }],
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error.code).toBe('invalid-listing')
  })
})


describe('remote private admission callback', () => {
  const ENV = 'env-one'
  const ROOT = 'work'
  const TRANSFER_ID = '11111111-1111-4111-8111-111111111111'

  function remoteBinding(overrides: Partial<RemoteFilesBinding> = {}): RemoteFilesBinding {
    return {
      actions: ['read'],
      directoryListing: 'stable-path',
      filePreview: 'stable-path',
      fileSearch: 'stable-path',
      fileDownload: 'stable-path',
      previewTransport: 'sftp-binary-v1',
      searchTransport: 'sftp-search-v1',
      downloadTransport: 'sftp-download-v1',
      ...overrides,
    }
  }

  function fakeAuthorization() {
    const state = {
      inputs: [] as RemoteFilesAuthorizationInput[],
      binding: remoteBinding(),
      token: hash,
      incarnation: 'remote-inc-1',
      bindingDigest: 'b'.repeat(64),
      environmentDigest: 'c'.repeat(64),
      path: '/srv/root',
      revoked: false,
      listeners: new Set<() => void>(),
      grant(): RemoteFilesAuthorizationGrant {
        return {
          environmentId: ENV,
          rootId: ROOT,
          path: state.path,
          binding: state.binding,
          authorization: state.token,
          incarnation: state.incarnation,
          bindingDigest: state.bindingDigest,
          environmentDigest: state.environmentDigest,
        }
      },
      async authorize(input: RemoteFilesAuthorizationInput): Promise<Result<RemoteFilesAuthorizationGrant>> {
        state.inputs.push(input)
        if (state.revoked) return fail('root-unregistered', 'the remote root is no longer registered')
        // Echo the presented token so normalizeGrant accepts the grant; the
        // recorded input still shows which authorization actually executed.
        return ok({ ...state.grant(), authorization: input.authorization ?? state.token })
      },
      watch(_input: RemoteFilesAuthorizationInput, listener: () => void) {
        state.listeners.add(listener)
        return { dispose: () => { state.listeners.delete(listener) } }
      },
      notify() {
        for (const listener of [...state.listeners]) listener()
      },
    }
    return state
  }

  function fakeIo(log: string[] = [], chunkBytes = 4) {
    const state = {
      calls: [] as string[],
      listImpl: undefined as undefined | ((input: RemoteIoListRequest) => unknown | Promise<unknown>),
      nextImpl: undefined as undefined | ((input: RemoteIoDownloadNextRequest) => unknown | Promise<unknown>),
      nextCalls: [] as RemoteIoDownloadNextRequest[],
      cancelCalls: [] as RemoteIoDownloadCancelRequest[],
      data: new Uint8Array(0),
      async list(input: RemoteIoListRequest): Promise<unknown> {
        state.calls.push(`list:${input.relativePath}`)
        log.push('io:list')
        if (state.listImpl !== undefined) return await state.listImpl(input)
        return { entries: [{ name: 'a.ts', type: 'file' }], truncated: false }
      },
      async read(input: RemoteIoReadRequest): Promise<unknown> {
        state.calls.push(`read:${input.relativePath}`)
        log.push('io:read')
        return { kind: 'file', size: 0, complete: true, bytes: new Uint8Array(0) }
      },
      async downloadStart(): Promise<unknown> {
        state.calls.push('downloadStart')
        log.push('io:downloadStart')
        return { transferId: TRANSFER_ID, size: state.data.byteLength }
      },
      async downloadNext(input: RemoteIoDownloadNextRequest): Promise<unknown> {
        state.calls.push(`downloadNext:${input.offset}`)
        state.nextCalls.push(input)
        log.push(`io:downloadNext:${input.offset}`)
        if (state.nextImpl !== undefined) return await state.nextImpl(input)
        if (input.offset === state.data.byteLength) {
          return {
            offset: input.offset,
            done: true,
            bytes: new Uint8Array(),
            sha256: createHash('sha256').update(state.data).digest('hex'),
          }
        }
        const chunk = state.data.subarray(input.offset, Math.min(state.data.byteLength, input.offset + chunkBytes))
        return { offset: input.offset, done: false, bytes: new Uint8Array(chunk) }
      },
      async downloadCancel(input: RemoteIoDownloadCancelRequest): Promise<unknown> {
        state.calls.push(`downloadCancel:${input.transferId}`)
        state.cancelCalls.push(input)
        log.push('io:downloadCancel')
        return { cancelled: true }
      },
    }
    return state
  }

  function remoteFeature(
    gate: TestFeatureGate,
    ports: { remote?: ReturnType<typeof fakeIo>; authorization?: ReturnType<typeof fakeAuthorization> },
    limits?: FilesFeatureLimitsInput,
  ) {
    return createFilesFeature({
      gate,
      ...(ports.remote === undefined ? {} : { remote: ports.remote }),
      ...(ports.authorization === undefined ? {} : { authorization: ports.authorization }),
      ...(limits === undefined ? {} : { limits }),
    })
  }

  it('re-runs the real authorizer at actual I/O and again at delivery with only the original OriginRef', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const result = await feature.remoteList({ environmentId: ENV, rootId: ROOT, relativePath: 'src', authorization: hash, origin })
      expect(result.ok).toBe(true)
      expect(log).toEqual(['io:list'])
      expect(auth.inputs.length).toBe(2)
      const allowed = new Set(['sessionId', 'environmentId', 'rootId', 'authorization', 'purpose', 'origin'])
      for (const input of auth.inputs) {
        for (const key of Object.keys(input)) expect(allowed.has(key)).toBe(true)
        expect(input.sessionId).toBe(origin.session)
        expect(input.purpose).toBe('list')
        // The gate-verified original reference, never a scope or parsed copy.
        expect(input.origin).toBe(origin)
      }
      // One trusted admission request carries the complete-request digest to
      // both the I/O frame and the delivery frame.
      expect(gate.state.admissions.length).toBe(2)
      const ioAdmission = gate.state.admissions[0]!
      const deliverAdmission = gate.state.admissions[1]!
      expect(deliverAdmission).toBe(ioAdmission)
      expect(ioAdmission.argsHash).toMatch(/^[0-9a-f]{64}$/u)
      expect(ioAdmission.limitsHash).toMatch(/^[0-9a-f]{64}$/u)
      const other = await feature.remoteList({ environmentId: ENV, rootId: ROOT, relativePath: 'lib', authorization: hash, origin })
      expect(other.ok).toBe(true)
      expect(gate.state.admissions.length).toBe(4)
      expect(gate.state.admissions[2]!.argsHash).not.toBe(ioAdmission.argsHash)
    } finally {
      await feature.dispose()
    }
  })

  it('keeps remote operations denied while the managed ports are not installed', async () => {
    const gate = createTestFeatureGate(featureScope())
    const io = fakeIo()
    const noAuth = remoteFeature(gate, { remote: io })
    try {
      expect(denialCode(await noAuth.remoteList({ environmentId: ENV, rootId: ROOT, relativePath: 'src' }))).toBe('provider-unavailable')
      expect(io.calls).toEqual([])
    } finally {
      await noAuth.dispose()
    }
    const auth = fakeAuthorization()
    const noIo = remoteFeature(gate, { authorization: auth })
    try {
      expect(denialCode(await noIo.remoteList({ environmentId: ENV, rootId: ROOT, relativePath: 'src' }))).toBe('provider-unavailable')
      expect(auth.inputs.length).toBe(1)
    } finally {
      await noIo.dispose()
    }
  })

  it('refuses delivery when the original session is replaced between I/O and delivery', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    let admissions = 0
    gate.state.scopeFor = () => {
      admissions += 1
      if (admissions === 1) return ok(gate.state.scope)
      return ok(featureScope({ session: 'session-replaced' }))
    }
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const result = await feature.remoteList({ environmentId: ENV, rootId: ROOT, relativePath: 'src', authorization: hash, origin })
      expect(denialCode(result)).toBe('session-unavailable')
      expect(io.calls).toEqual(['list:src'])
      // The replacement was caught before a second authorization call.
      expect(auth.inputs.length).toBe(1)
    } finally {
      await feature.dispose()
    }
  })

  it('refuses to deliver bytes when the binding re-incarnated during actual I/O', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    io.listImpl = async () => {
      auth.incarnation = 'remote-inc-2'
      return { entries: [{ name: 'a.ts', type: 'file' }], truncated: false }
    }
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const result = await feature.remoteList({ environmentId: ENV, rootId: ROOT, relativePath: 'src', authorization: hash, origin })
      expect(denialCode(result)).toBe('binding-changed')
      expect(io.calls).toEqual(['list:src'])
      // The delivery frame did re-run the real authorizer before discarding.
      expect(auth.inputs.length).toBe(2)
    } finally {
      await feature.dispose()
    }
  })

  it('discards the fetched bytes when the caller is cancelled between I/O and delivery', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    const controller = new AbortController()
    io.listImpl = async () => {
      controller.abort()
      return { entries: [{ name: 'a.ts', type: 'file' }], truncated: false }
    }
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const result = await feature.remoteList({
        environmentId: ENV,
        rootId: ROOT,
        relativePath: 'src',
        authorization: hash,
        origin,
        signal: controller.signal,
      })
      expect(denialCode(result)).toBe('cancelled')
      expect(io.calls).toEqual(['list:src'])
    } finally {
      await feature.dispose()
    }
  })

  it('re-verifies the bound grant on every download frame and at commit', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log, 4)
    io.data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const result = await feature.remoteDownload({ environmentId: ENV, rootId: ROOT, relativePath: 'a.bin', authorization: hash, origin })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.size).toBe(10)
        expect(result.value.sha256).toBe(createHash('sha256').update(io.data).digest('hex'))
      }
      // Framing regression: one pull per frame plus the commit frame.
      expect(io.nextCalls.map(call => call.offset)).toEqual([0, 4, 8, 10])
      // Pre-I/O admit + three frame rechecks + one commit recheck + delivery.
      expect(auth.inputs.length).toBe(6)
      for (const input of auth.inputs) {
        expect(input.purpose).toBe('download')
        expect(input.origin).toBe(origin)
      }
      expect(gate.state.admissions.length).toBe(2)
    } finally {
      await feature.dispose()
    }
  })

  it('cancels the transfer instead of committing when authorization is revoked mid-download', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    io.data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    io.nextImpl = async input => {
      if (input.offset === 0) {
        auth.revoked = true
        return { offset: 0, done: false, bytes: new Uint8Array([1, 2, 3, 4]) }
      }
      return { offset: input.offset, done: true, bytes: new Uint8Array(), sha256: '0'.repeat(64) }
    }
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const result = await feature.remoteDownload({ environmentId: ENV, rootId: ROOT, relativePath: 'a.bin', authorization: hash, origin })
      expect(denialCode(result)).toBe('root-unregistered')
      expect(io.nextCalls.map(call => call.offset)).toEqual([0])
      expect(io.cancelCalls.length).toBe(1)
      expect(io.cancelCalls[0]!.transferId).toBe(TRANSFER_ID)
    } finally {
      await feature.dispose()
    }
  })

  it('runs the authorization lease as metadata-only and still re-checks the real authorizer', async () => {
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo()
    const feature = remoteFeature(gate, { remote: io, authorization: auth }, { waitLeaseMs: 30 })
    try {
      const waiting = feature.waitForAuthorizationChange({
        environmentId: ENV, rootId: ROOT, authorization: hash, origin, timeoutMs: 2_000,
      })
      for (let i = 0; i < 50 && auth.listeners.size === 0; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      expect(auth.listeners.size).toBe(1)
      auth.incarnation = 'remote-inc-2'
      auth.notify()
      const changed = await waiting
      expect(changed.ok).toBe(true)
      if (changed.ok) {
        expect(changed.value.changed).toBe(true)
        expect(changed.value.unchanged).toBe(false)
      }
      // The lease never performs actual I/O, yet every check ran the real authorizer.
      expect(io.calls).toEqual([])
      expect(auth.inputs.length).toBeGreaterThanOrEqual(2)
      for (const input of auth.inputs) expect(input.origin).toBe(origin)

      const settled = await feature.waitForAuthorizationChange({
        environmentId: ENV, rootId: ROOT, authorization: hash, origin, timeoutMs: 2_000,
      })
      expect(settled.ok).toBe(true)
      if (settled.ok) expect(settled.value.unchanged).toBe(true)
    } finally {
      await feature.dispose()
    }
  })

  it('settles cancelled when the caller aborts the authorization lease', async () => {
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo()
    const feature = remoteFeature(gate, { remote: io, authorization: auth }, { waitLeaseMs: 5_000 })
    try {
      const controller = new AbortController()
      const waiting = feature.waitForAuthorizationChange({
        environmentId: ENV,
        rootId: ROOT,
        authorization: hash,
        origin,
        signal: controller.signal,
      })
      controller.abort()
      expect(denialCode(await waiting)).toBe('cancelled')
      expect(io.calls).toEqual([])
    } finally {
      await feature.dispose()
    }
  })

  it('forwards exactly the origin reference the caller presented, never a cloned scope value', async () => {
    const origin = featureOrigin()
    const clone: OriginRef = { ...origin }
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo()
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const result = await feature.remoteList({ environmentId: ENV, rootId: ROOT, relativePath: 'src', authorization: hash, origin: clone })
      expect(result.ok).toBe(true)
      expect(auth.inputs.length).toBe(2)
      for (const input of auth.inputs) expect(input.origin).toBe(clone)
    } finally {
      await feature.dispose()
    }
  })

  it('does not fabricate an origin the caller never proved at the substantive check', async () => {
    const scope = featureScope()
    const gate = createTestFeatureGate(scope)
    const auth = fakeAuthorization()
    const io = fakeIo()
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const result = await feature.remoteList({ environmentId: ENV, rootId: ROOT, relativePath: 'src', authorization: hash })
      expect(result.ok).toBe(true)
      expect(auth.inputs.length).toBe(2)
      expect('origin' in auth.inputs[0]!).toBe(false)
      // The delivery recheck still re-runs the authorizer with the gate-verified origin.
      expect(auth.inputs[1]!.origin).toBe(scope.origin)
    } finally {
      await feature.dispose()
    }
  })

  it('executes exactly the parameters collected at entry when input is rewritten during admission', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    let executed: RemoteIoListRequest | undefined
    io.listImpl = async request => {
      executed = request
      return { entries: [{ name: 'a.ts', type: 'file' }], truncated: false }
    }
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const input = { environmentId: ENV, rootId: ROOT, relativePath: 'src', authorization: hash, origin }
      const realAuthorize = auth.authorize.bind(auth)
      auth.authorize = async given => {
        // A rewrite inside the substantive check must not move the executed
        // request away from the admitted digest.
        input.environmentId = 'env-rewritten'
        input.rootId = 'root-rewritten'
        input.relativePath = 'lib'
        return await realAuthorize(given)
      }
      const result = await feature.remoteList(input)
      expect(result.ok).toBe(true)
      expect(io.calls).toEqual(['list:src'])
      expect(executed?.sessionId).toBe(origin.session)
      expect(executed?.environmentId).toBe(ENV)
      expect(executed?.rootId).toBe(ROOT)
      expect(executed?.relativePath).toBe('src')
      expect(executed?.authorization).toBe(hash)
      // The authorizer only ever saw the entry-collected identifiers.
      expect(auth.inputs.every(given => given.environmentId === ENV && given.rootId === ROOT)).toBe(true)
      // The admitted digest covers exactly the executed request minus the token.
      const { source: _source, rootPath: _rootPath, authorization: _token, ...executedRequest } = executed!
      expect(gate.state.admissions[0]!.argsHash).toBe(
        digestValue({ operation: 'files.remote.list', kind: 'list', request: executedRequest }),
      )
      expect(gate.state.admissions[1]!.argsHash).toBe(gate.state.admissions[0]!.argsHash)
    } finally {
      await feature.dispose()
    }
  })

  it('collects session, roots, path and token once before the first suspension', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    let executed: RemoteIoListRequest | undefined
    io.listImpl = async request => {
      executed = request
      return { entries: [{ name: 'a.ts', type: 'file' }], truncated: false }
    }
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const input = {
        environmentId: ENV,
        rootId: ROOT,
        relativePath: 'src',
        authorization: hash,
        origin,
      } as { environmentId: string; rootId: string; relativePath: string; authorization: string; origin: OriginRef; sessionId?: string }
      // Lands inside the first suspension; the entry collection still wins.
      void Promise.resolve().then(() => {
        input.sessionId = 'session-rewritten'
        input.environmentId = 'env-rewritten'
        input.rootId = 'root-rewritten'
        input.relativePath = 'lib'
        input.authorization = 'f'.repeat(64)
      })
      const result = await feature.remoteList(input)
      expect(result.ok).toBe(true)
      expect(io.calls).toEqual(['list:src'])
      expect(executed?.sessionId).toBe(origin.session)
      expect(executed?.environmentId).toBe(ENV)
      expect(executed?.rootId).toBe(ROOT)
      expect(executed?.relativePath).toBe('src')
      expect(executed?.authorization).toBe(hash)
      expect(auth.inputs.every(given => given.sessionId === origin.session && given.environmentId === ENV)).toBe(true)
    } finally {
      await feature.dispose()
    }
  })

  it('freezes the search exclusions collected at entry during admission', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    io.listImpl = async () => ({ entries: [{ name: 'hit.ts', type: 'file' }], truncated: false })
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const excludedPaths: string[] = []
      const input = { environmentId: ENV, rootId: ROOT, query: 'hit', authorization: hash, origin, excludedPaths }
      const realAuthorize = auth.authorize.bind(auth)
      auth.authorize = async given => {
        // The exclusions that were admitted are the ones that execute.
        excludedPaths.push('hit.ts')
        return await realAuthorize(given)
      }
      const result = await feature.remoteSearch(input)
      if (!result.ok) throw new Error(`unexpected denial: ${result.error.code}`)
      if (result.ok) expect(result.value.matches).toEqual([{ path: 'hit.ts', type: 'file' }])
    } finally {
      await feature.dispose()
    }
  })

  it('cancels with the transfer identity collected at entry when input is rewritten during admission', async () => {
    const log: string[] = []
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo(log)
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const input = { transferId: TRANSFER_ID, environmentId: ENV, rootId: ROOT, relativePath: 'a.bin', authorization: hash, origin }
      const realAuthorize = auth.authorize.bind(auth)
      auth.authorize = async given => {
        input.transferId = '22222222-2222-4222-8222-222222222222'
        input.environmentId = 'env-rewritten'
        input.rootId = 'root-rewritten'
        return await realAuthorize(given)
      }
      const result = await feature.remoteDownloadCancel(input)
      expect(result.ok).toBe(true)
      expect(io.cancelCalls.length).toBe(1)
      expect(io.cancelCalls[0]!.transferId).toBe(TRANSFER_ID)
      expect(io.cancelCalls[0]!.environmentId).toBe(ENV)
      expect(io.cancelCalls[0]!.rootId).toBe(ROOT)
    } finally {
      await feature.dispose()
    }
  })

  it('copies with the row reference collected at entry when the ref is rewritten during admission', async () => {
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const port = auth as RemoteFilesAuthorizationPort
    port.listRemotes = async () => ({
      endpoints: [{
        environmentId: ENV,
        rootId: ROOT,
        path: '/srv/root',
        state: 'registered',
        actions: ['read'],
        browseAuthorization: hash,
      }],
    })
    const feature = remoteFeature(gate, { authorization: auth })
    try {
      const ref = { sessionId: origin.session, environmentId: ENV, rootId: ROOT, authorization: hash, relativePath: 'src/a.ts' }
      const realAuthorize = auth.authorize.bind(auth)
      auth.authorize = async given => {
        ref.environmentId = 'env-rewritten'
        ref.rootId = 'root-rewritten'
        ref.authorization = 'f'.repeat(64)
        return await realAuthorize(given)
      }
      const result = await feature.copyRemotePath(ref)
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.value).toBe('/srv/root/src/a.ts')
    } finally {
      await feature.dispose()
    }
  })

  it('keeps the lease parameters fixed between the initial admit and the notification recheck', async () => {
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo()
    let watchInput: RemoteFilesAuthorizationInput | undefined
    const realWatch = auth.watch
    auth.watch = (given, listener) => {
      watchInput = given
      return realWatch(given, listener)
    }
    const feature = remoteFeature(gate, { remote: io, authorization: auth }, { waitLeaseMs: 30 })
    try {
      const input = { environmentId: ENV, rootId: ROOT, authorization: hash, origin, timeoutMs: 2_000 }
      let calls = 0
      const realAuthorize = auth.authorize.bind(auth)
      auth.authorize = async given => {
        calls += 1
        if (calls === 1) {
          input.environmentId = 'env-rewritten'
          input.rootId = 'root-rewritten'
          input.authorization = 'f'.repeat(64)
        }
        return await realAuthorize(given)
      }
      const waiting = feature.waitForAuthorizationChange(input)
      for (let i = 0; i < 50 && auth.listeners.size === 0; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      expect(auth.listeners.size).toBe(1)
      auth.incarnation = 'remote-inc-2'
      auth.notify()
      const changed = await waiting
      expect(changed.ok).toBe(true)
      if (changed.ok) expect(changed.value.changed).toBe(true)
      // Initial admit, watch registration and notification recheck all used
      // the entry-collected lease parameters.
      expect(watchInput?.environmentId).toBe(ENV)
      expect(watchInput?.rootId).toBe(ROOT)
      expect(watchInput?.authorization).toBe(hash)
      expect(auth.inputs.every(given => given.environmentId === ENV && given.rootId === ROOT && given.authorization === hash)).toBe(true)
      expect(io.calls).toEqual([])
    } finally {
      await feature.dispose()
    }
  })

  it('collects the preview-open parameters once before the first suspension', async () => {
    const origin = featureOrigin()
    const gate = createTestFeatureGate(featureScope({ origin }))
    const auth = fakeAuthorization()
    const io = fakeIo()
    const feature = remoteFeature(gate, { remote: io, authorization: auth })
    try {
      const input = { environmentId: ENV, rootId: ROOT, relativePath: 'a.ts', authorization: hash, origin }
      // Lands inside the first suspension; the entry collection still wins.
      void Promise.resolve().then(() => {
        input.environmentId = 'env-rewritten'
        input.rootId = 'root-rewritten'
        input.relativePath = 'b.ts'
        input.authorization = 'f'.repeat(64)
      })
      const result = await feature.openPreview(input)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.environmentId).toBe(ENV)
        expect(result.value.rootId).toBe(ROOT)
        expect(result.value.relativePath).toBe('a.ts')
      }
      expect(auth.inputs[0]?.environmentId).toBe(ENV)
      expect(auth.inputs[0]?.rootId).toBe(ROOT)
      expect(io.calls).toEqual([])
    } finally {
      await feature.dispose()
    }
  })

  describe('entry parameter collection', () => {
    /**
     * Wraps every own enumerable field in a counting getter that still yields
     * the original value: `reads` records exactly how many times each legal
     * parameter was sampled during the operation.
     */
    function countedInput<T extends Record<string, unknown>>(input: T): { input: T; reads: ReadonlyMap<string, number> } {
      const reads = new Map<string, number>()
      const probe: Record<string, unknown> = {}
      for (const key of Object.keys(input)) {
        const value = input[key]
        Object.defineProperty(probe, key, {
          enumerable: true,
          configurable: true,
          get: () => {
            reads.set(key, (reads.get(key) ?? 0) + 1)
            return value
          },
        })
      }
      return { input: probe as T, reads }
    }

    /**
     * A getter yielding values[0], values[1], … then repeating the last one.
     * `calls` is the deterministic sample count; a sequence whose tail differs
     * from its head shows which sample was validated and which one executed.
     */
    function sequenced<T>(values: readonly T[]): { get: () => T; calls: () => number } {
      let calls = 0
      return {
        get: () => {
          const value = values[Math.min(calls, values.length - 1)]!
          calls += 1
          return value
        },
        calls: () => calls,
      }
    }

    it('samples every legal list parameter exactly once at entry', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: auth })
      try {
        const { input, reads } = countedInput({
          sessionId: origin.session,
          session: origin.session,
          origin,
          budget: featureBudget(),
          signal: new AbortController().signal,
          timeoutMs: 5_000,
          environmentId: ENV,
          rootId: ROOT,
          relativePath: 'src',
          authorization: hash,
        })
        const result = await feature.remoteList(input)
        expect(result.ok).toBe(true)
        for (const key of ['sessionId', 'session', 'origin', 'budget', 'signal', 'timeoutMs', 'environmentId', 'rootId', 'relativePath', 'authorization']) {
          expect(reads.get(key), key).toBe(1)
        }
      } finally {
        await feature.dispose()
      }
    })

    it('executes the session identity sampled once when a getter shifts between the check and the capture', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: auth })
      try {
        const sessionId = sequenced([origin.session, 'session-rewritten'])
        const input = { environmentId: ENV, rootId: ROOT, relativePath: 'src', authorization: hash, origin, sessionId: '' }
        Object.defineProperty(input, 'sessionId', { enumerable: true, configurable: true, get: sessionId.get })
        const result = await feature.remoteList(input)
        expect(result.ok).toBe(true)
        expect(sessionId.calls()).toBe(1)
        expect(io.calls).toEqual(['list:src'])
      } finally {
        await feature.dispose()
      }
    })

    it('executes the cancel transfer identity collected at entry, not a later sample', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: auth })
      try {
        const transferId = sequenced([TRANSFER_ID, TRANSFER_ID, 'not-a-uuid'])
        const input = { transferId: TRANSFER_ID, environmentId: ENV, rootId: ROOT, relativePath: 'a.bin', authorization: hash, origin }
        Object.defineProperty(input, 'transferId', { enumerable: true, configurable: true, get: transferId.get })
        const result = await feature.remoteDownloadCancel(input)
        expect(result.ok).toBe(true)
        expect(transferId.calls()).toBe(1)
        expect(io.cancelCalls.length).toBe(1)
        expect(io.cancelCalls[0]!.transferId).toBe(TRANSFER_ID)
      } finally {
        await feature.dispose()
      }
    })

    it.each(['components', 'relativePath'] as const)('uses the validated %s elements when building a list path', async key => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const io = fakeIo()
      const paths: string[] = []
      io.listImpl = async request => {
        paths.push(request.relativePath)
        return { entries: [], truncated: false }
      }
      const feature = remoteFeature(gate, { remote: io, authorization: fakeAuthorization() })
      try {
        const part = sequenced(['src', 'other'])
        const segments = ['src']
        Object.defineProperty(segments, '0', { get: part.get })
        const result = await feature.remoteList({ origin, environmentId: ENV, rootId: ROOT, authorization: hash, [key]: segments })
        expect(result.ok).toBe(true)
        expect(paths).toEqual(['src'])
        expect(part.calls()).toBe(1)
      } finally {
        await feature.dispose()
      }
    })

    it.each(['sessionId', 'signal', 'explicit', 'unknown'] as const)(
      'preserves remote admission checks with a second budget (%s)',
      async key => {
        const origin = featureOrigin()
        const auth = fakeAuthorization()
        const io = fakeIo()
        const feature = remoteFeature(createTestFeatureGate(featureScope({ origin })), { remote: io, authorization: auth })
        try {
          const root = { origin, environmentId: ENV, rootId: ROOT, authorization: hash }
          const file = { ...root, relativePath: 'a.bin' }
          const budget = key === 'explicit' ? { ...featureBudget(), signal: AbortSignal.abort() } : featureBudget()
          function request<T extends object>(input: T): T {
            for (const field of Object.keys(input)) Object.defineProperty(input, field, { enumerable: false })
            Object.defineProperty(input, 'budget', { enumerable: true, get() { throw new Error('overridden budget') } })
            if (key === 'unknown') {
              Object.defineProperty(input, key, { enumerable: true, get() { throw new Error('unknown field') } })
            } else if (key !== 'explicit') {
              Object.defineProperty(input, key, { value: key === 'signal' ? AbortSignal.abort() : 'other' })
            }
            return Object.freeze(input)
          }
          const results = await Promise.all([
            feature.remoteList(request({ ...root }), budget),
            feature.remoteSearch(request({ ...root, query: 'hit' }), budget),
            feature.remoteDownload(request({ ...file }), budget),
            feature.remoteDownloadCancel(request({ ...file, transferId: TRANSFER_ID }), budget),
            feature.openPreview(request({ ...file, rowKind: 'file' as const }), budget),
            feature.waitForAuthorizationChange(request({ ...root }), budget),
          ])
          const expected = key === 'unknown' ? 'invalid-request' : key === 'sessionId' ? 'session-unavailable' : 'cancelled'
          for (const result of results) expect(denialCode(result)).toBe(expected)
          expect(auth.inputs).toEqual([])
          expect(auth.listeners.size).toBe(0)
          expect(io.calls).toEqual([])
          expect(io.cancelCalls).toEqual([])
        } finally {
          await feature.dispose()
        }
      },
    )

    it('searches the root with hidden fields and the explicit deadline without reading unused values', async () => {
      const origin = featureOrigin()
      const auth = fakeAuthorization()
      const io = fakeIo()
      io.listImpl = async () => ({ entries: [{ name: 'hit.ts', type: 'file' }], truncated: false })
      const feature = remoteFeature(createTestFeatureGate(featureScope({ origin })), { remote: io, authorization: auth })
      try {
        const input = { origin, environmentId: ENV, rootId: ROOT, authorization: hash, query: 'hit', excludedPaths: ['hit.ts'] }
        for (const field of Object.keys(input)) Object.defineProperty(input, field, { enumerable: false })
        Object.defineProperty(input, 'relativePath', { enumerable: true, get() { throw new Error('unused path') } })
        Object.defineProperty(input, 'timeoutMs', { value: 0 })
        Object.defineProperty(input, 'budget', { value: featureBudget(-100) })
        const result = await feature.searchRemote(input, featureBudget())
        if (!result.ok) throw new Error(result.error.code)
        expect(result.value.matches).toEqual([])
        expect(auth.inputs[0]?.origin).toBe(origin)
        expect(auth.inputs[0]?.authorization).toBe(hash)
      } finally {
        await feature.dispose()
      }
    })

    it('preserves non-enumerable query and exclusion parameters in the search snapshot', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const io = fakeIo()
      io.listImpl = async () => ({ entries: [{ name: 'hit.ts', type: 'file' }], truncated: false })
      const feature = remoteFeature(gate, { remote: io, authorization: fakeAuthorization() })
      try {
        const input = { origin, environmentId: ENV, rootId: ROOT, authorization: hash, query: 'hit', excludedPaths: ['hit.ts'] }
        Object.defineProperty(input, 'query', { enumerable: false })
        Object.defineProperty(input, 'excludedPaths', { enumerable: false })
        const result = await feature.remoteSearch(input)
        if (!result.ok) throw new Error(result.error.code)
        expect(result.value.matches).toEqual([])
      } finally {
        await feature.dispose()
      }
    })

    it('retains the search root and origin even when they are not enumerable', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: auth })
      try {
        const input = { origin, environmentId: ENV, rootId: ROOT, authorization: hash, query: 'hit' }
        for (const field of ['origin', 'environmentId', 'rootId', 'authorization']) {
          Object.defineProperty(input, field, { enumerable: false })
        }
        const result = await feature.remoteSearch(input)
        expect(result.ok).toBe(true)
        expect(auth.inputs.length).toBeGreaterThan(0)
        expect(auth.inputs[0]?.origin).toBe(origin)
        expect(auth.inputs[0]?.authorization).toBe(hash)
      } finally {
        await feature.dispose()
      }
    })

    it.each(['signal', 'budget'] as const)('respects a non-enumerable cancelled search %s', async key => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: fakeAuthorization() })
      try {
        const signal = AbortSignal.abort()
        const input = { origin, environmentId: ENV, rootId: ROOT, authorization: hash, query: 'hit' }
        Object.defineProperty(input, key, { value: key === 'signal' ? signal : { ...featureBudget(), signal } })
        const result = await feature.remoteSearch(input)
        expect(result.ok).toBe(false)
        expect(io.calls).toEqual([])
      } finally {
        await feature.dispose()
      }
    })

    it('collects the search parameters once and validates the frozen exclusion snapshot', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      io.listImpl = async () => ({ entries: [{ name: 'hit.ts', type: 'file' }], truncated: false })
      const feature = remoteFeature(gate, { remote: io, authorization: auth })
      try {
        let exclusionReads = 0
        const excludedPaths: string[] = ['excluded-dir']
        Object.defineProperty(excludedPaths, '0', {
          enumerable: true,
          configurable: true,
          get: () => {
            exclusionReads += 1
            return 'excluded-dir'
          },
        })
        const query = sequenced(['hit', 'hit', 'other'])
        const { input, reads } = countedInput({
          environmentId: ENV,
          rootId: ROOT,
          relativePath: 'src',
          authorization: hash,
          origin,
          query: 'hit',
          excludedPaths,
          includeHidden: false,
          respectGitignore: true,
        })
        Object.defineProperty(input, 'query', { enumerable: true, configurable: true, get: query.get })
        const result = await feature.remoteSearch(input)
        if (!result.ok) throw new Error(`unexpected denial: ${result.error.code}`)
        expect(result.value.matches).toEqual([{ path: 'hit.ts', type: 'file' }])
        expect(query.calls()).toBe(1)
        expect(exclusionReads).toBe(1)
        // Search always starts at the remote root. Do not sample an ignored path.
        expect(reads.has('relativePath')).toBe(false)
        for (const key of ['environmentId', 'rootId', 'authorization', 'excludedPaths', 'includeHidden', 'respectGitignore']) {
          expect(reads.get(key), key).toBe(1)
        }
      } finally {
        await feature.dispose()
      }
    })

    it('collects the lease authorization once for the admit, the watch and the recheck', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: auth }, { waitLeaseMs: 30 })
      try {
        const authorization = sequenced([hash, hash, 'f'.repeat(64)])
        const input = { environmentId: ENV, rootId: ROOT, authorization: hash, origin, timeoutMs: 2_000 }
        Object.defineProperty(input, 'authorization', { enumerable: true, configurable: true, get: authorization.get })
        let watchInput: RemoteFilesAuthorizationInput | undefined
        const realWatch = auth.watch
        auth.watch = (given, listener) => {
          watchInput = given
          return realWatch(given, listener)
        }
        const waiting = feature.waitForAuthorizationChange(input)
        for (let i = 0; i < 50 && auth.listeners.size === 0; i += 1) {
          await new Promise(resolve => setTimeout(resolve, 1))
        }
        expect(auth.listeners.size).toBe(1)
        auth.incarnation = 'remote-inc-2'
        auth.notify()
        const changed = await waiting
        expect(changed.ok).toBe(true)
        if (changed.ok) expect(changed.value.changed).toBe(true)
        expect(authorization.calls()).toBe(1)
        expect(watchInput?.authorization).toBe(hash)
        expect(auth.inputs.every(given => given.authorization === hash)).toBe(true)
        expect(io.calls).toEqual([])
      } finally {
        await feature.dispose()
      }
    })

    it('samples the copy-path row reference exactly once', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const port = auth as RemoteFilesAuthorizationPort
      port.listRemotes = async () => ({
        endpoints: [{
          environmentId: ENV,
          rootId: ROOT,
          path: '/srv/root',
          state: 'registered',
          actions: ['read'],
          browseAuthorization: hash,
        }],
      })
      const feature = remoteFeature(gate, { authorization: auth })
      try {
        const { input, reads } = countedInput({
          sessionId: origin.session,
          environmentId: ENV,
          rootId: ROOT,
          authorization: hash,
          relativePath: 'src/a.ts',
          rowKind: 'file' as const,
        })
        const result = await feature.copyRemotePath(input)
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.value).toBe('/srv/root/src/a.ts')
        for (const key of ['sessionId', 'environmentId', 'rootId', 'authorization', 'relativePath', 'rowKind']) {
          expect(reads.get(key), key).toBe(1)
        }
      } finally {
        await feature.dispose()
      }
    })

    it('emits the row-menu fields that were validated, not a later sample', () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const feature = remoteFeature(gate, {})
      try {
        const relativePath = sequenced(['src/a.ts', 'src/a.ts', 'src/a.ts', 'b.ts'])
        const input = {
          sessionId: origin.session,
          environmentId: ENV,
          rootId: ROOT,
          authorization: hash,
          relativePath: 'src/a.ts',
          rowKind: 'file' as const,
        }
        Object.defineProperty(input, 'relativePath', { enumerable: true, configurable: true, get: relativePath.get })
        const target = feature.rowMenuTarget(input)
        expect(target.ok).toBe(true)
        if (target.ok) expect(target.value.value.relativePath).toBe('src/a.ts')
        expect(relativePath.calls()).toBe(1)
      } finally {
        void feature.dispose()
      }
    })

    it('samples the preview-open control fields exactly once', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: auth })
      try {
        const { input, reads } = countedInput({
          sessionId: origin.session,
          session: origin.session,
          origin,
          budget: featureBudget(),
          signal: new AbortController().signal,
          timeoutMs: 5_000,
          environmentId: ENV,
          rootId: ROOT,
          relativePath: 'a.ts',
          authorization: hash,
        })
        const result = await feature.openPreview(input)
        expect(result.ok).toBe(true)
        for (const key of ['sessionId', 'session', 'origin', 'budget', 'signal', 'timeoutMs', 'environmentId', 'rootId', 'relativePath', 'authorization']) {
          expect(reads.get(key), key).toBe(1)
        }
      } finally {
        await feature.dispose()
      }
    })

    it('samples the preview resource address once per read', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: auth })
      try {
        const opened = await feature.openPreview({ environmentId: ENV, rootId: ROOT, relativePath: 'a.ts', authorization: hash, origin })
        if (!opened.ok) throw new Error(`unexpected denial: ${opened.error.code}`)
        const { input, reads } = countedInput({
          resource: opened.value.resource,
          sessionId: origin.session,
          origin,
        })
        const result = await feature.readPreview(input)
        expect(result.ok).toBe(true)
        for (const key of ['resource', 'sessionId', 'origin']) {
          expect(reads.get(key), key).toBe(1)
        }
      } finally {
        await feature.dispose()
      }
    })

    it('samples the dispose-preview control object exactly once', async () => {
      const origin = featureOrigin()
      const gate = createTestFeatureGate(featureScope({ origin }))
      const auth = fakeAuthorization()
      const io = fakeIo()
      const feature = remoteFeature(gate, { remote: io, authorization: auth })
      try {
        const opened = await feature.openPreview({ environmentId: ENV, rootId: ROOT, relativePath: 'a.ts', authorization: hash, origin })
        if (!opened.ok) throw new Error(`unexpected denial: ${opened.error.code}`)
        const { input: control, reads } = countedInput({
          sessionId: origin.session,
          origin,
        })
        const result = await feature.disposePreview(opened.value.resource, control)
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.value.disposed).toBe(true)
        for (const key of ['sessionId', 'origin']) {
          expect(reads.get(key), key).toBe(1)
        }
      } finally {
        await feature.dispose()
      }
    })
  })
})
