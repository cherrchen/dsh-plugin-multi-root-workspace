/**
 * INV-REMOTE-010 download deadline classification: a hung READ must report
 * `timeout` — not `cancelled` — to the service and the plain panel once the
 * 120 s overall deadline lands; an explicit `downloadCancel` still reports
 * `cancelled`. The internal overall-deadline source owns that classification;
 * no arbitrary caller abort reason may rewrite it. Also pinned: ids retire
 * on settlement and slots become reusable after the actual cleanup.
 * In-memory fixture + fake clocks only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFixtureWorkspace, type FixtureWorkspace } from '../support/temp-workspace.ts'
import { mountRemoteTools, registerRemote, type RemoteToolsWorld } from '../support/remote-tools.ts'
import { RemoteFilesService, type RemoteFilesManager } from '../../src/remote/files-service.ts'
import { RemoteFilesError, REMOTE_FILES_DOWNLOAD_LIMITS } from '../../src/remote/files-contract.ts'
import { type DeploymentManifest } from '../../src/remote/manifest.ts'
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
const dlRequest = (over: Record<string, unknown> = {}) => request({ relativePath: 'a.txt', ...over })

/** Park every download READ frame until the owning signal aborts it. */
function hangReads(entered?: PromiseWithResolvers<void>, onAbort?: (reason: unknown) => void): void {
  const open = manager.openFilesSftp.bind(manager)
  vi.spyOn(manager, 'openFilesSftp').mockImplementation(async (...args) => {
    const env = await open(...args)
    const signal = args[1]
    const client = {
      ...env.client,
      readDownload: () => new Promise<Uint8Array>((_resolve, reject) => {
        signal.addEventListener('abort', () => { onAbort?.(signal.reason); reject(signal.reason) }, { once: true })
        entered?.resolve()
      }),
    }
    return { ...env, client: client as unknown as SftpClient }
  })
}

beforeEach(() => { fixture = createFixtureWorkspace('remote-files-download-deadline') })
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  release?.(); release = undefined
  await service?.dispose(); service = undefined
  await world?.dispose(); world = undefined
  fixture.dispose()
})

describe.skipIf(process.platform === 'win32')('download deadline classification (INV-REMOTE-010)', () => {
  it.each(['service', 'panel', 'panel-cancel'] as const)('reports the first cause via %s', async surface => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    const entered = Promise.withResolvers<void>()
    hangReads(entered)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const controller = new AbortController()
    const viaPanel = surface !== 'service'
    const started = viaPanel
      ? (await world!.panel('remoteFiles.downloadStart', req)).value as { transferId: string }
      : await service!.downloadStart(req as never)
    const frame = { ...req, transferId: started.transferId, offset: 0 }
    let settled = false
    const pending = (viaPanel
      ? world!.panel('remoteFiles.downloadNext', frame).then(reply => {
        expect(reply).not.toHaveProperty('attachments')
        return (reply as { error?: { code: string } }).error?.code
      })
      : service!.downloadNext(frame as never, controller.signal).then(() => 'answered', (e: RemoteFilesError) => e.code)
    ).finally(() => { settled = true })
    await Promise.race([entered.promise, pending.then(() => { throw new Error('early answer') })])
    await vi.advanceTimersByTimeAsync(REMOTE_FILES_DOWNLOAD_LIMITS.deadlineMs - 1)
    expect(settled).toBe(false)
    expect(manager.disposals).toBe(0)
    expect(controller.signal.aborted).toBe(false)
    if (surface === 'panel-cancel') {
      const cancelled = await world!.panel('remoteFiles.downloadCancel', { ...req, transferId: started.transferId })
      expect(cancelled).toMatchObject({ ok: true, value: { cancelled: true } })
    }
    await vi.advanceTimersByTimeAsync(1)
    const code = await pending
    expect(manager.disposals).toBe(1)
    await expect(service!.downloadNext(frame as never)).rejects.toMatchObject({ code: 'invalid-transfer' })
    expect(code).toBe(surface === 'panel-cancel' ? 'cancelled' : 'timeout')
  })

  it('reaps both timed-out transfers at the 12s idle budget and frees both slots', async () => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const first = await service!.downloadStart(req as never)
    const second = await service!.downloadStart(req as never)
    await expect(service!.downloadStart(req as never)).rejects.toMatchObject({ code: 'resource-budget' })
    // Neither transfer is ever pulled: the idle window reaps each before the
    // overall deadline, inside the fixed vocabulary. The unwind itself is
    // timerless — a real sleep drains it past the fake clock.
    await vi.advanceTimersByTimeAsync(REMOTE_FILES_DOWNLOAD_LIMITS.idleMs)
    vi.useRealTimers()
    await new Promise(resolve => setTimeout(resolve, 50))
    await expect(service!.downloadNext({ ...req, transferId: first.transferId, offset: 0 } as never))
      .rejects.toMatchObject({ code: 'invalid-transfer' })
    await expect(service!.downloadNext({ ...req, transferId: second.transferId, offset: 0 } as never))
      .rejects.toMatchObject({ code: 'invalid-transfer' })
    // Here the fake channels have completed disposal by the time we sample.
    expect(manager.disposals).toBe(2)
    // A third transfer mints fresh after the reap.
    const third = await service!.downloadStart(req as never)
    expect(third.transferId).not.toBe(first.transferId)
    await service!.downloadCancel({ ...req, transferId: third.transferId } as never)
  })

  it('an arbitrary caller abort reason cannot rewrite the classification', async () => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    const entered = Promise.withResolvers<void>()
    hangReads(entered)
    const started = await service!.downloadStart(req as never)
    const frame = { ...req, transferId: started.transferId, offset: 0 }
    // A caller forging a `timeout` reason still reads `cancelled`, and the
    // raw DOMException of a bare abort() never escapes the vocabulary.
    const forged = new AbortController()
    const first = service!.downloadNext(frame as never, forged.signal)
    await Promise.race([entered.promise, first.then(() => { throw new Error('early answer') }, () => { throw new Error('early fail') })])
    forged.abort(new RemoteFilesError('timeout'))
    await expect(first).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('a bare AbortController.abort() on downloadNext reports RemoteFilesError cancelled', async () => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    hangReads()
    const started = await service!.downloadStart(req as never)
    const bare = new AbortController()
    const pending = service!.downloadNext({ ...req, transferId: started.transferId, offset: 0 } as never, bare.signal)
      .then(() => 'answered' as const, (e: unknown) => e)
    bare.abort()
    const error = await pending
    expect(error).toBeInstanceOf(RemoteFilesError)
    expect((error as RemoteFilesError).code).toBe('cancelled')
    // The first-cause teardown: the caller abort retired the transfer too
    // (its unwind is timerless — a real sleep drains it).
    await new Promise(resolve => setTimeout(resolve, 50))
    await expect(service!.downloadNext({ ...req, transferId: started.transferId, offset: 0 } as never))
      .rejects.toMatchObject({ code: 'invalid-transfer' })
    expect(manager.disposals).toBe(1)
  })

  it.each([true, false])('a caller abort landing around the deadline reports the recorded first cause (deadlineFirst=%s)', async deadlineFirst => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    const entered = Promise.withResolvers<void>()
    hangReads(entered)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const started = await service!.downloadStart(req as never)
    const caller = new AbortController()
    const result = service!.downloadNext({ ...req, transferId: started.transferId, offset: 0 } as never, caller.signal)
      .catch((e: RemoteFilesError) => e.code)
    await entered.promise
    vi.advanceTimersByTime(REMOTE_FILES_DOWNLOAD_LIMITS.deadlineMs - 1)
    if (deadlineFirst) vi.advanceTimersByTime(1)
    caller.abort()
    if (!deadlineFirst) vi.advanceTimersByTime(1)
    vi.useRealTimers()
    // Deadline-first must surface `timeout` — a caller abort that lands
    // after the internal first cause cannot overwrite it; caller-first
    // still cancels. Either way the transfer is retired exactly once.
    expect(await result).toBe(deadlineFirst ? 'timeout' : 'cancelled')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(manager.disposals).toBe(1)
    await expect(service!.downloadNext({ ...req, transferId: started.transferId, offset: 0 } as never))
      .rejects.toMatchObject({ code: 'invalid-transfer' })
  })

  it('a pre-aborted downloadNext caller never parks the pull nor consumes the offset', async () => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    const started = await service!.downloadStart(req as never)
    const frame = { ...req, transferId: started.transferId, offset: 0 }
    // The pull must refuse BEFORE parking — otherwise it would be served
    // and silently advance `nextOffset` for a caller that cannot receive.
    await expect(service!.downloadNext(frame as never, AbortSignal.abort())).rejects.toMatchObject({ code: 'cancelled' })
    const chunk = await service!.downloadNext(frame as never)
    expect(new TextDecoder().decode(chunk.bytes)).toBe('alpha-bytes')
    expect(chunk.done).toBe(false)
    await service!.downloadCancel({ ...req, transferId: started.transferId } as never)
  })

  it('a pull parked while the idle reap unwinds still reads the timeout, then the id is retired', async () => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const started = await service!.downloadStart(req as never)
    const frame = { ...req, transferId: started.transferId, offset: 0 }
    // The idle cap aborts the still-live transfer `timeout`-coded; a pull
    // landing inside the unwind window (aborted, not yet settled) is
    // settled by that unwind — it reports the first cause, and only after
    // the reap does the retired id answer `invalid-transfer`.
    vi.advanceTimersByTime(REMOTE_FILES_DOWNLOAD_LIMITS.idleMs)
    const pull = service!.downloadNext(frame as never).catch((e: RemoteFilesError) => e.code)
    vi.useRealTimers()
    await expect(pull).resolves.toBe('timeout')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(manager.disposals).toBe(1)
    await expect(service!.downloadNext(frame as never)).rejects.toMatchObject({ code: 'invalid-transfer' })
  })

  it.each(['none', 'explicit', 'caller'] as const)('a recorded revocation survives a later %s cancel', async how => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    const entered = Promise.withResolvers<void>()
    const caller = new AbortController()
    let transferId = ''
    // The follow-up lands in a microtask AFTER the combined-signal abort —
    // the revocation is already recorded, the pull still parked.
    hangReads(entered, () => queueMicrotask(() => {
      if (how === 'caller') caller.abort(new RemoteFilesError('cancelled'))
      if (how === 'explicit') void service!.downloadCancel({ ...req, transferId } as never)
    }))
    const started = await service!.downloadStart(req as never)
    transferId = started.transferId
    const frame = { ...req, transferId, offset: 0 }
    const result = service!.downloadNext(frame as never, caller.signal).then(() => 'delivered', (e: RemoteFilesError) => e.code)
    await entered.promise
    await world!.stack.registry.removeRemote(world!.session.header.cwd!, { environmentId: 'device', rootId: 'out' } as never)
    // The first cause — the recorded revocation — owns the pull; a later
    // cancel of any kind cannot rewrite it to `cancelled`.
    expect(await result).toBe('root-unregistered')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(manager.disposals).toBe(1)
    await expect(service!.downloadNext(frame as never)).rejects.toMatchObject({ code: 'invalid-transfer' })
  })

  it('a caller abort BEFORE the revocation still reports cancelled', async () => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    const entered = Promise.withResolvers<void>()
    hangReads(entered)
    const started = await service!.downloadStart(req as never)
    const caller = new AbortController()
    const frame = { ...req, transferId: started.transferId, offset: 0 }
    const result = service!.downloadNext(frame as never, caller.signal).then(() => 'delivered', (e: RemoteFilesError) => e.code)
    await entered.promise
    caller.abort()
    expect(await result).toBe('cancelled')
    await world!.stack.registry.removeRemote(world!.session.header.cwd!, { environmentId: 'device', rootId: 'out' } as never)
  })

  it.each(['none', 'explicit', 'caller'] as const)('a shutdown keeps its legacy ordering vs a later %s cancel', async how => {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    const req = dlRequest({ authorization: await authorization() })
    const entered = Promise.withResolvers<void>()
    const caller = new AbortController()
    let transferId = ''
    hangReads(entered, () => queueMicrotask(() => {
      if (how === 'caller') caller.abort(new RemoteFilesError('cancelled'))
      if (how === 'explicit') void service!.downloadCancel({ ...req, transferId } as never)
    }))
    const started = await service!.downloadStart(req as never)
    transferId = started.transferId
    const frame = { ...req, transferId, offset: 0 }
    const result = service!.downloadNext(frame as never, caller.signal).then(() => 'delivered', (e: RemoteFilesError) => e.code)
    await entered.promise
    await service!.dispose()
    // Legacy priority pinned, NOT re-adjudicated here: caller/explicit
    // cancel outrank the shutdown (normalize checks callerSignal before the
    // shutdown domain); only a pull with no cancel reports the unmount.
    expect(await result).toBe(how === 'none' ? 'provider-unavailable' : 'cancelled')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(manager.disposals).toBe(1)
    await expect(service!.downloadNext(frame as never)).rejects.toMatchObject({ code: 'invalid-transfer' })
  })
})

describe.skipIf(process.platform === 'win32')('D11R independent download controls', () => {
  async function openFixture() {
    await mount({ preview: true, deviceDownload: true, seed: { device: { '/srv/root/a.txt': 'alpha-bytes' } } })
    await registerRemote(world!, 'device', 'out')
    return dlRequest({ authorization: await authorization() })
  }

  it.each(['caller', 'deadline'] as const)('isolates the start signal while OPEN is stalled, %s first', async first => {
    const req = await openFixture()
    const caller = new AbortController()
    const open = manager.openFilesSftp.bind(manager)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    vi.spyOn(manager, 'openFilesSftp').mockImplementation(async (...args) => {
      const env = await open(...args)
      entered.resolve()
      await resume.promise
      return env
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = service!.downloadStart(req as never, caller.signal).catch((e: RemoteFilesError) => e)
    try {
      await entered.promise
      vi.advanceTimersByTime(first === 'deadline' ? 120000 : 119999)
      caller.abort(new RemoteFilesError(first === 'deadline' ? 'root-unregistered' : 'timeout'))
      if (first === 'caller') vi.advanceTimersByTime(1)
      expect(await result).toBeInstanceOf(RemoteFilesError)
      expect(await result).toMatchObject({ code: first === 'caller' ? 'cancelled' : 'timeout' })
      expect(manager.disposals).toBe(0)
    } finally {
      resume.resolve()
      vi.useRealTimers()
    }
    await service!.dispose()
    expect(manager.disposals).toBe(1)
  })

  it('keeps both data and commit offsets available after an already-aborted request', async () => {
    const req = await openFixture()
    const abort = AbortSignal.abort(new RemoteFilesError('root-unregistered'))
    await expect(service!.downloadStart(req as never, abort)).rejects.toMatchObject({ code: 'cancelled' })
    expect(manager.opens).toBe(0)
    const { transferId, size } = await service!.downloadStart(req as never)
    const data = { ...req, transferId, offset: 0 }
    const done = { ...req, transferId, offset: size }
    await expect(service!.downloadNext(data as never, abort)).rejects.toMatchObject({ code: 'cancelled' })
    await expect(service!.downloadNext(done as never)).rejects.toMatchObject({ code: 'invalid-transfer' })
    const bytes = await service!.downloadNext(data as never)
    expect(new TextDecoder().decode(bytes.bytes)).toBe('alpha-bytes')
    await expect(service!.downloadNext(done as never, abort)).rejects.toMatchObject({ code: 'cancelled' })
    await expect(service!.downloadNext(done as never)).resolves.toMatchObject({ done: true, offset: size })
    expect(manager.disposals).toBe(1)
    await expect(service!.downloadNext(done as never)).rejects.toMatchObject({ code: 'invalid-transfer' })
    await expect(service!.downloadCancel({ ...req, transferId } as never)).resolves.toEqual({ cancelled: true })
  })

  it('does not refresh idle by pre-cancelling, nor recycle either slot before close', async () => {
    const req = await openFixture()
    const open = manager.openFilesSftp.bind(manager)
    const resume = Promise.withResolvers<void>()
    let closing = 0
    vi.spyOn(manager, 'openFilesSftp').mockImplementation(async (...args) => {
      const env = await open(...args)
      return { ...env, dispose: async () => { closing++; await resume.promise; await env.dispose() } }
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const starts = async () => Promise.all([service!.downloadStart(req as never), service!.downloadStart(req as never)])
    const old = await starts()
    try {
      await vi.advanceTimersByTimeAsync(11999)
      expect(closing).toBe(0)
      for (const { transferId } of old) {
        await expect(service!.downloadNext({ ...req, transferId, offset: 0 } as never, AbortSignal.abort()))
          .rejects.toMatchObject({ code: 'cancelled' })
      }
      await vi.advanceTimersByTimeAsync(1)
      expect(closing).toBe(2)
      expect(manager.disposals).toBe(0)
      for (const { transferId } of old) {
        await expect(service!.downloadNext({ ...req, transferId, offset: 0 } as never)).rejects.toMatchObject({ code: 'invalid-transfer' })
        await expect(service!.downloadCancel({ ...req, transferId } as never)).resolves.toEqual({ cancelled: true })
      }
      await expect(service!.downloadStart(req as never)).rejects.toMatchObject({ code: 'resource-budget' })
      expect(manager.opens).toBe(2)
    } finally {
      resume.resolve()
      vi.useRealTimers()
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(manager.disposals).toBe(2)
    const fresh = await starts()
    expect(new Set([...old, ...fresh].map(x => x.transferId)).size).toBe(4)
    await expect(service!.downloadStart(req as never)).rejects.toMatchObject({ code: 'resource-budget' })
    await service!.dispose()
    expect(manager.disposals).toBe(4)
  })

  it.each(['cancel', 'deadline'] as const)('uses the first of explicit cancellation and deadline, %s first', async first => {
    const req = await openFixture()
    const entered = Promise.withResolvers<void>()
    hangReads(entered)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { transferId } = await service!.downloadStart(req as never)
    const caller = new AbortController()
    const result = service!.downloadNext({ ...req, transferId, offset: 0 } as never, caller.signal).catch((e: RemoteFilesError) => e.code)
    await entered.promise
    vi.advanceTimersByTime(first === 'deadline' ? 120000 : 119999)
    const ack = service!.downloadCancel({ ...req, transferId } as never)
    caller.abort(new RemoteFilesError('root-unregistered'))
    if (first === 'cancel') vi.advanceTimersByTime(1)
    vi.useRealTimers()
    expect(await result).toBe(first === 'deadline' ? 'timeout' : 'cancelled')
    expect(await ack).toEqual({ cancelled: true })
    await service!.dispose()
    expect(manager.disposals).toBe(1)
  })

  it.each(['revoke', 'dispose'] as const)('aborts an active READ on %s and rejects further use', async reason => {
    const req = await openFixture()
    const entered = Promise.withResolvers<void>()
    hangReads(entered)
    const { transferId } = await service!.downloadStart(req as never)
    const frame = { ...req, transferId, offset: 0 }
    const result = world!.panel('remoteFiles.downloadNext', frame)
    await entered.promise
    if (reason === 'revoke') await world!.stack.registry.removeRemote(world!.session.header.cwd!, { environmentId: 'device', rootId: 'out' })
    else await service!.dispose()
    const reply = await result
    expect(reply).not.toHaveProperty('attachments')
    expect(reply).toMatchObject({ ok: false, error: { code: reason === 'revoke' ? 'root-unregistered' : 'provider-unavailable' } })
    await expect(service!.downloadNext(frame as never)).rejects.toMatchObject({ code: 'invalid-transfer' })
    await expect(service!.downloadStart(req as never)).rejects.toMatchObject({ code: reason === 'revoke' ? 'root-unregistered' : 'provider-unavailable' })
    await service!.dispose()
    expect(manager.opens).toBe(1)
    expect(manager.disposals).toBe(1)
  })
})
