import { describe, expect, it } from 'vitest'
import { featureScope } from '../support/feature-fixtures.ts'
import {
  FILE_PREVIEW_RESOURCE_PREFIX,
  FILES_AUTH_ERROR_CODES,
  REMOTE_FILES_ENDPOINTS,
  REMOTE_FILES_ERROR_CODES,
  REMOTE_FILES_LIMITS,
  classifyFilesError,
  createPreviewResourceId,
  fileNodeIdentity,
  isAuthorizedErrorCode,
  isPreviewResourceAddress,
  localOpenAddress,
  parseRemoteFilesRequest,
  parseRemoteFilesResponse,
  remoteFilesBindingAccepts,
  remoteFilesBindingRejection,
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

