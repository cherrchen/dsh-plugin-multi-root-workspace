import { privateRemoteReads } from '../../packages/distribution/src/internal/managed-remote-files.ts'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestFeatureGate, denialCode, featureScope, must, type FeatureRootSpec } from '../support/feature-fixtures.ts'
import type { Budget, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  REMOTE_FILES_LIMITS,
  classifyFilesError,
  createFilesFeature,
  localOpenAddress,
  type FilesFeatureOptions,
  type LocalByteContent,
  type LocalByteReadRequest,
  type LocalFileEntry,
  type LocalFilesPort,
  type LocalListing,
  type LocalPathRequest,
  type LocalReadRequest,
  type LocalRelatedRequest,
  type LocalSearchPortRequest,
  type LocalSearchResult,
  type LocalStat,
  type LocalTextContent,
  type LocalWatchFrame,
  type LocalWatchResult,
  type RemoteFilesAuthorizationPort,
  type RemoteFilesBinding,
  type RemoteFilesIoPort,
  type RemoteIoDownloadCancelRequest,
  type RemoteIoDownloadNextRequest,
  type RemoteIoDownloadStartRequest,
  type RemoteIoListRequest,
  type RemoteIoReadRequest,
  type ViewerCandidatesPort,
} from '../../packages/features/src/files.ts'

const SESSION = 'session-feature'
const ENVIRONMENT = 'env-one'
const ROOT = 'work'
const TOKEN = 'a'.repeat(64)
const TRANSFER_ID = '11111111-1111-4111-8111-111111111111'
const UUID_1 = '00000000-0000-4000-8000-000000000001'
const UUID_2 = '00000000-0000-4000-8000-000000000002'
const UUID_3 = '00000000-0000-4000-8000-000000000003'
const UUID_4 = '00000000-0000-4000-8000-000000000004'
const UUID_5 = '00000000-0000-4000-8000-000000000005'
const UUID_6 = '00000000-0000-4000-8000-000000000006'
const UUID_7 = '00000000-0000-4000-8000-000000000007'
const UUID_8 = '00000000-0000-4000-8000-000000000008'
const UUID_9 = '00000000-0000-4000-8000-000000000009'

const cleanup: string[] = []
const features: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  while (features.length > 0) await features.pop()!.dispose()
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true })
})

function tempBase(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-files-')))
  cleanup.push(dir)
  return dir
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true })
  return path
}

function write(path: string, content: string): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
  return path
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function entryKind(path: string): LocalFileEntry['type'] {
  const stat = lstatSync(path)
  if (stat.isFile()) return 'file'
  if (stat.isDirectory()) return 'directory'
  if (stat.isSymbolicLink()) return 'symlink'
  return 'other'
}

class NodeLocalPort implements LocalFilesPort {
  readonly calls: string[] = []
  readonly watches = new Set<{ listeners: Set<(frame: LocalWatchFrame) => void>; disposed: boolean; path: string }>()
  beforeList?: (input: LocalPathRequest, budget: Budget) => Promise<void>
  private deferredOnce = false

  constructor(private readonly log: string[] = []) {}

  private record(entry: string): void {
    this.calls.push(entry)
    this.log.push(`local:${entry}`)
  }

  async canonicalize(path: string, budget: Budget): Promise<Result<string>> {
    this.record(`canonicalize:${path}`)
    if (budget.signal.aborted) return fail('cancelled', 'cancelled')
    try {
      return ok(realpathSync(path))
    } catch {
      return fail('file-not-found', 'the local file does not exist')
    }
  }

  async list(input: LocalPathRequest, budget: Budget): Promise<Result<LocalListing>> {
    this.record(`list:${input.path}`)
    if (this.beforeList !== undefined && !this.deferredOnce) {
      this.deferredOnce = true
      await this.beforeList(input, budget)
    }
    if (budget.signal.aborted) return fail('cancelled', 'cancelled')
    try {
      const entries: LocalFileEntry[] = readdirSync(input.path, { withFileTypes: true }).map(entry => ({
        name: entry.name,
        type: entry.isFile() ? 'file' as const : entry.isDirectory() ? 'directory' as const : entry.isSymbolicLink() ? 'symlink' as const : 'other' as const,
      }))
      return ok({ entries, truncated: false })
    } catch (error) {
      const code = (error as { code?: string }).code
      return fail(code === 'ENOENT' ? 'directory-not-found' : 'permission-denied', 'the local directory could not be listed')
    }
  }

  async stat(input: LocalPathRequest): Promise<Result<LocalStat>> {
    this.record(`stat:${input.path}`)
    try {
      const stat = lstatSync(input.path)
      const kind = entryKind(input.path)
      return ok({ kind, size: stat.size, modifiedAt: Math.floor(stat.mtimeMs), absolutePath: input.path })
    } catch {
      return fail('file-not-found', 'the local file does not exist')
    }
  }

  async read(input: LocalReadRequest): Promise<Result<LocalTextContent>> {
    this.record(`read:${input.path}`)
    try {
      const bytes = readFileSync(input.path)
      if (input.maxBytes !== undefined && bytes.byteLength > input.maxBytes) return fail('file-too-large', 'too large')
      return ok({ text: bytes.toString('utf8'), size: bytes.byteLength })
    } catch {
      return fail('file-not-found', 'the local file does not exist')
    }
  }

  async readBytes(input: LocalByteReadRequest): Promise<Result<LocalByteContent>> {
    this.record(`readBytes:${input.path}`)
    try {
      const data = readFileSync(input.path)
      const offset = input.offset ?? 0
      const length = input.length ?? input.limit ?? input.maxBytes ?? data.byteLength - offset
      const slice = data.subarray(offset, offset + length)
      return ok({ bytes: new Uint8Array(slice), size: slice.byteLength })
    } catch {
      return fail('file-not-found', 'the local file does not exist')
    }
  }

  async readAll(input: LocalReadRequest): Promise<Result<LocalTextContent>> {
    this.record(`readAll:${input.path}`)
    try {
      const bytes = readFileSync(input.path)
      return ok({ text: bytes.toString('utf8'), size: bytes.byteLength })
    } catch {
      return fail('file-not-found', 'the local file does not exist')
    }
  }

  async readRelated(input: LocalRelatedRequest): Promise<Result<LocalTextContent>> {
    this.record(`readRelated:${input.path}`)
    try {
      const bytes = readFileSync(input.path)
      return ok({ text: bytes.toString('utf8'), size: bytes.byteLength })
    } catch {
      return fail('file-not-found', 'the related file does not exist')
    }
  }

  async search(input: LocalSearchPortRequest): Promise<Result<LocalSearchResult>> {
    this.record(`search:${input.rootPath}`)
    const matches: LocalSearchResult['matches'][number][] = []
    let incomplete = false
    const excluded = new Set(input.excludedPaths ?? [])
    const walk = (dir: string, relative: string): void => {
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        incomplete = true
        return
      }
      for (const entry of entries) {
        if (excluded.has(entry.name)) continue
        const rel = relative === '' ? entry.name : `${relative}/${entry.name}`
        if (excluded.has(rel)) continue
        if (!input.includeHidden && entry.name.startsWith('.')) continue
        if (entry.isDirectory()) {
          walk(join(dir, entry.name), rel)
        } else if (entry.isFile()) {
          if (entry.name.toLowerCase().includes(input.query.toLowerCase())) matches.push({ path: rel, type: 'file' })
        }
      }
    }
    walk(input.rootPath, '')
    return ok({ matches, truncated: false, incomplete })
  }

  async watch(
    input: LocalPathRequest,
    listener: (frame: LocalWatchFrame) => void,
  ): Promise<Result<LocalWatchResult>> {
    this.record(`watch:${input.path}`)
    const record = { listeners: new Set([listener]), disposed: false, path: input.path }
    this.watches.add(record)
    return ok({
      dispose: async () => {
        record.disposed = true
        record.listeners.clear()
        this.watches.delete(record)
      },
    })
  }

  emit(frame: LocalWatchFrame, onlyPath?: string): void {
    for (const watch of [...this.watches]) {
      if (onlyPath !== undefined && watch.path !== onlyPath) continue
      for (const listener of [...watch.listeners]) listener(frame)
    }
  }
}

function viewerCandidates(canOpen: (input: string, destination?: string) => boolean = () => true, hasFloat = true): ViewerCandidatesPort & {
  calls: Array<{ input: string; destination?: string }>
} {
  const calls: Array<{ input: string; destination?: string }> = []
  return {
    calls,
    async canOpen(input, destination) {
      calls.push({ input, ...(destination === undefined ? {} : { destination }) })
      return ok(canOpen(input, destination))
    },
    hasFloatController: () => hasFloat,
  }
}

function fullBinding(overrides: Partial<RemoteFilesBinding> = {}): RemoteFilesBinding {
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

type AuthGrant = {
  environmentId: string
  rootId: string
  path: string
  binding: RemoteFilesBinding
  authorization: string
  incarnation: string
  bindingDigest: string
  environmentDigest: string
}

class FakeAuthorization implements RemoteFilesAuthorizationPort {
  calls: number[] = []
  watchCalls = 0
  listCalls = 0
  listeners = new Set<() => void>()
  token = TOKEN
  incarnation = 'remote-inc-1'
  revoked = false
  binding: RemoteFilesBinding = fullBinding()
  remotesEndpoint: Record<string, unknown> | undefined
  remotesViewOverride: unknown
  path = '/srv/root'
  readonly log: string[]

  constructor(log: string[] = []) {
    this.log = log
  }

  grant(environmentId = ENVIRONMENT, rootId = ROOT): AuthGrant {
    return {
      environmentId,
      rootId,
      path: this.path,
      binding: this.binding,
      authorization: this.token,
      incarnation: this.incarnation,
      bindingDigest: 'b'.repeat(64),
      environmentDigest: 'c'.repeat(64),
    }
  }

  async authorize(input: { environmentId: string; rootId: string; authorization?: string }): Promise<Result<AuthGrant>> {
    this.calls.push(Date.now())
    this.log.push('auth:authorize')
    if (this.revoked) return fail('root-unregistered', 'the remote root is no longer registered')
    if (input.environmentId !== ENVIRONMENT) return fail('environment-changed', 'environment changed')
    if (input.rootId !== ROOT) return fail('root-unregistered', 'root not registered')
    if (input.authorization !== undefined && input.authorization !== this.token) {
      return fail('binding-changed', 'binding changed')
    }
    return ok(this.grant(input.environmentId, input.rootId))
  }

  watch(_input: unknown, listener: () => void): { dispose(): void } {
    this.watchCalls += 1
    this.listeners.add(listener)
    return {
      dispose: () => {
        this.listeners.delete(listener)
      },
    }
  }

  notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  async listRemotes(_input: unknown, _budget: Budget): Promise<unknown> {
    this.listCalls += 1
    this.log.push('remotes:list')
    if (this.remotesViewOverride !== undefined) return this.remotesViewOverride
    const endpoint = this.remotesEndpoint ?? {
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      path: this.path,
      state: 'registered',
      actions: ['read'],
      browseAuthorization: TOKEN,
    }
    return { primaryRoot: '/srv/primary', mode: 'workspace-write', status: { state: 'ready' }, endpoints: [endpoint] }
  }
}

class FakeRemoteIo implements RemoteFilesIoPort {
  readonly calls: string[] = []
  readonly readPaths: string[] = []
  readonly directories = new Map<string, Array<{ name: string; type: 'file' | 'directory' | 'symlink' | 'other' }>>()
  readonly contents = new Map<string, Uint8Array>()
  readonly log: string[]
  listImpl?: (input: RemoteIoListRequest, budget: Budget) => Promise<unknown>
  readImpl?: (input: RemoteIoReadRequest, budget: Budget) => Promise<unknown>
  beforeList?: (input: RemoteIoListRequest, budget: Budget) => Promise<void>
  downloadData: Uint8Array = new Uint8Array()
  downloadStartResult?: unknown
  downloadNextHandler?: (input: RemoteIoDownloadNextRequest, budget: Budget) => Promise<unknown>
  downloadNextCalls: RemoteIoDownloadNextRequest[] = []
  downloadCancelCalls: RemoteIoDownloadCancelRequest[] = []

  constructor(log: string[] = []) {
    this.log = log
  }

  addDir(relative: string, entries: Array<{ name: string; type: 'file' | 'directory' | 'symlink' | 'other' }>): void {
    this.directories.set(relative, entries)
  }

  addFile(relative: string, content: string | Uint8Array): void {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
    this.contents.set(relative, bytes)
  }

  private defaultList(relativePath: string): unknown {
    const entries = this.directories.get(relativePath)
    if (entries === undefined) return fail('directory-not-found', 'the remote directory does not exist')
    return { entries, truncated: false }
  }

  private defaultRead(relativePath: string): unknown {
    const bytes = this.contents.get(relativePath)
    if (bytes === undefined) return fail('file-not-found', 'the remote file does not exist')
    return {
      kind: 'file',
      size: bytes.byteLength,
      complete: true,
      bytes,
    }
  }

  async list(input: RemoteIoListRequest, budget: Budget): Promise<unknown> {
    this.calls.push(`list:${input.relativePath}`)
    this.log.push(`io:list:${input.relativePath}`)
    if (this.beforeList !== undefined) await this.beforeList(input, budget)
    if (this.listImpl !== undefined) return await this.listImpl(input, budget)
    return this.defaultList(input.relativePath)
  }

  async read(input: RemoteIoReadRequest, budget: Budget): Promise<unknown> {
    this.calls.push(`read:${input.relativePath}`)
    this.readPaths.push(input.relativePath)
    this.log.push(`io:read:${input.relativePath}`)
    if (this.readImpl !== undefined) return await this.readImpl(input, budget)
    return this.defaultRead(input.relativePath)
  }

  async downloadStart(input: RemoteIoDownloadStartRequest, _budget: Budget): Promise<unknown> {
    this.calls.push(`downloadStart:${input.relativePath}`)
    this.log.push('io:downloadStart')
    if (this.downloadStartResult !== undefined) return this.downloadStartResult
    return {
      transferId: TRANSFER_ID,
      size: this.downloadData.byteLength,
    }
  }

  async downloadNext(input: RemoteIoDownloadNextRequest, budget: Budget): Promise<unknown> {
    this.calls.push(`downloadNext:${input.offset}`)
    this.downloadNextCalls.push(input)
    this.log.push(`io:downloadNext:${input.offset}`)
    if (this.downloadNextHandler !== undefined) return await this.downloadNextHandler(input, budget)
    if (input.offset === this.downloadData.byteLength) {
      return {
        offset: input.offset,
        done: true,
        bytes: new Uint8Array(),
        sha256: sha256(this.downloadData),
      }
    }
    const chunk = this.downloadData.subarray(input.offset, Math.min(this.downloadData.byteLength, input.offset + REMOTE_FILES_LIMITS.download.blockBytes))
    return { offset: input.offset, done: false, bytes: new Uint8Array(chunk) }
  }

  async downloadCancel(input: RemoteIoDownloadCancelRequest, _budget: Budget): Promise<unknown> {
    this.calls.push(`downloadCancel:${input.transferId}`)
    this.downloadCancelCalls.push(input)
    this.log.push('io:downloadCancel')
    return { cancelled: true }
  }
}

function createFakeScheduler(): {
  scheduler: NonNullable<FilesFeatureOptions['scheduler']>
  timers: Map<number, { delayMs: number; callback: () => void }>
  fire(id: number): void
  fireAll(): void
} {
  let sequence = 0
  const timers = new Map<number, { delayMs: number; callback: () => void }>()
  return {
    timers,
    scheduler: {
      set(delayMs, callback) {
        sequence += 1
        timers.set(sequence, { delayMs, callback })
        return sequence
      },
      clear(handle) {
        timers.delete(handle as number)
      },
    },
    fire(id) {
      const timer = timers.get(id)
      if (timer === undefined) throw new Error(`no timer ${id}`)
      timers.delete(id)
      timer.callback()
    },
    fireAll() {
      for (const [id, timer] of [...timers]) {
        timers.delete(id)
        timer.callback()
      }
    },
  }
}

let uuidCounter = 0
const uuids = [UUID_1, UUID_2, UUID_3, UUID_4, UUID_5, UUID_6, UUID_7, UUID_8, UUID_9]
function nextUuid(): string {
  const value = uuids[uuidCounter % uuids.length]!
  uuidCounter += 1
  return value
}

function rootSpecs(base: { active?: string; withheld?: string; extra?: Record<string, string> }): { roots: FeatureRootSpec[]; registered: FeatureRootSpec[] } {
  const roots: FeatureRootSpec[] = []
  const registered: FeatureRootSpec[] = []
  if (base.active !== undefined) {
    const root = { id: 'active', path: base.active, access: 'read-write' as const, effective: 'read-write' as const, incarnation: 'inc-active-1' }
    roots.push(root)
    registered.push(root)
  }
  for (const [id, path] of Object.entries(base.extra ?? {})) {
    const root = { id, path, access: 'read-write' as const, effective: 'read-write' as const, incarnation: `inc-${id}` }
    roots.push(root)
    registered.push(root)
  }
  if (base.withheld !== undefined) {
    registered.push({ id: 'withheld', path: base.withheld, state: 'withheld' as const, access: 'read-write' as const, incarnation: 'inc-withheld' })
  }
  return { roots, registered }
}

function featureWith(options: FilesFeatureOptions) {
  const feature = createFilesFeature(options)
  features.push(feature)
  return feature
}

describe('ACC-FILES-002 local open target contract', () => {
  it.skipIf(process.platform === 'win32')('keeps a POSIX backslash root distinct from its sibling on disk', async () => {
    const base = tempBase()
    const primary = makeDir(join(base, 'primary'))
    const active = makeDir(join(base, '\\dir\\'))
    const sibling = makeDir(join(base, '\\dir'))
    write(join(sibling, 'same.ts'), 'sibling')
    write(join(active, 'same.ts'), 'active')
    write(join(active, 'next.ts'), 'next')
    write(join(active, '\\next.ts'), 'literal')
    const gate = createTestFeatureGate(featureScope({ primaryRoot: primary, effectiveCwd: primary, ...rootSpecs({ active }) }))
    const candidates = viewerCandidates(() => true)
    const port = new NodeLocalPort()
    const feature = featureWith({ gate, local: port, viewerCandidates: candidates })
    const root = { sessionId: SESSION, root: { kind: 'additional' as const, rootId: 'active' } }
    const file = { ...root, relativePath: 'same.ts' }
    expect(must(await feature.search({ ...root, query: 'same' })).matches).toEqual([{ path: 'same.ts', type: 'file' }])
    expect(must(await feature.read(file)).text).toBe('active')
    expect(must(await feature.readRelated({ ...root, basePath: 'same.ts', relatedPath: 'next.ts' })).text).toBe('next')
    expect(must(await feature.readRelated({ ...root, basePath: 'same.ts', relatedPath: '\\next.ts' })).text).toBe('literal')
    const bytes = must(await feature.readBytes({ ...root, baseFile: 'same.ts', path: '\\next.ts' }))
    expect(Buffer.from(bytes.bytes).toString()).toBe('literal')
    expect(await feature.openTarget(file)).toMatchObject({ ok: false, error: { code: 'capability-missing' } })
    expect(candidates.calls).toEqual([])
    expect(port.calls).not.toContain('canonicalize:' + join(sibling, 'same.ts'))
  })

  it('ACC-FILES-002 uses fileAddressFor shape with omitted cwd, Viewer candidates canOpen and ref-based targets, and never opens remote roots locally', async () => {
    const base = tempBase()
    const primary = makeDir(join(base, 'primary'))
    const active = makeDir(join(base, 'active'))
    const file = write(join(active, 'same.ts'), 'active')
    const primaryFile = write(join(primary, 'primary.ts'), 'primary')
    const specs = rootSpecs({ active })
    const gate = createTestFeatureGate(featureScope({
      primaryRoot: primary,
      effectiveCwd: primary,
      ...specs,
    }))
    const candidates = viewerCandidates(() => true)
    const port = new NodeLocalPort()
    const feature = featureWith({ gate, local: port, viewerCandidates: candidates, origin: undefined })

    const opened = must(await feature.openTarget({
      sessionId: SESSION,
      root: { kind: 'additional', rootId: 'active' },
      components: ['same.ts'],
      rowKind: 'file',
    }))
    expect(opened.address).toBe(localOpenAddress({ sessionId: SESSION, path: file }))
    expect(opened.fileAddress).toBe(localOpenAddress(SESSION, undefined, file))
    expect(opened.target).toEqual({ kind: 'file', value: { sessionId: SESSION, path: file } })
    expect(opened.menuTarget).toEqual({ kind: 'file', value: { sessionId: SESSION, path: file } })
    expect(opened.canOpen).toBe(true)
    expect(candidates.calls).toEqual([{ input: localOpenAddress({ sessionId: SESSION, path: file }) }])
    expect(opened.address).not.toContain('user@host')

    const localAlias = must(await feature.localOpenTarget({
      sessionId: SESSION,
      root: 'primary',
      components: ['primary.ts'],
      rowKind: 'directory',
    }))
    expect(localAlias.address).toBe(localOpenAddress(SESSION, undefined, primaryFile))
    expect(localAlias.target).toEqual({ kind: 'directory', value: { sessionId: SESSION, path: primaryFile } })

    const previousCalls = candidates.calls.length
    const remote = await feature.openTarget({
      sessionId: SESSION,
      root: { kind: 'remote', environmentId: ENVIRONMENT, rootId: ROOT },
      relativePath: 'srv/root/secret.txt',
    })
    expect(remote.ok).toBe(false)
    if (!remote.ok) expect(remote.error.code).toBe('invalid-ref')
    expect(candidates.calls).toHaveLength(previousCalls)
    expect(port.calls.some(call => call.includes('/srv/root'))).toBe(false)
  })
})

describe('ACC-FILES-003 remote list double admission and bounds', () => {
  it('ACC-FILES-003 performs ordered gate admission before remote I/O and again before delivery, rechecking deployment opt-ins on every call', async () => {
    const base = tempBase()
    const events: string[] = []
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    gate.state.onAdmit = (request, call) => {
      events.push(`gate:${call}:${request.operation}`)
    }
    const auth = new FakeAuthorization(events)
    const io = new FakeRemoteIo(events)
    io.addDir('', [{ name: 'a.ts', type: 'file' }])
    const feature = featureWith({ gate, remote: io, authorization: auth, origin: undefined })

    const result = must(await feature.remoteList({
      sessionId: SESSION,
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      relativePath: '',
    }))
    expect(result).toEqual({ entries: [{ name: 'a.ts', type: 'file' }], truncated: false })
    expect(gate.state.admissions).toHaveLength(2)
    const gateCalls = events.filter(event => event.startsWith('gate:'))
    expect(gateCalls).toHaveLength(2)
    const firstGate = events.indexOf(gateCalls[0]!)
    const remoteIo = events.findIndex(event => event.startsWith('io:list:'))
    const authCall = events.findIndex(event => event === 'auth:authorize')
    const lastGate = events.lastIndexOf(gateCalls[1]!)
    expect(firstGate).toBeLessThan(authCall)
    expect(authCall).toBeLessThan(remoteIo)
    expect(remoteIo).toBeLessThan(lastGate)
    expect(auth.calls.length).toBeGreaterThanOrEqual(2)

    const admissionsBefore = gate.state.admissions.length
    must(await feature.remoteList({ sessionId: SESSION, environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '' }))
    expect(gate.state.admissions.length).toBe(admissionsBefore + 2)

    auth.binding = fullBinding({ actions: ['write'] })
    io.calls.length = 0
    const noRead = await feature.remoteList({ sessionId: SESSION, environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '' })
    expect(denialCode(noRead)).toBe('capability-unsupported')
    expect(io.calls.filter(call => call.startsWith('list:'))).toHaveLength(0)

    auth.binding = fullBinding({ directoryListing: undefined })
    const noStable = await feature.remoteList({ sessionId: SESSION, environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '' })
    expect(denialCode(noStable)).toBe('capability-unsupported')
    expect(io.calls.filter(call => call.startsWith('list:'))).toHaveLength(0)
    expect(classifyFilesError(denialCode(noStable))).toBe('terminal')
  })

  it('ACC-FILES-003 bounds listing entries and serialized bytes with fixed invalid-listing errors', async () => {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    const auth = new FakeAuthorization()
    const io = new FakeRemoteIo()
    io.addDir('', Array.from({ length: 3 }, (_, index) => ({ name: `f${index}.ts`, type: 'file' as const })))
    const feature = featureWith({ gate, remote: io, authorization: auth, limits: { entries: 2 }, origin: undefined })
    const bounded = await feature.remoteList({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '' })
    expect(bounded.ok).toBe(false)
    if (!bounded.ok) {
      expect(bounded.error.code).toBe('invalid-listing')
      expect(bounded.error.message).toBe('the remote returned a directory listing the host cannot trust')
    }

    io.addDir('', Array.from({ length: REMOTE_FILES_LIMITS.entries + 1 }, (_, index) => ({ name: `f${index}`, type: 'file' as const })))
    const featureDefault = featureWith({ gate, remote: io, authorization: auth, origin: undefined })
    const tooMany = await featureDefault.remoteList({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '' })
    expect(denialCode(tooMany)).toBe('invalid-listing')
  })
})

describe('ACC-FILES-004 metadata-only authorization lease', () => {
  it('ACC-FILES-004 leases only authorization metadata with a concurrency cap and TTL, performs no remote I/O and wakes on metadata change', async () => {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    const auth = new FakeAuthorization()
    const io = new FakeRemoteIo()
    const fake = createFakeScheduler()
    const feature = featureWith({ gate, remote: io, authorization: auth, scheduler: fake.scheduler, origin: undefined })
    const input = {
      sessionId: SESSION,
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      authorization: TOKEN,
    }
    const controllers = Array.from({ length: REMOTE_FILES_LIMITS.waitConcurrent }, () => new AbortController())
    const leases = controllers.map(controller =>
      feature.waitForAuthorizationChange({ ...input, signal: controller.signal }))
    await waitFor(() => auth.listeners.size === REMOTE_FILES_LIMITS.waitConcurrent)
    expect(auth.watchCalls).toBe(REMOTE_FILES_LIMITS.waitConcurrent)
    expect(io.calls).toEqual([])

    const rejected = await feature.waitForAuthorizationChange(input)
    expect(denialCode(rejected)).toBe('resource-budget')

    // A synchronous cancel must not free a slot before the waiter unwinds.
    controllers[0]!.abort()
    const stillRejected = await feature.waitForAuthorizationChange(input)
    expect(denialCode(stillRejected)).toBe('resource-budget')

    await waitFor(() => auth.listeners.size === REMOTE_FILES_LIMITS.waitConcurrent - 1)
    expect(denialCode(await leases[0]!)).toBe('cancelled')

    // TTL expiry resolves unchanged only after a final metadata admission.
    const beforeExpiry = auth.calls.length
    const timersBefore = fake.timers.size
    expect(timersBefore).toBe(REMOTE_FILES_LIMITS.waitConcurrent - 1)
    fake.fireAll()
    const remaining = await Promise.all(leases.slice(1))
    expect(remaining.every(result => result.ok)).toBe(true)
    expect(remaining.every(result => result.ok && result.value.unchanged === true)).toBe(true)
    expect(auth.calls.length).toBeGreaterThan(beforeExpiry)
    expect(auth.listeners.size).toBe(0)
    expect(io.calls).toEqual([])

    const metadataLease = feature.waitForAuthorizationChange(input)
    await waitFor(() => auth.listeners.size === 1)
    auth.incarnation = 'remote-inc-2'
    auth.notify()
    const changed = await metadataLease
    expect(changed.ok).toBe(true)
    if (changed.ok) {
      expect(changed.value).toMatchObject({ changed: true, unchanged: false })
      expect(Object.keys(changed.value)).not.toContain('bytes')
      expect(Object.keys(changed.value)).not.toContain('content')
    }
    expect(io.calls).toEqual([])

    const extra = fake.timers.size
    expect(extra).toBeGreaterThanOrEqual(0)
  })
})

describe('ACC-FILES-006 remote search', () => {
  function searchFixture() {
    const auth = new FakeAuthorization()
    const io = new FakeRemoteIo()
    io.addDir('', [
      { name: '.git', type: 'directory' },
      { name: '.gitignore', type: 'file' },
      { name: 'src', type: 'directory' },
      { name: 'locked', type: 'directory' },
      { name: 'readme.md', type: 'file' },
    ])
    io.addDir('src', [
      { name: 'app.ts', type: 'file' },
      { name: 'skip.log', type: 'file' },
      { name: 'util.ts', type: 'file' },
    ])
    io.addDir('locked', [])
    io.addFile('.gitignore', '*.log\n')
    io.addFile('src/app.ts', 'export const app = true\n')
    io.addFile('src/util.ts', 'export const util = true\n')
    io.addFile('src/skip.log', 'ignored\n')
    io.addFile('readme.md', 'readme\n')
    io.listImpl = async input => {
      if (input.relativePath === 'locked') return fail('permission-denied', 'sftp: permission denied for /srv/root/locked')
      const entries = io.directories.get(input.relativePath)
      if (entries === undefined) return fail('file-not-found', 'raw ssh text /secret')
      return { entries, truncated: false }
    }
    return { auth, io }
  }

  it('supervised remote reads keep the original session through list, search and delivery', async () => {
    const scope = featureScope()
    const gate = createTestFeatureGate(scope)
    const { auth, io } = searchFixture()
    const origins: unknown[] = []
    const reads = privateRemoteReads({
      authorize(input) {
        origins.push(input.origin)
        return auth.authorize(input)
      },
    })
    const files = featureWith({ gate, remote: io, authorization: reads.authorization })
    let serving = true
    const origin = scope.origin
    const remote = reads.bind(files)(() => serving, ref => ref === origin ? () => serving : undefined)
    const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 10_000 }
    const request = { sessionId: origin.session, environmentId: ENVIRONMENT, rootId: ROOT, authorization: TOKEN }
    expect(await remote.list(origin, request, budget)).toMatchObject({ ok: true, value: { truncated: false } })
    expect(await remote.search(origin, { ...request, query: 'app' }, budget)).toMatchObject({
      ok: true, value: { matches: expect.arrayContaining([expect.objectContaining({ path: 'src/app.ts' })]) },
    })
    expect(origins).toHaveLength(4)
    expect(origins.every(ref => ref === origin)).toBe(true)
    expect(gate.state.admissions).toHaveLength(0)
    expect((await remote.list({ ...origin }, request, budget)).ok).toBe(false)
    expect((await remote.list(origin, { ...request, sessionId: 'other' }, budget)).ok).toBe(false)
    expect((await remote.search(origin, { ...request, query: 'app', session: 'other' }, budget)).ok).toBe(false)
    expect((await remote.list(origin, request, { ...budget, deadlineMonoMs: 0 })).ok).toBe(false)
    expect((await remote.list(origin, request, { ...budget, signal: AbortSignal.abort() })).ok).toBe(false)
    expect(origins).toHaveLength(4)
    auth.binding = fullBinding({ fileSearch: undefined })
    expect(denialCode(await remote.search(origin, { ...request, query: 'app' }, budget))).toBe('search-not-authorized')
    io.listImpl = async () => {
      auth.incarnation = 'replacement'
      return { entries: [], truncated: false }
    }
    expect(denialCode(await remote.list(origin, request, budget))).toBe('binding-changed')
    io.listImpl = async () => {
      serving = false
      return { entries: [], truncated: false }
    }
    expect((await remote.list(origin, request, budget)).ok).toBe(false)
    expect(remote.current()).toBe(false)
    expect((await remote.list(origin, request, budget)).ok).toBe(false)
  })

  it.each([
    { retire: 'root', respectGitignore: false, calls: ['list:'] },
    { retire: 'root', respectGitignore: true, calls: ['list:'] },
    { retire: 'first ignore file', respectGitignore: true, calls: ['list:', 'read:.rgignore'] },
  ])('stops supervised DFS after $retire with respectGitignore=$respectGitignore', async ({ retire, respectGitignore, calls }) => {
    const scope = featureScope()
    const { auth, io } = searchFixture()
    const reads = privateRemoteReads({ authorize: input => auth.authorize(input) })
    const files = featureWith({ gate: createTestFeatureGate(scope), remote: io, authorization: reads.authorization })
    let serving = true
    const origin = scope.origin
    const remote = reads.bind(files)(() => serving, ref => ref === origin ? () => serving : undefined)
    io.listImpl = async () => {
      if (retire === 'root') serving = false
      return { entries: [
        { name: 'child', type: 'directory' },
        { name: '.rgignore', type: 'file' },
        { name: '.ignore', type: 'file' },
      ], truncated: false }
    }
    io.readImpl = async () => {
      serving = false
      return { kind: 'file', size: 0, complete: true, bytes: new Uint8Array() }
    }
    try {
      const result = await remote.search(origin, {
        sessionId: origin.session, environmentId: ENVIRONMENT, rootId: ROOT, authorization: TOKEN,
        query: 'app', respectGitignore,
      }, { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 10_000 })
      expect(result.ok).toBe(false)
      expect(io.calls).toEqual(calls)
    } finally {
      await files.dispose()
    }
  })

  it('ACC-FILES-006 requires the independent search opt-in and sftp-search-v1 before any I/O and never inherits from preview', async () => {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    const { auth, io } = searchFixture()
    auth.binding = fullBinding({ fileSearch: undefined })
    const feature = featureWith({ gate, remote: io, authorization: auth, origin: undefined })
    const denied = await feature.remoteSearch({ environmentId: ENVIRONMENT, rootId: ROOT, query: 'app' })
    expect(denialCode(denied)).toBe('search-not-authorized')
    expect(io.calls).toEqual([])

    auth.binding = fullBinding({ searchTransport: 'sftp-search-v0' })
    const missingTransport = await feature.remoteSearch({ environmentId: ENVIRONMENT, rootId: ROOT, query: 'app' })
    expect(denialCode(missingTransport)).toBe('capability-unsupported')
    expect(io.calls).toEqual([])
  })

  it('ACC-FILES-006 runs a bounded DFS with in-root ignore files and independent incomplete and truncated flags that preserve partial results', async () => {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    const { auth, io } = searchFixture()
    const feature = featureWith({
      gate,
      remote: io,
      authorization: auth,
      limits: { searchMatches: 1, searchEntries: 50 },
      origin: undefined,
    })
    const result = must(await feature.remoteSearch({
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      query: 't',
      excludedPaths: [],
      includeHidden: false,
      respectGitignore: true,
    }))
    expect(result.incomplete).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.matches.length).toBe(1)
    expect(result.matches.every(match => match.path.endsWith('.ts') || match.path === 'readme.md' || match.path === 'src' || match.path === '.gitignore')).toBe(true)
    expect(result.matches.some(match => match.path.endsWith('.log'))).toBe(false)
    expect(io.readPaths).toContain('.gitignore')
    expect(io.readPaths.every(path => !path.startsWith('/') && !path.includes('..'))).toBe(true)
    expect(io.readPaths.every(path => path === '.gitignore' || path === '.git/info/exclude' || path.startsWith('src/') || path.startsWith('.'))).toBe(true)
    // The unreadable subtree only marks incomplete; the partial result still returns.
    expect(io.calls.some(call => call === 'list:locked')).toBe(true)
    expect(result.matches.length).toBeGreaterThan(0)

    // With enough hit budget the same walk is truncated=false while incomplete stays true.
    const relaxed = featureWith({
      gate,
      remote: io,
      authorization: auth,
      limits: { searchMatches: 512 },
      origin: undefined,
    })
    const completeHits = must(await relaxed.remoteSearch({
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      query: 'readme',
      excludedPaths: [],
      includeHidden: false,
      respectGitignore: true,
    }))
    expect(completeHits.truncated).toBe(false)
    expect(completeHits.incomplete).toBe(true)
    expect(completeHits.matches.some(match => match.path === 'readme.md')).toBe(true)
  })
})

describe('ACC-FILES-007 remote download', () => {
  function downloadFixture(data = new TextEncoder().encode('hello world')) {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    const auth = new FakeAuthorization()
    const io = new FakeRemoteIo()
    io.downloadData = data
    return { gate, auth, io }
  }

  it('ACC-FILES-007 requires fileDownload and sftp-download-v1 and returns validated bytes with size and sha256 only after verification', async () => {
    const { gate, auth, io } = downloadFixture()
    const feature = featureWith({ gate, remote: io, authorization: auth, origin: undefined })
    const result = must(await feature.remoteDownload({
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      relativePath: 'file.txt',
    }))
    expect(new TextDecoder().decode(result.bytes)).toBe('hello world')
    expect(result.size).toBe(11)
    expect(result.sha256).toBe(sha256(result.bytes))
    expect(io.downloadNextCalls.map(call => call.offset)).toEqual([0, 11])
    expect(io.downloadCancelCalls).toHaveLength(0)

    auth.binding = fullBinding({ fileDownload: undefined })
    io.calls.length = 0
    const denied = await feature.remoteDownload({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'file.txt' })
    expect(denialCode(denied)).toBe('download-not-authorized')
    expect(io.calls).toEqual([])

    auth.binding = fullBinding({ downloadTransport: 'sftp-download-v0' })
    const noTransport = await feature.remoteDownload({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'file.txt' })
    expect(denialCode(noTransport)).toBe('capability-unsupported')
    expect(io.calls).toEqual([])
  })

  it('ACC-FILES-007 rejects wrong frame offset, wrong chunk length and sha256 mismatch with distinguishable fixed codes, no bytes result and no retry', async () => {
    const { gate, auth, io } = downloadFixture()
    const feature = featureWith({ gate, remote: io, authorization: auth, origin: undefined })

    io.downloadNextHandler = async input => {
      if (input.offset === 0) return { offset: 1, done: false, bytes: new Uint8Array([1]) }
      return { offset: input.offset, done: true, bytes: new Uint8Array(), sha256: sha256(io.downloadData) }
    }
    const offset = await feature.remoteDownload({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'file.txt' })
    expect(denialCode(offset)).toBe('download-offset-mismatch')
    expect(offset.ok).toBe(false)
    if (!offset.ok) expect(offset.error.message).toBe('the remote download frame offset does not match the expected offset')
    expect(io.calls.filter(call => call.startsWith('downloadStart'))).toHaveLength(1)
    expect(io.calls.filter(call => call.startsWith('downloadNext'))).toHaveLength(1)

    io.calls.length = 0
    io.downloadNextCalls = []
    io.downloadNextHandler = async input => {
      if (input.offset === 0) return { offset: 0, done: false, bytes: new Uint8Array(new ArrayBuffer(12)) }
      return { offset: input.offset, done: true, bytes: new Uint8Array(), sha256: sha256(io.downloadData) }
    }
    const length = await feature.remoteDownload({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'file.txt' })
    expect(denialCode(length)).toBe('download-length-mismatch')
    expect(length.ok).toBe(false)
    expect(io.calls.filter(call => call.startsWith('downloadStart'))).toHaveLength(1)

    io.calls.length = 0
    io.downloadNextCalls = []
    io.downloadNextHandler = async input => {
      if (input.offset === 0) return { offset: 0, done: false, bytes: io.downloadData }
      return { offset: input.offset, done: true, bytes: new Uint8Array(), sha256: '0'.repeat(64) }
    }
    const digest = await feature.remoteDownload({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'file.txt' })
    expect(denialCode(digest)).toBe('download-sha256-mismatch')
    expect(digest.ok).toBe(false)
    expect(io.downloadNextCalls.map(call => call.offset)).toEqual([0, 11])
    expect(io.calls.filter(call => call.startsWith('downloadStart'))).toHaveLength(1)
    expect(io.calls.filter(call => call.startsWith('downloadCancel')).length).toBeGreaterThanOrEqual(1)
  })

  it('ACC-FILES-007 enforces file-size, concurrency and cancellation budgets without delivering bytes', async () => {
    const { gate, auth, io } = downloadFixture(new TextEncoder().encode('12345'))
    const feature = featureWith({
      gate,
      remote: io,
      authorization: auth,
      limits: { downloadBytes: 4, downloadConcurrent: 1 },
      origin: undefined,
    })
    const tooLarge = await feature.remoteDownload({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'file.txt' })
    expect(denialCode(tooLarge)).toBe('file-too-large')
    expect(tooLarge.ok).toBe(false)

    io.calls.length = 0
    const featureTwo = featureWith({
      gate,
      remote: io,
      authorization: auth,
      limits: { downloadConcurrent: 1 },
      origin: undefined,
    })
    let releasePull: (() => void) | undefined
    io.downloadNextHandler = async (input) => {
      if (input.offset === 0) {
        await new Promise<void>(resolve => { releasePull = resolve })
        return { offset: 0, done: false, bytes: io.downloadData }
      }
      return { offset: input.offset, done: true, bytes: new Uint8Array(), sha256: sha256(io.downloadData) }
    }
    const first = featureTwo.remoteDownload({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'file.txt' })
    await waitFor(() => releasePull !== undefined)
    const second = await featureTwo.remoteDownload({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'file.txt' })
    expect(denialCode(second)).toBe('resource-budget')
    releasePull!()
    expect((await first).ok).toBe(true)

    const controller = new AbortController()
    io.downloadNextHandler = async () => {
      await new Promise<void>(resolve => {
        controller.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return { offset: 0, done: false, bytes: io.downloadData }
    }
    const nextCallsBefore = io.downloadNextCalls.length
    const cancelledPromise = featureTwo.remoteDownload({
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      relativePath: 'file.txt',
      signal: controller.signal,
    })
    await waitFor(() => io.downloadNextCalls.length > nextCallsBefore)
    controller.abort()
    const cancelled = await cancelledPromise
    expect(denialCode(cancelled)).toBe('cancelled')
    expect(cancelled.ok).toBe(false)
  })
})

describe('ACC-FILES-008 remote preview', () => {
  function previewFixture(options: { limits?: FilesFeatureOptions['limits']; withFloat?: boolean; canOpen?: (resource: string, destination?: string) => boolean } = {}) {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    const auth = new FakeAuthorization()
    const io = new FakeRemoteIo()
    io.addFile('ok.txt', 'hello')
    io.addFile('edge.bin', new Uint8Array(REMOTE_FILES_LIMITS.previewBytes))
    io.addFile('big.bin', new Uint8Array(REMOTE_FILES_LIMITS.previewBytes + 1))
    const candidates = viewerCandidates(options.canOpen ?? (() => true), options.withFloat ?? true)
    const feature = featureWith({
      gate,
      remote: io,
      authorization: auth,
      viewerCandidates: candidates,
      newId: nextUuid,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      origin: undefined,
    })
    return { gate, auth, io, candidates, feature }
  }

  it('ACC-FILES-008 opens an opaque UUID resource, reuses the id for the same live key, renders content read-only and prechecks sidebar/float destinations through canOpen', async () => {
    const { feature, candidates, io } = previewFixture()
    const opened = must(await feature.openPreview({
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      relativePath: 'ok.txt',
    }))
    expect(opened.resource.startsWith('dsh-resource://mrfw-remote/')).toBe(true)
    expect(opened.resource).not.toContain(SESSION)
    expect(opened.resource).not.toContain(ENVIRONMENT)
    expect(opened.resource).not.toContain(ROOT)
    expect(opened.resource).not.toContain('ok.txt')
    expect(opened.resource).not.toContain(TOKEN)
    expect(opened.resource.slice('dsh-resource://mrfw-remote/'.length))
      .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
    expect(io.calls).toEqual([])

    const reused = must(await feature.openPreview({
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      relativePath: 'ok.txt',
    }))
    expect(reused.resource).toBe(opened.resource)
    expect(reused.reused).toBe(true)

    const content = must(await feature.readPreview(opened.resource))
    expect(new TextDecoder().decode(content.bytes)).toBe('hello')
    expect(content.kind).toBe('file')
    expect(content.size).toBe(5)
    expect(content.resource).toBe(opened.resource)

    const sidebar = must(await feature.previewDestination(opened.resource, 'sidebar'))
    expect(sidebar).toMatchObject({ resource: opened.resource, destination: 'sidebar', openable: true })
    const float = must(await feature.previewDestination(opened.resource, 'float'))
    expect(float).toMatchObject({ resource: opened.resource, destination: 'float', openable: true })
    expect(candidates.calls.some(call => call.input === opened.resource && call.destination === 'sidebar')).toBe(true)
    expect(candidates.calls.some(call => call.input === opened.resource && call.destination === 'float')).toBe(true)

    const remoteKeys = Object.keys(feature.remote)
    for (const forbidden of ['edit', 'write', 'watch', 'poll', 'diff', 'lsp', 'openInApp', 'openInApplication', 'save']) {
      expect(remoteKeys).not.toContain(forbidden)
    }
    expect('edit' in feature.remote).toBe(false)
    expect('write' in feature.remote).toBe(false)

    const noFloat = previewFixture({ withFloat: false })
    const resource2 = must(await noFloat.feature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'ok.txt' }))
    const floatMissing = await noFloat.feature.previewDestination(resource2.resource, 'float')
    expect(denialCode(floatMissing)).toBe('capability-missing')
    expect(noFloat.candidates.calls.some(call => call.destination === 'float')).toBe(false)
    const sidebarStill = must(await noFloat.feature.previewDestination(resource2.resource, 'sidebar'))
    expect(sidebarStill.openable).toBe(true)
  })

  it('ACC-FILES-008 rejects whole oversized files at 2 MiB with no truncation or surviving resource and accepts the exact boundary', async () => {
    const { feature, io } = previewFixture()
    const big = must(await feature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'big.bin' }))
    const oversized = await feature.readPreview(big.resource)
    expect(denialCode(oversized)).toBe('file-too-large')
    expect(oversized.ok).toBe(false)
    expect(io.readPaths.filter(path => path === 'big.bin')).toHaveLength(1)
    const after = await feature.readPreview(big.resource)
    expect(denialCode(after)).toBe('preview-expired')

    const edge = must(await feature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'edge.bin' }))
    const exact = must(await feature.readPreview(edge.resource))
    expect(exact.bytes.byteLength).toBe(REMOTE_FILES_LIMITS.previewBytes)
    expect(exact.size).toBe(REMOTE_FILES_LIMITS.previewBytes)
  })

  it('ACC-FILES-008 bounds live preview records, content viewers and in-flight reads, and uses injected preview limits', async () => {
    const { feature, io } = previewFixture({ limits: { previewResources: 8, previewContentViews: 2 } })
    const resources: string[] = []
    for (let index = 0; index < 8; index += 1) {
      io.addFile(`f${index}.txt`, `content-${index}`)
      const opened = must(await feature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: `f${index}.txt` }))
      resources.push(opened.resource)
    }
    const ninth = await feature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'f8.txt' })
    expect(denialCode(ninth)).toBe('resource-budget')

    expect((await feature.readPreview(resources[0]!)).ok).toBe(true)
    expect((await feature.readPreview(resources[1]!)).ok).toBe(true)
    const readCallsBefore = io.readPaths.length
    const thirdView = await feature.readPreview(resources[2]!)
    expect(denialCode(thirdView)).toBe('resource-budget')
    expect(io.readPaths.length).toBe(readCallsBefore)

    // Free a content view through disposal, then allow a new one.
    must(await feature.disposePreview(resources[0]!))
    expect((await feature.readPreview(resources[2]!)).ok).toBe(true)

    // The read-only preview read concurrency is bounded before I/O.
    const { feature: concurrentFeature, io: concurrentIo } = previewFixture({ limits: { previewReadConcurrent: 1 } })
    const pendingRelease: Array<() => void> = []
    concurrentIo.readImpl = async (_input) => {
      await new Promise<void>(resolve => { pendingRelease.push(resolve) })
      return {
        kind: 'file',
        size: 5,
        complete: true,
        bytes: new TextEncoder().encode('hello'),
      }
    }
    const one = must(await concurrentFeature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'ok.txt' }))
    const two = must(await concurrentFeature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'other.txt' }))
    const firstRead = concurrentFeature.readPreview(one.resource)
    await waitFor(() => pendingRelease.length === 1)
    const secondRead = await concurrentFeature.readPreview(two.resource)
    expect(denialCode(secondRead)).toBe('resource-budget')
    pendingRelease[0]!()
    expect((await firstRead).ok).toBe(true)
  })

  it('ACC-FILES-008 permanently expires resources on dispose, revoke, replacement/reopen and scope incarnation change without reviving old ids', async () => {
    const { feature, auth, gate } = previewFixture()
    const disposed = must(await feature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'ok.txt' }))
    must(await feature.disposePreview(disposed.resource))
    const expired = await feature.readPreview(disposed.resource)
    expect(denialCode(expired)).toBe('preview-expired')
    expect(expired.ok).toBe(false)
    const reopened = must(await feature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'ok.txt' }))
    expect(reopened.resource).not.toBe(disposed.resource)
    expect(denialCode(await feature.readPreview(disposed.resource))).toBe('preview-expired')
    expect((await feature.readPreview(reopened.resource)).ok).toBe(true)

    auth.revoked = true
    const revoked = await feature.readPreview(reopened.resource)
    expect(denialCode(revoked)).toBe('preview-expired')
    expect((await feature.readPreview(reopened.resource)).ok).toBe(false)
    auth.revoked = false

    const scopeOne = featureScope({ primaryRoot: gate.state.scope.primaryRoot, effectiveCwd: gate.state.scope.primaryRoot, incarnation: 'g1' })
    gate.setScope(scopeOne)
    const scoped = must(await feature.openPreview({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'ok.txt' }))
    gate.setScope(featureScope({ primaryRoot: gate.state.scope.primaryRoot, effectiveCwd: gate.state.scope.primaryRoot, incarnation: 'g2' }))
    const changed = await feature.readPreview(scoped.resource)
    expect(denialCode(changed)).toBe('preview-expired')
    expect((await feature.readPreview(scoped.resource)).ok).toBe(false)

    await feature.dispose()
    const afterDispose = await feature.readPreview(scoped.resource)
    expect(denialCode(afterDispose)).toBe('preview-expired')
  })
})

describe('ACC-FILES-009 remote row menu and path copy', () => {
  it('ACC-FILES-009 keeps remote row targets structured and copies only the server-advertised absolute prefix after a fresh remotes.list', async () => {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    const auth = new FakeAuthorization()
    const feature = featureWith({ gate, authorization: auth, origin: undefined })
    const ref = {
      sessionId: SESSION,
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      authorization: TOKEN,
      relativePath: 'dir/file.txt',
      rowKind: 'file' as const,
    }
    const target = must(await feature.remoteRowMenuTarget(ref))
    expect(target).toEqual({ kind: 'mrfw-remote-file', value: ref })
    expect(Object.keys(target.value).sort()).toEqual(['authorization', 'environmentId', 'relativePath', 'rootId', 'rowKind', 'sessionId'])
    expect('path' in target.value).toBe(false)
    expect('absolutePath' in target.value).toBe(false)

    const copied = must(await feature.copyRemotePath(target))
    expect(copied).toBe('/srv/root/dir/file.txt')
    expect(auth.listCalls).toBe(1)
    const admitted = gate.state.admissions.length
    expect(admitted).toBeGreaterThanOrEqual(2)

    auth.path = '/srv/other'
    auth.remotesEndpoint = {
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      path: '/srv/other',
      state: 'registered',
      actions: ['read'],
      browseAuthorization: TOKEN,
    }
    const copiedAgain = must(await feature.copyRemotePath(target))
    expect(copiedAgain).toBe('/srv/other/dir/file.txt')
    expect(auth.listCalls).toBe(2)

    const traversal = await feature.copyRemotePath({ ...ref, relativePath: '../escape' })
    expect(denialCode(traversal)).toBe('invalid-request')
    expect(auth.listCalls).toBe(2)

    const absoluteRelative = await feature.copyRemotePath({ ...ref, relativePath: '/abs/file' })
    expect(denialCode(absoluteRelative)).toBe('invalid-request')

    auth.remotesEndpoint = {
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      path: 'relative/root',
      state: 'registered',
      actions: ['read'],
      browseAuthorization: TOKEN,
    }
    const nonAbsolute = await feature.copyRemotePath(target)
    expect(denialCode(nonAbsolute)).toBe('invalid-listing')

    auth.remotesEndpoint = {
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      path: '/srv/root',
      state: 'withheld',
      actions: ['read'],
      browseAuthorization: TOKEN,
    }
    const withheld = await feature.copyRemotePath(target)
    expect(denialCode(withheld)).toBe('root-unregistered')

    auth.remotesEndpoint = {
      environmentId: ENVIRONMENT,
      rootId: ROOT,
      path: '/srv/root',
      state: 'registered',
      actions: ['read'],
      browseAuthorization: 'd'.repeat(64),
    }
    const staleGrant = await feature.copyRemotePath(target)
    expect(denialCode(staleGrant)).toBe('binding-changed')

    const noMenuFeature = featureWith({
      gate,
      authorization: new FakeAuthorization(),
      remote: undefined,
      origin: undefined,
    })
    // The read-only target still exists, but without a remotes.list port the action is capability-missing.
    const bareAuth = new FakeAuthorization()
    bareAuth.listRemotes = undefined
    const missingPort = featureWith({ gate, authorization: bareAuth, origin: undefined })
    const missing = await missingPort.copyRemotePath(target)
    expect(denialCode(missing)).toBe('capability-missing')
    expect('menu' in noMenuFeature).toBe(false)
  })
})

describe('ACC-FILES-010 remote feature boundary', () => {
  it('ACC-FILES-010 rejects raw remote paths and client-supplied authorization, primaryRoot, hostKey and pin fields before any remote IO', async () => {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base }))
    const auth = new FakeAuthorization()
    const io = new FakeRemoteIo()
    const feature = featureWith({ gate, remote: io, authorization: auth, origin: undefined })
    const callsBefore = auth.calls.length
    const badInputs: Array<Record<string, unknown>> = [
      { environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '/srv/root/secret', authorization: TOKEN },
      { environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'secret', authorization: TOKEN, hostKey: 'forged' },
      { environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'secret', authorization: TOKEN, pin: 'x' },
      { environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'secret', authorization: TOKEN, primaryRoot: '/p' },
      { environmentId: ENVIRONMENT, rootId: ROOT, relativePath: 'secret', authorization: 'forged' },
      { environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '../secret', authorization: TOKEN },
    ]
    for (const raw of badInputs) {
      const result = await feature.remoteList(raw as never)
      expect(denialCode(result)).toBe('invalid-request')
      if (!result.ok) {
        expect(result.error.message).not.toContain('/srv/root/secret')
        expect(result.error.message).not.toContain('forged')
      }
    }
    expect(io.calls).toEqual([])
    expect(auth.calls.length).toBe(callsBefore)
  })
})

describe('ACC-FILES-011 local withheld boundary', () => {
  function withheldFixture() {
    const base = tempBase()
    const primary = makeDir(join(base, 'primary'))
    const withheldPath = makeDir(join(base, 'withheld'))
    const active = makeDir(join(base, 'active'))
    makeDir(join(withheldPath, 'secret'))
    write(join(withheldPath, 'secret', 'hidden.txt'), 'topsecret')
    write(join(primary, 'primary.txt'), 'primary')
    write(join(active, 'live.txt'), 'live')
    write(join(active, 'base.txt'), 'base')
    symlinkSync(withheldPath, join(active, 'link'), 'dir')
    const linkedPrimary = join(base, 'linked-primary')
    symlinkSync(withheldPath, linkedPrimary, 'dir')
    const specs = rootSpecs({ active, withheld: withheldPath })
    const makeGate = (primaryRoot = primary) => createTestFeatureGate(featureScope({
      primaryRoot,
      effectiveCwd: primaryRoot,
      ...specs,
    }))
    return { base, primary, withheldPath, active, linkedPrimary, specs, makeGate }
  }

  it('ACC-FILES-011 rejects withheld paths for requested spelling and canonical targets across stat, read, readBytes, readAll, readRelated, list, changes and search at every operation', async () => {
    const fx = withheldFixture()
    const gate = fx.makeGate()
    const port = new NodeLocalPort()
    const feature = featureWith({ gate, local: port, viewerCandidates: viewerCandidates(), origin: undefined })
    const withheldFile = join(fx.withheldPath, 'secret', 'hidden.txt')
    const activeRoot = { kind: 'additional' as const, rootId: 'active' }
    const withheldRoot = { kind: 'additional' as const, rootId: 'withheld' }

    // Requested spelling under a registered-but-withheld root (lexical) rejects before I/O.
    const statSpelling = await feature.stat({ sessionId: SESSION, root: 'primary', absolutePath: withheldFile })
    expect(denialCode(statSpelling)).toBe('path-withheld')
    const readSpelling = await feature.read({ sessionId: SESSION, root: activeRoot, absolutePath: withheldFile })
    expect(denialCode(readSpelling)).toBe('path-withheld')
    expect(port.calls.filter(call => call.startsWith('stat:') || call.startsWith('read:'))).toEqual([])

    // A withheld additional root cannot resolve at all.
    const withheldRootRead = await feature.read({ sessionId: SESSION, root: withheldRoot, relativePath: 'secret/hidden.txt' })
    expect(denialCode(withheldRootRead)).toBe('path-withheld')

    // A bypass spelling (symlink inside authorized root) resolves into W and is refused via canonicalization.
    const secretRel = ['link', 'secret', 'hidden.txt']
    for (const result of [
      await feature.stat({ sessionId: SESSION, root: activeRoot, components: secretRel }),
      await feature.read({ sessionId: SESSION, root: activeRoot, components: secretRel }),
      await feature.readBytes({ sessionId: SESSION, root: activeRoot, components: secretRel }),
      await feature.readAll({ sessionId: SESSION, root: activeRoot, components: secretRel }),
    ]) {
      expect(denialCode(result)).toBe('path-withheld')
    }
    const related = await feature.readRelated({
      sessionId: SESSION,
      root: activeRoot,
      components: ['base.txt'],
      relatedPath: 'link/secret/hidden.txt',
    })
    expect(denialCode(related)).toBe('path-withheld')
    const traversalRelated = await feature.readRelated({
      sessionId: SESSION,
      root: activeRoot,
      components: ['base.txt'],
      relatedPath: '../withheld/secret/hidden.txt',
    })
    expect(denialCode(traversalRelated)).toBe('path-withheld')
    const baseFileEscape = await feature.readBytes({
      sessionId: SESSION,
      root: activeRoot,
      path: '../withheld/secret/hidden.txt',
      baseFile: 'base.txt',
    })
    expect(denialCode(baseFileEscape)).toBe('path-withheld')
    const baseFileRead = await feature.readBytes({
      sessionId: SESSION,
      root: activeRoot,
      path: 'base.txt',
      baseFile: 'base.txt',
    })
    expect(denialCode(baseFileRead)).toBe('ok')

    const listAlias = await feature.list({ sessionId: SESSION, root: activeRoot, components: ['link'] })
    expect(denialCode(listAlias)).toBe('path-withheld')
    const listSpelling = await feature.list({ sessionId: SESSION, root: activeRoot, absolutePath: fx.withheldPath })
    expect(denialCode(listSpelling)).toBe('path-withheld')

    const watchAlias = await feature.changes({ sessionId: SESSION, root: activeRoot, components: ['link'] })
    expect(denialCode(watchAlias)).toBe('path-withheld')
    expect(port.watches.size).toBe(0)

    const searchAlias = await feature.search({ sessionId: SESSION, root: activeRoot, components: ['link'], query: 'hidden' })
    expect(denialCode(searchAlias)).toBe('path-withheld')

    const searchPrimary = await feature.search({ sessionId: SESSION, root: 'primary', query: 'hidden' })
    expect(searchPrimary.ok).toBe(true)

    expect(port.calls.filter(call => call.startsWith('stat:') && call.includes('withheld'))).toEqual([])
    expect(port.calls.filter(call => call.startsWith('read:') && call.includes('withheld'))).toEqual([])
    expect(port.calls.filter(call => call.startsWith('search:') && call.includes('withheld'))).toEqual([])

    // Primary canonical search root inside withheld is refused even when the lexical spelling is not.
    const linkedGate = fx.makeGate(fx.linkedPrimary)
    const linkedFeature = featureWith({ gate: linkedGate, local: new NodeLocalPort(), origin: undefined })
    const linkedSearch = await linkedFeature.search({ sessionId: SESSION, root: 'primary', query: 'hidden' })
    expect(denialCode(linkedSearch)).toBe('path-withheld')
  })

  it('ACC-FILES-011 allows an authorized additional root while the primary root resolves into a withheld registration and rechecks on every call', async () => {
    const fx = withheldFixture()
    const gate = fx.makeGate(fx.linkedPrimary)
    const port = new NodeLocalPort()
    const feature = featureWith({ gate, local: port, viewerCandidates: viewerCandidates(), origin: undefined })
    const activeRoot = { kind: 'additional' as const, rootId: 'active' }

    const listing = must(await feature.list({ sessionId: SESSION, root: activeRoot }))
    expect(listing.entries.map(entry => entry.name)).toContain('live.txt')
    const live = must(await feature.read({ sessionId: SESSION, root: activeRoot, relativePath: 'live.txt' }))
    expect(live.text).toBe('live')
    const searched = must(await feature.search({ sessionId: SESSION, root: activeRoot, query: 'live' }))
    expect(searched.matches.some(match => match.path === 'live.txt')).toBe(true)
    const opened = must(await feature.openTarget({ sessionId: SESSION, root: activeRoot, relativePath: 'live.txt' }))
    expect(opened.canOpen).toBe(true)

    // Every operation re-checks the boundary: once A is withheld the same cached input is refused.
    const revokedSpecs: FeatureRootSpec[] = [
      { id: 'active', path: fx.active, state: 'withheld', access: 'read-write', effective: 'read-write', incarnation: 'inc-active-1' },
      { id: 'withheld', path: fx.withheldPath, state: 'withheld', access: 'read-write', incarnation: 'inc-withheld' },
    ]
    gate.setScope(featureScope({
      primaryRoot: fx.linkedPrimary,
      effectiveCwd: fx.linkedPrimary,
      roots: [],
      registered: revokedSpecs,
    }))
    port.calls.length = 0
    const afterRevoke = await feature.read({ sessionId: SESSION, root: activeRoot, relativePath: 'live.txt' })
    expect(denialCode(afterRevoke)).toBe('path-withheld')
    expect(port.calls.filter(call => call.startsWith('read:'))).toEqual([])
    const listAfterRevoke = await feature.list({ sessionId: SESSION, root: activeRoot })
    expect(denialCode(listAfterRevoke)).toBe('path-withheld')
    expect(port.calls.filter(call => call.startsWith('list:'))).toEqual([])
  })
})

describe('ACC-FILES-012 local tree interaction and restoration', () => {
  it('ACC-FILES-012 lazily expands trees, watches only the selected root, drops stale/old frames on root switch and restores the primary root without mutating grants', async () => {
    const base = tempBase()
    const primary = makeDir(join(base, 'primary'))
    const active = makeDir(join(base, 'active'))
    const second = makeDir(join(base, 'second'))
    makeDir(join(primary, 'nested'))
    write(join(primary, 'nested', 'p.txt'), 'primary')
    makeDir(join(active, 'nested'))
    write(join(active, 'nested', 'a.txt'), 'active')
    write(join(second, 'b.txt'), 'second')
    const specs = rootSpecs({ active, extra: { second } })
    const scope = featureScope({
      primaryRoot: primary,
      effectiveCwd: primary,
      revision: '3',
      ...specs,
    })
    const gate = createTestFeatureGate(scope)
    const port = new NodeLocalPort()
    const viewer = viewerCandidates()
    const feature = featureWith({ gate, local: port, viewerCandidates: viewer, origin: undefined })
    const pane = { sessionId: SESSION, paneId: 'pane-1', tabId: 'tab-1' }
    const activeRoot = { kind: 'additional' as const, rootId: 'active' }
    const primaryState = must(await feature.selectRoot({ ...pane, root: 'primary' }))
    expect(primaryState.root).toBe('primary')
    expect(primaryState.expanded).toEqual([])
    expect(port.calls.filter(call => call.startsWith('list:'))).toHaveLength(0)

    must(await feature.expand({ ...pane, components: ['nested'] }))
    const expandedState = must(feature.treeState(pane))
    expect(expandedState.expanded).toEqual(['nested'])
    expect(expandedState.entries.nested?.map(entry => entry.name)).toEqual(['p.txt'])
    expect(port.calls.filter(call => call.startsWith('list:'))).toHaveLength(1)

    must(await feature.selectRoot({ ...pane, root: activeRoot }))
    const frames: LocalWatchFrame[] = []
    const subscription = must(await feature.watch({ ...pane, root: activeRoot, components: [] }, frame => { frames.push(frame) }))
    expect(port.watches.size).toBe(1)
    const activeWatch = port.watches.values().next().value!
    const oldListener = [...activeWatch.listeners][0]!
    port.emit({ kind: 'change', relativePath: 'nested/a.txt' })
    await waitFor(() => frames.length === 1)
    expect(frames[0]?.relativePath).toBe('nested/a.txt')

    // Switch root: the old subscription is disposed, and a late frame from the old root is dropped.
    must(await feature.selectRoot({ ...pane, root: 'primary' }))
    expect(port.watches.size).toBe(0)
    expect(activeWatch.disposed).toBe(true)
    oldListener({ kind: 'change', relativePath: 'nested/a.txt' })
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(frames).toHaveLength(1)

    // Stale expand after root switch is dropped and cannot pollute the new tree.
    must(await feature.selectRoot({ ...pane, root: activeRoot }))
    const release = Promise.withResolvers<void>()
    port.beforeList = async () => { await release.promise }
    const pendingExpand = feature.expand({ ...pane, components: ['nested'] })
    await waitFor(() => !!port.beforeList)
    must(await feature.selectRoot({ ...pane, root: 'primary' }))
    release.resolve()
    const stale = await pendingExpand
    expect(denialCode(stale)).toBe('session-stale')
    const restored = must(feature.treeState(pane))
    expect(restored.root).toBe('primary')
    expect(restored.expanded).toEqual([])
    expect(restored.entries['nested']).toBeUndefined()

    // Native primary semantics are restored: open target from primary root.
    const openPrimary = must(await feature.openTarget({ sessionId: SESSION, root: 'primary', relativePath: 'nested/p.txt' }))
    expect(openPrimary.path).toBe(join(primary, 'nested', 'p.txt'))
    // Root switching never mutates the grant/revision projection.
    expect(gate.state.scope.revision).toBe(scope.revision)
    expect(gate.state.scope.roots).toEqual(scope.roots)

    // Watch frames revalidate gate/scope: after a scope incarnation change they are dropped.
    const before = frames.length
    await subscription.dispose()
    must(await feature.selectRoot({ ...pane, root: activeRoot }))
    const secondFrames: LocalWatchFrame[] = []
    must(await feature.watch({ ...pane, root: activeRoot, components: [] }, frame => { secondFrames.push(frame) }))
    gate.setScope(featureScope({
      primaryRoot: primary,
      effectiveCwd: primary,
      revision: '3',
      incarnation: 'incarnation-2',
      ...specs,
    }))
    port.emit({ kind: 'change', relativePath: 'x' })
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(secondFrames).toHaveLength(0)
    expect(frames.length).toBe(before)
  })

  it('ACC-FILES-012 drops a late local result when the gate incarnation changes between admissions and checks both ordered admissions', async () => {
    const base = tempBase()
    const primary = makeDir(join(base, 'primary'))
    write(join(primary, 'a.txt'), 'a')
    const events: string[] = []
    const scope = featureScope({ primaryRoot: primary, effectiveCwd: primary, incarnation: 'g1' })
    const gate = createTestFeatureGate(scope)
    gate.state.onAdmit = () => { events.push('gate') }
    const port = new NodeLocalPort(events)
    const feature = featureWith({ gate, local: port, origin: undefined })
    const release = Promise.withResolvers<void>()
    port.beforeList = async () => { await release.promise }
    const pending = feature.list({ sessionId: SESSION, root: 'primary', components: [] })
    await waitFor(() => gate.state.admissions.length === 1 && events.includes('local:list:' + primary))
    gate.setScope(featureScope({ primaryRoot: primary, effectiveCwd: primary, incarnation: 'g2' }))
    release.resolve()
    const result = await pending
    expect(denialCode(result)).toBe('session-stale')
    expect(result.ok).toBe(false)
    expect(gate.state.admissions).toHaveLength(2)
    const firstGate = events.indexOf('gate')
    const io = events.findIndex(event => event.startsWith('local:list:'))
    const secondGate = events.lastIndexOf('gate')
    expect(firstGate).toBeLessThan(io)
    expect(io).toBeLessThan(secondGate)
  })
})

describe('ACC-FILES-013 host capability absence', () => {
  it('ACC-FILES-013 reports capability-missing for absent viewer, local/remote ports and menu seats instead of fabricating controls', async () => {
    const base = tempBase()
    const primary = makeDir(join(base, 'primary'))
    write(join(primary, 'a.txt'), 'a')
    const gate = createTestFeatureGate(featureScope({ primaryRoot: primary, effectiveCwd: primary }))
    const noViewer = featureWith({ gate, local: new NodeLocalPort(), origin: undefined })
    const openDenied = await noViewer.openTarget({ sessionId: SESSION, root: 'primary', relativePath: 'a.txt' })
    expect(denialCode(openDenied)).toBe('capability-missing')

    const noLocal = featureWith({ gate, origin: undefined })
    const listDenied = await noLocal.list({ sessionId: SESSION, root: 'primary' })
    expect(denialCode(listDenied)).toBe('capability-missing')
    const statDenied = await noLocal.stat({ sessionId: SESSION, root: 'primary', relativePath: 'a.txt' })
    expect(denialCode(statDenied)).toBe('capability-missing')
    const rootStillNative = must(await noLocal.selectRoot({ sessionId: SESSION, paneId: 'p', tabId: 't', root: 'primary' }))
    expect(rootStillNative.root).toBe('primary')
    const expandDenied = await noLocal.expand({ sessionId: SESSION, paneId: 'p', tabId: 't', components: [] })
    expect(denialCode(expandDenied)).toBe('capability-missing')

    const noRemote = featureWith({ gate, origin: undefined })
    const remoteDenied = await noRemote.remoteList({ environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '' })
    expect(denialCode(remoteDenied)).toBe('provider-unavailable')

    const complete = featureWith({
      gate,
      local: new NodeLocalPort(),
      viewerCandidates: viewerCandidates(),
      origin: undefined,
    })
    const works = must(await complete.openTarget({ sessionId: SESSION, root: 'primary', relativePath: 'a.txt' }))
    expect(works.canOpen).toBe(true)
  })
})

describe('ACC-FILES-014 remote failure classification and late results', () => {
  function remoteFixture(events: string[] = []) {
    const base = tempBase()
    const gate = createTestFeatureGate(featureScope({ primaryRoot: base, effectiveCwd: base, incarnation: 'g1' }))
    const auth = new FakeAuthorization(events)
    const io = new FakeRemoteIo(events)
    io.addDir('', [{ name: 'a.ts', type: 'file' }])
    const feature = featureWith({ gate, remote: io, authorization: auth, origin: undefined })
    return { base, gate, auth, io, feature }
  }

  it('ACC-FILES-014 terminates on authorization errors, keeps permission/connection/timeout/cancel/invalid-listing errors nonterminal, and never passes raw SSH text', async () => {
    const { auth, io, feature } = remoteFixture()
    const input = { sessionId: SESSION, environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '' }

    auth.revoked = true
    const revoked = await feature.remoteList(input)
    expect(denialCode(revoked)).toBe('root-unregistered')
    expect(classifyFilesError(denialCode(revoked))).toBe('terminal')
    expect(io.calls).toEqual([])
    auth.revoked = false

    io.listImpl = async () => fail('permission-denied', 'sftp: Permission denied (publickey) /srv/root')
    const rowError = await feature.remoteList(input)
    expect(denialCode(rowError)).toBe('permission-denied')
    expect(classifyFilesError(denialCode(rowError))).toBe('nonterminal')
    if (!rowError.ok) {
      expect(rowError.error.message).toBe('the remote denied access to this path')
      expect(rowError.error.message).not.toContain('publickey')
      expect(rowError.error.message).not.toContain('/srv/root')
    }

    io.listImpl = async () => { throw new Error('ssh: connect to host private.example failed: Connection refused') }
    const connection = await feature.remoteList(input)
    expect(denialCode(connection)).toBe('connection-failed')
    expect(classifyFilesError(denialCode(connection))).toBe('nonterminal')
    if (!connection.ok) expect(connection.error.message).not.toContain('private.example')

    io.listImpl = async () => ({ entries: [{ name: 'a.ts', type: 'file' }], truncated: false, ssh: 'raw' })
    const invalid = await feature.remoteList(input)
    expect(denialCode(invalid)).toBe('invalid-listing')
    expect(classifyFilesError(denialCode(invalid))).toBe('nonterminal')

    io.listImpl = undefined
    const controller = new AbortController()
    controller.abort()
    const cancelled = await feature.remoteList({ ...input, budget: { signal: controller.signal, deadlineMonoMs: performance.now() + 1_000 } })
    expect(denialCode(cancelled)).toBe('cancelled')
    expect(classifyFilesError(denialCode(cancelled))).toBe('nonterminal')

    const expiredBudget = await feature.remoteList({
      ...input,
      budget: { signal: new AbortController().signal, deadlineMonoMs: performance.now() - 1 },
    })
    expect(denialCode(expiredBudget)).toBe('timeout')
    expect(classifyFilesError(denialCode(expiredBudget))).toBe('nonterminal')

    // The tree/provider is still usable after nonterminal failures.
    expect((await feature.remoteList(input)).ok).toBe(true)
  })

  it('ACC-FILES-014 drops late remote results after scope incarnation or grant changes between the two ordered admissions', async () => {
    const events: string[] = []
    const { gate, auth, io, feature } = remoteFixture(events)
    const input = { sessionId: SESSION, environmentId: ENVIRONMENT, rootId: ROOT, relativePath: '' }
    gate.state.onAdmit = (request, call) => { events.push(`gate:${call}:${request.operation}`) }
    const release = Promise.withResolvers<void>()
    io.beforeList = async () => { await release.promise }
    const pending = feature.remoteList(input)
    await waitFor(() => gate.state.admissions.length === 1 && events.includes('io:list:'))
    gate.setScope(featureScope({ primaryRoot: gate.state.scope.primaryRoot, effectiveCwd: gate.state.scope.primaryRoot, incarnation: 'g2' }))
    release.resolve()
    const dropped = await pending
    expect(dropped.ok).toBe(false)
    expect(denialCode(dropped)).toBe('root-identity-changed')
    expect(classifyFilesError(denialCode(dropped))).toBe('terminal')
    expect(gate.state.admissions).toHaveLength(2)
    const gateAdmits = events.filter(event => event.startsWith('gate:'))
    expect(gateAdmits).toHaveLength(2)
    expect(events.indexOf(gateAdmits[0]!)).toBeLessThan(events.indexOf('io:list:'))
    expect(events.indexOf('io:list:')).toBeLessThan(events.lastIndexOf(gateAdmits[1]!))

    gate.setScope(featureScope({ primaryRoot: gate.state.scope.primaryRoot, effectiveCwd: gate.state.scope.primaryRoot, incarnation: 'g3' }))
    io.beforeList = undefined
    io.listImpl = undefined
    const secondRelease = Promise.withResolvers<void>()
    io.listImpl = async () => {
      await secondRelease.promise
      return { entries: [{ name: 'a.ts', type: 'file' }], truncated: false }
    }
    const authBefore = auth.calls.length
    const ioBefore = io.calls.length
    const pendingGrant = feature.remoteList(input)
    await waitFor(() => auth.calls.length > authBefore && io.calls.length > ioBefore)
    auth.token = 'e'.repeat(64)
    secondRelease.resolve()
    const droppedGrant = await pendingGrant
    expect(droppedGrant.ok).toBe(false)
    expect(denialCode(droppedGrant)).toBe('binding-changed')
    expect(classifyFilesError(denialCode(droppedGrant))).toBe('terminal')
  })
})
