/** POSIX fixture for Remote Files grants and service disposal. The transport
 * is in memory. The settings switch is exercised separately. */
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFixtureWorkspace, type FixtureWorkspace } from '../support/temp-workspace.ts'
import { mountRemoteTools, registerRemote, type RemoteToolsWorld } from '../support/remote-tools.ts'
import { RemoteFilesService, type RemoteFilesManager } from '../../src/remote/files-service.ts'
import { type RemoteFilesError, REMOTE_FILES_LIMITS, REMOTE_FILES_DOWNLOAD_LIMITS } from '../../src/remote/files-contract.ts'
import { fakeManifest } from '../support/fake-remote.ts'
import { parseDeploymentManifest, type DeploymentManifest } from '../../src/remote/manifest.ts'
import type { SftpEnvironment } from '../../src/remote/ssh-environment.ts'
import type { SftpClient } from '../../src/remote/sftp.ts'

let fixture: FixtureWorkspace
let world: RemoteToolsWorld | undefined
let service: RemoteFilesService | undefined
let release: (() => void) | undefined

/** An owned-channel counter wrapping the fixture manager's fake remotes. */
class FilesManager implements RemoteFilesManager {
  opens = 0
  disposals = 0
  live = true
  constructor(private readonly world: RemoteToolsWorld) {}
  get deployment(): DeploymentManifest { return this.world.manager.deployment }
  async openFilesSftp(environmentId: string, signal: AbortSignal, _expectedDigest: string): Promise<SftpEnvironment & { live(): boolean }> {
    this.opens++
    const remote = this.world.remotes.get(environmentId)
    if (remote === undefined) throw new Error(`no fake remote "${environmentId}"`)
    signal.throwIfAborted()
    return {
      environmentId, generation: remote.generation, client: remote.client(),
      version: { version: 3, extensions: {} },
      live: () => this.live,
      dispose: async () => { this.disposals++ },
    }
  }
}

let manager: FilesManager
let previewOn = false

async function mount(options: Parameters<typeof mountRemoteTools>[1] & { preview?: boolean } = {}): Promise<void> {
  const { preview, ...rest } = options
  previewOn = preview === true
  world = await mountRemoteTools(fixture, { withPanel: true, deviceListing: true, ...(preview === true ? { devicePreview: true } : {}), ...rest })
  manager = new FilesManager(world)
  service = new RemoteFilesService(world.stack.registry, manager, world.ctx.logger, () => previewOn)
  release = world.stack.registry.setRemoteFilesService(service)
}

/** The endpoint view row for the device binding, or undefined. */
async function endpointView(): Promise<{
  browseAuthorization?: string; preview?: string; search?: string; download?: string
} | undefined> {
  const view = await world!.panel('remotes', { sessionId: world!.session.id })
  const endpoints = (view.value as { endpoints: { rootId: string }[] }).endpoints
  return endpoints.find(entry => entry.rootId === 'out') as never
}

async function authorization(): Promise<string> {
  return (await endpointView())!.browseAuthorization!
}

const request = (over: Record<string, unknown> = {}) => ({
  sessionId: world!.session.id as string, environmentId: 'device', rootId: 'out',
  relativePath: '', authorization: '', ...over,
})
const readRequest = (over: Record<string, unknown> = {}) => request({ relativePath: 'a.txt', ...over })
const searchRequest = (over: Record<string, unknown> = {}) => ({
  sessionId: world!.session.id as string, environmentId: 'device', rootId: 'out',
  authorization: '', query: 'x', excludedPaths: [] as string[], includeHidden: true, respectGitignore: false,
  ...over,
})
const dlRequest = (over: Record<string, unknown> = {}) => readRequest(over)
const next = (req: Record<string, unknown>, transferId: string, offset: number) =>
  service!.downloadNext({ ...req, transferId, offset } as never)

beforeEach(() => { fixture = createFixtureWorkspace('remote-files-lifecycle-d9') })
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  release?.(); release = undefined
  await service?.dispose(); service = undefined
  await world?.dispose(); world = undefined
  fixture.dispose()
})

// These integration cases need an active SSH control plane (ADR-0030).
describe.skipIf(process.platform === 'win32')('remote-files lifecycle D9', () => {
  describe('ACC-REMOTE-017: the four binding assertions are independent', () => {
    // Listing and read are prerequisites. Exercise every legal combination
    // of the three extra assertions with the common transport gate enabled.
    it.each([0, 1, 2, 3, 4, 5, 6, 7])('checks preview=1, search=2 and download=4 for mask %i', async mask => {
      const preview = Boolean(mask & 1)
      const search = Boolean(mask & 2)
      const download = Boolean(mask & 4)
      const bytes = 'alpha-bytes'
      await mount({
        preview: true, devicePreview: preview, deviceSearch: search, deviceDownload: download,
        seed: { device: { '/srv/root/a.txt': bytes } },
      })
      await registerRemote(world!, 'device', 'out')
      const view = (await endpointView())!
      expect(view.preview).toBe(preview ? 'sftp-binary-v1' : undefined)
      expect(view.search).toBe(search ? 'sftp-search-v1' : undefined)
      expect(view.download).toBe(download ? 'sftp-download-v1' : undefined)
      const auth = { authorization: view.browseAuthorization! }
      expect(auth.authorization).toMatch(/^[0-9a-f]{64}$/)
      const refuse = async (run: () => Promise<unknown>, code: string) => {
        const before = manager.opens
        await expect(run()).rejects.toMatchObject({ code })
        expect(manager.opens).toBe(before)
      }
      const read = () => service!.read(readRequest(auth) as never)
      const find = () => service!.search(searchRequest({ ...auth, query: 'a.txt' }) as never)
      const req = dlRequest(auth)
      const start = () => service!.downloadStart(req as never)
      if (preview) expect(Buffer.from((await read()).bytes).toString()).toBe(bytes)
      else await refuse(read, 'preview-not-authorized')
      if (search) expect((await find()).matches.map(match => match.path)).toContain('a.txt')
      else await refuse(find, 'search-not-authorized')
      if (download) {
        const { transferId, size } = await start()
        expect(size).toBe(bytes.length)
        expect(Buffer.from((await next(req, transferId, 0)).bytes).toString()).toBe(bytes)
        await expect(next(req, transferId, size)).resolves.toMatchObject({
          done: true, sha256: createHash('sha256').update(bytes).digest('hex'),
        })
      } else await refuse(start, 'download-not-authorized')
      const listing = await service!.list(request(auth) as never)
      expect(listing.entries.map(entry => entry.name)).toContain('a.txt')
      expect(manager.opens).toBe(1 + Number(preview) + Number(search) + Number(download))
      expect(manager.disposals).toBe(manager.opens)
    })

    it.each(['directoryListing', 'filePreview', 'fileSearch', 'fileDownload'])('rejects %s without its prerequisites', field => {
      const manifest = fakeManifest({ primary: fixture.workspace, deviceListing: true })
      const binding = manifest.bindings.find(row => row.environmentId === 'device')!
      const parse = () => parseDeploymentManifest(JSON.stringify(manifest), '/fixture.json')
      Object.assign(binding, { [field]: 'stable-path' })
      expect(parse).not.toThrow()
      if (field === 'directoryListing') Object.assign(binding, { actions: ['write'] })
      else Reflect.deleteProperty(binding, 'directoryListing')
      expect(parse).toThrow(expect.objectContaining({ code: 'invalid-manifest' }))
    })

    it('keeps the grant after inline failures and rejects its old token after re-registration', async () => {
      await mount({ preview: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
      await registerRemote(world!, 'device', 'out')
      const token = await authorization()
      // Inline request failures: a missing directory and a missing file both
      // fail their own operation with the fixed vocabulary — nothing else.
      await expect(service!.list(request({ authorization: token, relativePath: 'missing' }) as never))
        .rejects.toMatchObject({ code: 'directory-not-found' })
      await expect(service!.read(readRequest({ authorization: token, relativePath: 'missing.txt' }) as never))
        .rejects.toMatchObject({ code: 'file-not-found' })
      // Check host metadata and successful requests with the same token.
      const after = await endpointView()
      expect(after!.browseAuthorization).toBe(token)
      expect(after).toMatchObject({ preview: 'sftp-binary-v1' })
      expect(service!.supports('device', world!.stack.registry.remoteManifest!.bindings.find(
        binding => binding.environmentId === 'device' && binding.rootId === 'out')!)).toBe(true)
      const listing = await service!.list(request({ authorization: token }) as never)
      expect(listing.entries.map(entry => entry.name)).toContain('a.txt')
      const content = await service!.read(readRequest({ authorization: token }) as never)
      expect(Buffer.from(content.bytes).toString()).toBe('alpha-bytes')
      await world!.stack.registry.removeRemote(world!.session.header.cwd!, { environmentId: 'device', rootId: 'out' })
      await registerRemote(world!, 'device', 'out')
      const fresh = await authorization()
      expect(fresh).not.toBe(token)
      const opens = manager.opens
      await expect(service!.list(request({ authorization: token }) as never)).rejects.toMatchObject({ code: 'binding-changed' })
      expect(manager.opens).toBe(opens)
      await expect(service!.list(request({ authorization: fresh }) as never)).resolves.toHaveProperty('entries')
    })
  })

  describe('RemoteFilesService disposal and replacement with an unchanged registry', () => {
    it('dispose aborts an in-flight listing as provider-unavailable and refuses new work', async () => {
      await mount({ preview: true, deviceSearch: true, deviceDownload: true, seed: { device: { '/srv/root/x.txt': 'x' } } })
      world!.remotes.get('device')!.hangReaddir = true
      await registerRemote(world!, 'device', 'out')
      const view = await endpointView()
      expect(view).toMatchObject({ preview: 'sftp-binary-v1', search: 'sftp-search-v1', download: 'sftp-download-v1' })
      const token = await authorization()
      const pending = service!.list(request({ authorization: token }) as never)
      await vi.waitFor(() => expect(world!.remotes.get('device')!.sftpCalls).toContain('readdir /srv/root'))
      const disposing = service!.dispose()
      await expect(pending).rejects.toMatchObject({ code: 'provider-unavailable' })
      await disposing
      expect(manager.opens).toBe(1)
      expect(manager.disposals).toBe(1)
      // No listing published, and every new call is refused before any I/O.
      await expect(service!.list(request({ authorization: token }) as never))
        .rejects.toMatchObject({ code: 'provider-unavailable' })
      await expect(service!.read(readRequest({ authorization: token }) as never))
        .rejects.toMatchObject({ code: 'provider-unavailable' })
      await expect(service!.search(searchRequest({ authorization: token }) as never))
        .rejects.toMatchObject({ code: 'provider-unavailable' })
      await expect(service!.downloadStart(dlRequest({ authorization: token }) as never))
        .rejects.toMatchObject({ code: 'provider-unavailable' })
      expect(manager.opens).toBe(1)
      const binding = world!.stack.registry.remoteManifest!.bindings.find(
        entry => entry.environmentId === 'device' && entry.rootId === 'out')!
      expect(service!.supports('device', binding)).toBe(false)
      expect(service!.supportsPreview('device', binding)).toBe(false)
      expect(service!.supportsSearch('device', binding)).toBe(false)
      expect(service!.supportsDownload('device', binding)).toBe(false)
    })

    it('dispose aborts a parked authorization lease as provider-unavailable', async () => {
      await mount({ seed: { device: { '/srv/root/x.txt': 'x' } } })
      await registerRemote(world!, 'device', 'out')
      const token = await authorization()
      const identity = { sessionId: world!.session.id, environmentId: 'device', rootId: 'out', authorization: token }
      const timers = vi.spyOn(globalThis, 'setTimeout')
      const lease = service!.waitForAuthorizationChange(identity)
      await vi.waitFor(() => expect(timers.mock.calls.some(call => call[1] === REMOTE_FILES_LIMITS.waitLeaseMs)).toBe(true))
      const disposing = service!.dispose()
      await expect(lease).rejects.toMatchObject({ code: 'provider-unavailable' })
      await disposing
      await expect(service!.waitForAuthorizationChange(identity))
        .rejects.toMatchObject({ code: 'provider-unavailable' })
      expect(manager.opens).toBe(0)
    })

    it('settles a parked download READ on disposal and forgets the transfer', async () => {
      await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
      // Park the first READ frame so the pull stays in flight at dispose.
      const entered = Promise.withResolvers<void>()
      class HangManager extends FilesManager {
        override async openFilesSftp(environmentId: string, signal: AbortSignal, expectedDigest: string) {
          const env = await super.openFilesSftp(environmentId, signal, expectedDigest)
          const inner = env.client
          const client = {
            ...inner,
            readDownload: (_handle: Buffer, _offset: number, _length: number) => new Promise<Uint8Array>((_resolve, reject) => {
              entered.resolve()
              signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
            }),
          }
          return { ...env, client: client as unknown as SftpClient }
        }
      }
      const hang = new HangManager(world!)
      release?.()
      await service!.dispose()
      const svc = new RemoteFilesService(world!.stack.registry, hang, world!.ctx.logger, () => previewOn)
      release = world!.stack.registry.setRemoteFilesService(svc)
      service = svc
      await registerRemote(world!, 'device', 'out')
      const token = await authorization()
      const req = dlRequest({ authorization: token })
      const started = await svc.downloadStart(req as never)
      expect(started.size).toBe('alpha-bytes'.length)
      const pull = svc.downloadNext({ ...req, transferId: started.transferId, offset: 0 } as never)
        .then(() => 'answered' as const, (error: RemoteFilesError) => error.code)
      await Promise.race([entered.promise, pull.then(() => { throw new Error('pull settled before READ') })])
      await svc.dispose()
      expect(await pull).toBe('provider-unavailable')
      // The settled transfer is forgotten: same-id calls hit the lookup only.
      await expect(next(req, started.transferId, 0)).rejects.toMatchObject({ code: 'invalid-transfer' })
      await expect(svc.downloadStart(req as never)).rejects.toMatchObject({ code: 'provider-unavailable' })
      await expect(svc.downloadCancel({ ...req, transferId: started.transferId } as never))
        .resolves.toEqual({ cancelled: true })
      expect(hang.disposals).toBe(1)
    })

    it('a detached service stops the view minting browseAuthorization and the panel refuses', async () => {
      await mount({ preview: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
      await registerRemote(world!, 'device', 'out')
      expect((await endpointView())!.browseAuthorization).toMatch(/^[0-9a-f]{64}$/)
      // The switch's teardown releases the registry slot first: the moment the
      // service is unattached the remotes view can no longer mint a token.
      release!()
      release = undefined
      expect(world!.stack.registry.remoteFilesService).toBeUndefined()
      expect((await endpointView())!.browseAuthorization).toBeUndefined()
      const panel = await world!.panel('remoteFiles.list', request({ authorization: '0'.repeat(64) }))
      expect(panel).toMatchObject({ ok: false, error: { code: 'provider-unavailable' } })
    })

    it('a reopened service mints fresh state and retires the old transfer id', async () => {
      await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
      await registerRemote(world!, 'device', 'out')
      const token = await authorization()
      const req = dlRequest({ authorization: token })
      const stale = await service!.downloadStart(req as never)
      // Simulate just the service teardown, keeping the registry enabled.
      release!()
      release = undefined
      const old = service!
      await old.dispose()
      expect((await endpointView())!.browseAuthorization).toBeUndefined()
      // Attach another service to the same registry. The same grant
      // still admits (its token is derived from live registry digests), while
      // every per-service record (the transfer id) is retired.
      const reopened = new RemoteFilesService(world!.stack.registry, manager, world!.ctx.logger, () => previewOn)
      release = world!.stack.registry.setRemoteFilesService(reopened)
      service = reopened
      try {
        await expect(reopened.downloadNext({ ...req, transferId: stale.transferId, offset: 0 } as never))
          .rejects.toMatchObject({ code: 'invalid-transfer' })
        await expect(reopened.downloadCancel({ ...req, transferId: stale.transferId } as never))
          .resolves.toEqual({ cancelled: true })
        const listing = await reopened.list(request({ authorization: token }) as never)
        expect(listing.entries.map(entry => entry.name)).toContain('a.txt')
        const fresh = await reopened.downloadStart(req as never)
        expect(fresh.transferId).not.toBe(stale.transferId)
        await reopened.downloadCancel({ ...req, transferId: fresh.transferId } as never)
        // The retired service serves nothing, not even with the live token.
        await expect(old.list(request({ authorization: token }) as never))
          .rejects.toMatchObject({ code: 'provider-unavailable' })
        await expect(old.downloadNext({ ...req, transferId: stale.transferId, offset: 0 } as never))
          .rejects.toMatchObject({ code: 'invalid-transfer' })
      } finally {
        release?.(); release = undefined
        await reopened.dispose()
        service = undefined
      }
    })

    it('reclaims both unpulled transfers at the idle deadline and restores capacity', async () => {
      await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
      await registerRemote(world!, 'device', 'out')
      const req = dlRequest({ authorization: await authorization() })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const started = await service!.downloadStart(req as never)
      const second = await service!.downloadStart(req as never)
      await expect(service!.downloadStart(req as never)).rejects.toMatchObject({ code: 'resource-budget' })
      expect(REMOTE_FILES_DOWNLOAD_LIMITS.concurrent).toBe(2)
      expect(REMOTE_FILES_DOWNLOAD_LIMITS.deadlineMs).toBe(120_000)
      await vi.advanceTimersByTimeAsync(REMOTE_FILES_DOWNLOAD_LIMITS.idleMs - 1)
      expect(manager.disposals).toBe(0)
      await expect(service!.downloadStart(req as never)).rejects.toMatchObject({ code: 'resource-budget' })
      await vi.advanceTimersByTimeAsync(1)
      expect(manager.disposals).toBe(2)
      for (const transfer of [started, second]) {
        await expect(next(req, transfer.transferId, 0)).rejects.toMatchObject({ code: 'invalid-transfer' })
        await service!.downloadStart(req as never)
      }
      await vi.advanceTimersByTimeAsync(REMOTE_FILES_DOWNLOAD_LIMITS.idleMs)
      expect(manager.disposals).toBe(4)
    })
  })

  describe('ACC-REMOTE-008: Files service request admission', () => {
    it('a mismatched token against an opted-in binding never reaches I/O', async () => {
      await mount({ preview: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
      await registerRemote(world!, 'device', 'out')
      const forged = request({ authorization: createHash('sha256').update('forged').digest('hex') })
      for (const op of [
        () => service!.list(forged as never),
        () => service!.read(readRequest({ authorization: forged.authorization }) as never),
        () => service!.search(searchRequest({ authorization: forged.authorization }) as never),
        () => service!.downloadStart(dlRequest({ authorization: forged.authorization }) as never),
      ]) {
        await expect(op()).rejects.toMatchObject({ code: 'binding-changed' })
      }
      expect(manager.opens).toBe(0)
      expect(manager.disposals).toBe(0)
    })
  })
})
