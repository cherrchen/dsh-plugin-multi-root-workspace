/**
 * Dedicated offline re-verification of the remote→remote relay fault paths —
 * cancellation, the declared 60 s transfer budget, post-failure staging
 * cleanup and generation recovery — driven by synthetic in-memory SFTP
 * endpoints only. No SSH, no network, no live environment. These results are
 * synthetic contract evidence; they are not attributed to any live run.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runRemoteCopy, type RemoteCopyDeps, type RemoteCopyRequest, type RemoteCopyStage } from '../src/remote/transfer.ts'
import { SftpStatusError, SftpConnectionLost, type SftpClient } from '../src/remote/sftp.ts'
import type { SshEnvironmentManager } from '../src/remote/ssh-environment.ts'
import { environmentDigest, type DeploymentManifest } from '../src/remote/manifest.ts'
import type { MultiRootRegistry } from '../src/registry.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

interface MemFile { data: Buffer; mtime: number; permissions: number }

/** In-memory SFTP endpoint with per-call fault injection. */
class FaultSftp {
  readonly files = new Map<string, MemFile>()
  /** Every call fails with a lost transport once armed. */
  dead = false
  /** The Nth read and every read after it loses the transport. */
  loseAfterReads = Number.POSITIVE_INFINITY
  loseOnWrite = false
  loseOnHardlink = false
  /** The destination dies when cleanup tries to remove this staging object. */
  loseOnStagingRemove = false
  /** The remove lands but its reply is lost — the entry is gone, cleanup cannot prove it. */
  loseStagingRemoveReply = false
  stagingRemoveCalls = 0
  /** Read calls hang forever; the I/O deadline or the caller aborts them. */
  stallReads = false
  /** lstat calls hang forever once armed. */
  stallLstat = false
  /** Path-scoped kills for a single probe, armed mid-flight by a callback. */
  deadRealpath: ((p: string) => boolean) | undefined
  deadLstat: ((p: string) => boolean) | undefined
  readCalls = 0
  hardlinkCalls = 0
  private tick = 1_700_000_000

  private lost(): never { throw new SftpConnectionLost('synthetic transport lost') }

  directory(path: string): void {
    let cursor = ''
    for (const part of path.split('/').filter(part => part !== '')) {
      cursor += `/${part}`
      if (!this.files.has(cursor)) this.files.set(cursor, { data: Buffer.alloc(0), mtime: ++this.tick, permissions: 0o040755 })
    }
  }

  seed(path: string, data: Buffer | string, permissions = 0o100644): void {
    this.directory(path.slice(0, path.lastIndexOf('/')) || '/')
    this.files.set(path, { data: Buffer.from(data), mtime: ++this.tick, permissions })
  }

  touch(path: string, data: Buffer | string): void {
    const file = this.files.get(path)
    if (file === undefined) throw new Error(`touch: no ${path}`)
    this.files.set(path, { data: Buffer.from(data), mtime: ++this.tick, permissions: file.permissions })
  }

  async realpath(p: string) { if (this.dead || this.deadRealpath?.(p) === true) this.lost(); return p }

  async lstat(p: string) {
    if (this.stallLstat) return await new Promise<never>(() => {})
    if (this.dead || this.deadLstat?.(p) === true) this.lost()
    const file = this.files.get(p)
    if (file === undefined) throw new SftpStatusError(2, 'No such file')
    return { flags: 5, size: file.data.length, permissions: file.permissions, mtime: file.mtime }
  }

  async open(p: string, flags: number, _perm?: number) {
    if (this.dead) this.lost()
    if ((flags & 0x20) !== 0 && this.files.has(p)) throw new SftpStatusError(4, 'Failure')
    if ((flags & 0x08) !== 0 && !this.files.has(p)) this.seed(p, Buffer.alloc(0))
    if (!this.files.has(p)) throw new SftpStatusError(2, 'No such file')
    return Buffer.from(p)
  }

  async write(h: Buffer, off: number, data: Buffer) {
    if (this.dead || this.loseOnWrite) this.lost()
    const p = h.toString()
    const cur = this.files.get(p)!
    const grown = Buffer.alloc(Math.max(cur.data.length, off + data.length))
    cur.data.copy(grown); data.copy(grown, off)
    this.files.set(p, { ...cur, data: grown, mtime: ++this.tick })
  }

  async read(h: Buffer, off: number, len: number) {
    this.readCalls++
    if (this.stallReads) return await new Promise<Buffer>(() => {})
    if (this.dead || this.readCalls >= this.loseAfterReads) this.lost()
    const file = this.files.get(h.toString())
    if (file === undefined) throw new SftpStatusError(2, 'No such file')
    return file.data.subarray(off, off + len)
  }

  async fsync() { if (this.dead) this.lost() }
  async close() { if (this.dead) this.lost() }

  async remove(p: string) {
    if (p.includes('.dsh-staging-')) this.stagingRemoveCalls++
    if (this.dead || (this.loseOnStagingRemove && p.includes('.dsh-staging-'))) this.lost()
    this.files.delete(p)
    if (this.loseStagingRemoveReply && p.includes('.dsh-staging-')) this.lost()
  }

  async hardlink(oldP: string, newP: string) {
    this.hardlinkCalls++
    if (this.dead || this.loseOnHardlink) this.lost()
    if (this.files.has(newP)) throw new SftpStatusError(4, 'Failure')
    const file = this.files.get(oldP)
    if (file === undefined) throw new SftpStatusError(2, 'No such file')
    this.files.set(newP, { ...file })
  }

  asClient() { return this as unknown as SftpClient }
}

const DISPLAY: Record<string, string> = { 'vps-a/export': '/export', 'vps-b/import': '/import-b' }
/** The authored production budget: 64 MiB / 60 s (manifest transfer block). */
const TRANSFER = { maxBytes: 64 * 1024 * 1024, timeoutMs: 60_000 } as const

function stack(over: { timeoutMs?: number; localDir?: string } = {}) {
  const mems: Record<string, FaultSftp> = { 'vps-a': new FaultSftp(), 'vps-b': new FaultSftp() }
  for (const environmentId of Object.keys(mems)) {
    for (const [key, dir] of Object.entries(DISPLAY)) {
      if (key.startsWith(`${environmentId}/`)) mems[environmentId]!.directory(dir)
    }
  }
  const manifest = {
    environments: ['vps-a', 'vps-b'].map(environmentId => ({
      environmentId, platform: 'linux', account: 'a', hostKey: `SHA256:${'A'.repeat(43)}`, namespace: environmentId,
      transport: 'sftp', helper: null, connection: { host: environmentId }, credentialIsolation: 'unattested',
      transfer: { maxBytes: TRANSFER.maxBytes, timeoutMs: over.timeoutMs ?? TRANSFER.timeoutMs },
    })),
  } as unknown as DeploymentManifest
  const generations: Record<string, string> = { 'vps-a': 'g1', 'vps-b': 'g1' }
  const remoteListeners = new Set<() => void>()
  const registry = {
    remoteInitiator: undefined as unknown,
    onRemoteChange(listener: () => void) {
      remoteListeners.add(listener)
      return () => { remoteListeners.delete(listener) }
    },
    setRemoteInitiator(value: unknown) {
      this.remoteInitiator = value
      for (const listener of [...remoteListeners]) listener()
    },
    async withRemoteOperation(request: { endpoints: { environmentId: string; rootId: string }[] }, body: (o: unknown) => unknown) {
      return await body({
        // Production admissions carry a unique operationId per operation — a
        // retry must never collide with its own stale staging name.
        identity: { authorityEpoch: 'e1', effectiveMode: 'workspace-write', operationId: randomUUID(), sessionId: 's1' },
        endpoints: request.endpoints.map(ref => ref.environmentId === 'local'
          ? {
              environmentId: 'local', rootId: ref.rootId, displayPath: ref.rootId,
              verifiedTarget: null, bindingDigest: null, environmentDigest: null, configVersion: null,
              localRoot: { rootId: ref.rootId, path: over.localDir ?? '/local', access: 'primary', incarnation: 'inc-1' },
            }
          : {
              environmentId: ref.environmentId, rootId: ref.rootId,
              displayPath: DISPLAY[`${ref.environmentId}/${ref.rootId}`] ?? `/${ref.rootId}`,
              verifiedTarget: { kind: 'path', value: DISPLAY[`${ref.environmentId}/${ref.rootId}`] ?? `/${ref.rootId}` },
              bindingDigest: 'd'.repeat(64), configVersion: 'c',
              environmentDigest: environmentDigest(manifest.environments.find(entry => entry.environmentId === ref.environmentId)!),
              localRoot: null,
            }),
      })
    },
    localTransferDestination(_primary: string, rootId: string) {
      return { rootId, root: over.localDir ?? '/local', access: 'primary', deny: [] }
    },
    list: () => [],
  } as unknown as MultiRootRegistry & { setRemoteInitiator(value: unknown): void }
  const manager = {
    deployment: manifest,
    openSftp: async (id: string) => ({ client: mems[id]!.asClient(), generation: generations[id]! }),
    sftpGenerationOf: (id: string) => generations[id] ?? 'stale',
  } as unknown as SshEnvironmentManager
  const stages: RemoteCopyStage[] = []
  const deps: RemoteCopyDeps = {
    manager,
    sftpFor: environment => ({ client: mems[environment.environmentId]!.asClient(), generation: generations[environment.environmentId]! }),
    generationFor: id => generations[id] ?? 'stale',
    onStage: stage => { stages.push(stage) },
  }
  return {
    registry, manager, deps, stages, mems,
    memA: mems['vps-a']!, memB: mems['vps-b']!,
    setGeneration: (id: string, g: string) => { generations[id] = g },
  }
}

const relay = (over: Partial<RemoteCopyRequest> = {}): RemoteCopyRequest => ({
  session: { header: { cwd: '/ws' }, id: 's1' } as never,
  from: { environmentId: 'vps-a', rootId: 'export', relativePath: 'artifact.bin' },
  to: { environmentId: 'vps-b', rootId: 'import', relativePath: 'artifact.bin' },
  ...over,
})
const run = (s: ReturnType<typeof stack>, signal: AbortSignal = new AbortController().signal, deps: RemoteCopyDeps = s.deps) =>
  runRemoteCopy(s.registry, deps, relay(), 'remote_copy', signal)
const download = (over: Partial<RemoteCopyRequest> = {}): RemoteCopyRequest => ({
  session: { header: { cwd: fixture.workspace }, id: 's1' } as never,
  from: { environmentId: 'vps-a', rootId: 'export', relativePath: 'artifact.bin' },
  to: { environmentId: 'local', rootId: 'primary', relativePath: 'downloaded.bin' },
  ...over,
})
const runDownload = (s: ReturnType<typeof stack>, deps: RemoteCopyDeps = s.deps) =>
  runRemoteCopy(s.registry, deps, download(), 'remote_copy', new AbortController().signal)
let fixture: FixtureWorkspace
afterEach(() => fixture?.dispose())
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const stagingNames = (mem: FaultSftp) => [...mem.files.keys()].filter(k => k.includes('.dsh-staging-'))
/** 200 KiB = four 64 KiB chunks, so an injected loss lands mid-stream. */
const PAYLOAD = Buffer.alloc(200 * 1024, 7)

describe('relay stage trace (synthetic)', () => {
  it('fires stage callbacks only on completion, and "staging" only after the whole stream landed', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const sizes = new Map<RemoteCopyStage, number>()
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { sizes.set(stage, s.memB.files.get(stagingNames(s.memB)[0] ?? '')?.data.length ?? -1) } }
    const result = await run(s, undefined, deps)
    expect(result).toMatchObject({ status: 'committed', bytes: PAYLOAD.length, sha256: sha(PAYLOAD), staging: 'removed' })
    // There is no 'publish' callback: publish runs silently between 'verify' and 'cleanup'.
    expect(sizes.get('admission')).toBe(-1)
    expect(sizes.get('source')).toBe(-1)
    expect(sizes.get('preflight')).toBe(0)
    // 'staging' is an arm point AFTER the stream + fsync — never mid-stream.
    expect(sizes.get('staging')).toBe(PAYLOAD.length)
    expect(sizes.get('verify')).toBe(PAYLOAD.length)
    expect(s.memB.files.get('/import-b/artifact.bin')!.data.equals(PAYLOAD)).toBe(true)
  })
})

describe('relay cancellation (synthetic)', () => {
  it('a mid-stream abort fails as cancelled and removes the destination staging object', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    s.memA.stallReads = true
    const controller = new AbortController()
    const pending = run(s, controller.signal)
    await vi.waitUntil(() => s.memA.readCalls > 0)
    controller.abort()
    const result = await pending
    expect(result).toMatchObject({ status: 'failed', code: 'cancelled', stage: 'staging', staging: 'removed' })
    expect(stagingNames(s.memB)).toHaveLength(0)
    expect(s.memB.files.has('/import-b/artifact.bin')).toBe(false)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  it('an abort raised inside a stage callback propagates through the generic catch', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const controller = new AbortController()
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'verify') controller.abort() } }
    // The callback's own io.run rejects 'cancelled' into the direction
    // runner's catch-all, whose coarse stage label is 'staging'.
    const result = await run(s, controller.signal, deps)
    expect(result).toMatchObject({ status: 'failed', code: 'cancelled', stage: 'staging', staging: 'removed' })
    expect(stagingNames(s.memB)).toHaveLength(0)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  it('an abort delivered during the post-verify re-admission reports the dedicated cancelled path', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const controller = new AbortController()
    // The publish gate re-admits; abort inside that second admission so the
    // signal lands deterministically between verify and publish.
    const original = s.registry.withRemoteOperation.bind(s.registry)
    let calls = 0
    s.registry.withRemoteOperation = async (req: never, body: never) => {
      calls++
      if (calls === 2) controller.abort()
      return await original(req, body)
    }
    const result = await run(s, controller.signal)
    expect(result).toMatchObject({ status: 'cancelled', code: 'cancelled', stage: 'publish', staging: 'removed' })
    expect(stagingNames(s.memB)).toHaveLength(0)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  it('a revoked initiator reference cancels mid-stream and reports the residue it could not prove', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'preflight') s.registry.setRemoteInitiator({ kind: 'probe' }) } }
    const result = await run(s, undefined, deps)
    expect(result).toMatchObject({ status: 'cancelled', code: 'admission-changed', staging: 'residual' })
    // generationNow reports 'stale' once the bound initiator is gone, so the
    // staging object is left — truthfully reported, never silently deleted.
    expect(stagingNames(s.memB)).toHaveLength(1)
    expect(s.memB.hardlinkCalls).toBe(0)
  })
})

describe('relay declared 60 s budget (synthetic)', () => {
  it('bounds a stalled relay by the manifest timeout and still removes staging', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    s.memA.stallReads = true
    const started = Date.now()
    const result = await run(s)
    const elapsed = Date.now() - started
    expect(result).toMatchObject({ status: 'failed', code: 'transfer-timeout', staging: 'removed' })
    expect(elapsed).toBeGreaterThanOrEqual(59_000)
    expect(elapsed).toBeLessThan(90_000)
    expect(stagingNames(s.memB)).toHaveLength(0)
    expect(s.memB.hardlinkCalls).toBe(0)
  }, 100_000)
})

describe('relay post-failure staging cleanup (synthetic)', () => {
  it('a mid-stream source connection loss fails cleanly and removes destination staging', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    s.memA.loseAfterReads = 2
    const result = await run(s)
    expect(result).toMatchObject({ status: 'failed', code: 'source-connection-lost', stage: 'staging', staging: 'removed' })
    expect(result.hint).toContain('removed its staging entry')
    expect(stagingNames(s.memB)).toHaveLength(0)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  it('a mid-stream destination loss is unknown with a reconcileId, never a clean failure', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    s.memB.loseOnWrite = true
    const result = await run(s)
    expect(result).toMatchObject({
      status: 'unknown', code: 'destination-connection-lost', stage: 'staging',
      staging: 'unknown',
    })
    expect(result.reconcileId).toBe(result.operationId)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  it('losing BOTH endpoints (the single-alias kill) fails as source loss and reports the residual staging', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    s.memA.loseAfterReads = 2
    s.memB.loseOnStagingRemove = true
    const result = await run(s)
    expect(result).toMatchObject({ status: 'failed', code: 'source-connection-lost', staging: 'residual' })
    // residual is unproven cleanup: the hint may only say the entry MAY
    // remain and must ask to verify attribution — never "still holds" or
    // "cleaned up".
    expect(result.hint).toContain('may still exist')
    expect(result.hint).toContain('verify')
    expect(result.hint).not.toContain('removed its staging entry')
    expect(result.hint).not.toContain('still holds')
    expect(result.hint).not.toContain('cleaned up')
    // The destination could not be queried, so the staging object stays —
    // reported as residual rather than claimed removed.
    expect(stagingNames(s.memB)).toHaveLength(1)
    expect(s.memB.stagingRemoveCalls).toBe(1)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  it('reports residual even when the remove landed but its reply was lost — residue may be zero', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    s.memA.loseAfterReads = 2
    s.memB.loseStagingRemoveReply = true
    const result = await run(s)
    expect(result).toMatchObject({ status: 'failed', code: 'source-connection-lost', staging: 'residual' })
    // The entry is actually gone; the hint still cannot claim it is held OR removed.
    expect(result.hint).toContain('may still exist')
    expect(result.hint).not.toContain('removed its staging entry')
    expect(result.hint).not.toContain('still holds')
    expect(stagingNames(s.memB)).toHaveLength(0)
    expect(s.memB.stagingRemoveCalls).toBe(1)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  it('a source connection loss at the post-stream stability check reports source-connection-lost, not drift', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'staging') s.memA.dead = true } }
    const result = await run(s, undefined, deps)
    expect(result).toMatchObject({ status: 'failed', code: 'source-connection-lost', stage: 'staging', staging: 'removed' })
    // The hint may claim cleanup only because staging is 'removed'.
    expect(result.hint).toContain('removed its staging entry')
    expect(stagingNames(s.memB)).toHaveLength(0)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  // Each of the three stability probes keeps SftpConnectionLost for the
  // caller's EndpointLoss('source') classification.
  it.for([
    ['the parent realpath', (mem: FaultSftp) => { mem.deadRealpath = p => p === '/export' }],
    ['the target realpath', (mem: FaultSftp) => { mem.deadRealpath = p => p === '/export/artifact.bin' }],
    ['the target lstat', (mem: FaultSftp) => { mem.deadLstat = p => p === '/export/artifact.bin' }],
  ] as const)('a connection loss in %s reports source-connection-lost', async ([_label, arm]) => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'staging') arm(s.memA) } }
    const result = await run(s, undefined, deps)
    expect(result).toMatchObject({ status: 'failed', code: 'source-connection-lost', staging: 'removed' })
    expect(stagingNames(s.memB)).toHaveLength(0)
  })

  it('real drift at the post-stream stability check still reports source-changed', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'staging') s.memA.touch('/export/artifact.bin', 'drifted!') } }
    const result = await run(s, undefined, deps)
    expect(result).toMatchObject({ status: 'failed', code: 'source-changed', staging: 'removed' })
    expect(stagingNames(s.memB)).toHaveLength(0)
  })

  it('an abort during the stability probes is cancelled, never swallowed as drift', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const controller = new AbortController()
    const deps: RemoteCopyDeps = {
      ...s.deps,
      onStage: stage => {
        if (stage !== 'staging') return
        s.memA.stallLstat = true
        setTimeout(() => controller.abort(), 10).unref()
      },
    }
    const result = await run(s, controller.signal, deps)
    expect(result).toMatchObject({ status: 'failed', code: 'cancelled', staging: 'removed' })
    expect(stagingNames(s.memB)).toHaveLength(0)
  })

  it('the 60 s deadline during the stability probes is transfer-timeout, never swallowed as drift', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'staging') s.memA.stallLstat = true } }
    const started = Date.now()
    const result = await run(s, undefined, deps)
    const elapsed = Date.now() - started
    expect(result).toMatchObject({ status: 'failed', code: 'transfer-timeout', staging: 'removed' })
    expect(elapsed).toBeGreaterThanOrEqual(59_000)
    expect(stagingNames(s.memB)).toHaveLength(0)
  }, 100_000)

  it('initiator revocation during the stability probes stays admission-changed, never drift', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'staging') s.registry.setRemoteInitiator({ kind: 'probe' }) } }
    const result = await run(s, undefined, deps)
    expect(result).toMatchObject({ status: 'cancelled', code: 'admission-changed', staging: 'residual' })
    expect(stagingNames(s.memB)).toHaveLength(1)
  })

  it('a destination loss at verify is unknown with a reconcileId', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'staging') s.memB.dead = true } }
    const result = await run(s, undefined, deps)
    expect(result).toMatchObject({
      status: 'unknown', code: 'destination-connection-lost', stage: 'staging',
      staging: 'unknown',
    })
    expect(result.reconcileId).toBe(result.operationId)
    expect(s.memB.hardlinkCalls).toBe(0)
  })

  it('a lost publish acknowledgement is unknown, never retried', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    s.memB.loseOnHardlink = true
    const result = await run(s)
    expect(result).toMatchObject({ status: 'unknown', code: 'connection-lost', stage: 'publish', staging: 'unknown' })
    expect(result.reconcileId).toBe(result.operationId)
    expect(s.memB.hardlinkCalls).toBe(1)
    expect(s.memB.files.has('/import-b/artifact.bin')).toBe(false)
  })
})

describe('relay recovery (synthetic)', () => {
  it('commits on the regenerated generation after a destination loss', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    s.memB.loseOnWrite = true
    expect(await run(s)).toMatchObject({ status: 'unknown', code: 'destination-connection-lost' })
    // The dead generation is replaced; the same operation name may retry.
    s.memB.loseOnWrite = false
    s.memB.dead = false
    s.setGeneration('vps-b', 'g2')
    const recovered = await run(s)
    expect(recovered).toMatchObject({ status: 'committed', bytes: PAYLOAD.length, sha256: sha(PAYLOAD), staging: 'removed' })
    expect(s.memB.files.get('/import-b/artifact.bin')!.data.equals(PAYLOAD)).toBe(true)
    // The killed generation's residue is left for reconciliation; the retry's
    // own staging name is the one removed.
    expect(stagingNames(s.memB)).toHaveLength(1)
  })

  it('leaves a residual staging name when the destination generation changes before publish, then commits on the new generation', async () => {
    const s = stack()
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = {
      ...s.deps,
      onStage: stage => { if (stage === 'staging') s.setGeneration('vps-b', 'g2') },
    }
    const first = await run(s, undefined, deps)
    expect(first).toMatchObject({ status: 'cancelled', code: 'admission-changed', stage: 'publish', staging: 'residual' })
    expect(stagingNames(s.memB)).toHaveLength(1)
    const second = await run(s)
    expect(second).toMatchObject({ status: 'committed', staging: 'removed' })
    // The residue from the killed generation is not a target collision: the
    // new operation publishes under its own staging name.
    expect(s.memB.files.get('/import-b/artifact.bin')!.data.equals(PAYLOAD)).toBe(true)
    expect(stagingNames(s.memB)).toHaveLength(1)
  })
})

describe('download stability check (synthetic, cross-direction)', () => {
  it('a source connection loss reports source-connection-lost on sftp → local as on relay', async () => {
    fixture = createFixtureWorkspace('relay-faults-dl')
    const s = stack({ localDir: fixture.workspace })
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'staging') s.memA.dead = true } }
    const result = await runDownload(s, deps)
    expect(result).toMatchObject({ status: 'failed', code: 'source-connection-lost', stage: 'staging', staging: 'removed' })
    expect(existsSync(join(fixture.workspace, 'downloaded.bin'))).toBe(false)
    expect(readdirSync(fixture.workspace).filter(name => name.includes('.dsh-staging-'))).toHaveLength(0)
  })

  it('real drift still reports source-changed on sftp → local', async () => {
    fixture = createFixtureWorkspace('relay-faults-dl')
    const s = stack({ localDir: fixture.workspace })
    s.memA.seed('/export/artifact.bin', PAYLOAD)
    const deps: RemoteCopyDeps = { ...s.deps, onStage: stage => { if (stage === 'staging') s.memA.touch('/export/artifact.bin', 'drifted!') } }
    const result = await runDownload(s, deps)
    expect(result).toMatchObject({ status: 'failed', code: 'source-changed', staging: 'removed' })
    expect(existsSync(join(fixture.workspace, 'downloaded.bin'))).toBe(false)
  })
})
