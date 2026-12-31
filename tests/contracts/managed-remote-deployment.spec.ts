import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { provideReadySshProfile } from '../support/ssh-profile.ts'
import { supervisedRemoteInput } from '../../src/production/managed-remote-runtime.ts'
import { evaluateSshCompatibility } from '@dsh-plugin-multi-root-workspace/features/remote'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { asHash, asId, asStoreId, asU64 } from '../support/application-memory.ts'
import { managedBoot } from '../../src/production/managed-boot.ts'
import { captureRemoteSource, offerRemoteDeployment } from '../../src/production/managed-remote-deployment.ts'
import { bindInstalledRemote, disposeInstalledAuthority, installedAuthority, installedRemoteDeployment,
  stageAuthorityLaunch } from '../../src/production/installed-authority.ts'

const profile = Object.freeze({ id: asId('profile'), store: asStoreId('store'), bindingEpoch: asU64('1'),
  run: asId('run'), anchor: asHash('a'.repeat(64)) })
const install = asHash('b'.repeat(64))
const metadata = { connections: [], hostKeys: [] }
function fixture(read = async (_signal: AbortSignal) => metadata) {
  const controller = new AbortController()
  const proof = Object.freeze({
    profileId: profile.id, store: profile.store, bindingEpoch: profile.bindingEpoch, anchor: profile.anchor,
    install, version: 'v1', manifest: JSON.stringify({ schemaVersion: 1, configVersion: 'v1', environments: [], bindings: [] }),
    enabled: true, riskConfirmed: true, controlPlaneReady: true, deploymentVerified: true,
    signal: controller.signal, read: vi.fn(read),
  } as const)
  const source = { inspectRemoteFiles: vi.fn(() => proof) }
  const capture = captureRemoteSource(source)!
  const bind = capture({}, profile)!
  const open = (live = () => true) => bind({ profile, install }, live)!
  return { controller, proof, source, capture, bind, open }
}

describe('private managed remote deployment', () => {
  it('requires an original own source and immutable approval before loading', () => {
    expect(captureRemoteSource({})).toBeUndefined()
    const { source, proof, capture, bind } = fixture()
    expect(captureRemoteSource(Object.create(source))).toBeUndefined()
    for (const change of [{ enabled: false }, { riskConfirmed: false }, { version: 'v2' },
      { deploymentVerified: false }, { controlPlaneReady: false }, { manifest: '{}' }]) {
      source.inspectRemoteFiles.mockReturnValue(Object.freeze({ ...proof, ...change }) as typeof proof)
      expect(capture({}, profile)).toBeUndefined()
    }
    expect(bind({ profile, install: asHash('c'.repeat(64)) }, () => true)).toBeUndefined()
    for (const change of [{ id: asId('other') }, { bindingEpoch: asU64('2') }, { store: asStoreId('other') },
      { anchor: asHash('c'.repeat(64)) }]) {
      expect(bind({ profile: { ...profile, ...change }, install }, () => true)).toBeUndefined()
    }
    expect(proof.read).not.toHaveBeenCalled()
  })

  it('projects only approved settings and returns detached metadata without grants', async () => {
    const lease = fixture().open()
    expect(lease.read()).toMatchObject({ version: 'v1', enabled: true, riskConfirmed: true, mode: 'personal' })
    const state = await lease.store.load()
    expect(state).toEqual({ ok: true, value: { ...metadata, settings: {}, grants: [] } })
    if (state.ok) expect(state.value.connections).not.toBe(metadata.connections)
    expect((await lease.store.update(() => { throw Error('unexpected mutation') })).ok).toBe(false)
    await lease.store.dispose()
    expect(lease.read()).toBeUndefined()
  })

  it('rejects legacy state and latches read errors', async () => {
    for (const read of [async () => ({ ...metadata, grants: [{}] }), async () => { throw Error('private') }]) {
      const lease = fixture(read).open()
      expect(await lease.store.load()).toMatchObject({ ok: false, error: { code: 'storage-failed' } })
      expect(lease.current()).toBe(false)
    }
  })

  it.each(['method', 'generation', 'throw', 'authority', 'abort'])('drops late reads after %s loss', async fault => {
    let finish!: (data: typeof metadata) => void
    const { source, controller, open, proof } = fixture(() => new Promise(resolve => { finish = resolve }))
    const inspect = source.inspectRemoteFiles
    let live = true
    const lease = open(() => live)
    const pending = lease.store.load()
    if (fault === 'method') source.inspectRemoteFiles = vi.fn(() => proof)
    if (fault === 'generation') inspect.mockReturnValue(Object.freeze({ ...proof }))
    if (fault === 'throw') inspect.mockImplementation(() => { throw Error('private') })
    if (fault === 'authority') live = false
    if (fault === 'abort') {
      controller.abort()
      expect(lease.signal.aborted).toBe(true)
    }
    finish(metadata)
    expect((await pending).ok).toBe(false)
    source.inspectRemoteFiles = inspect.mockReturnValue(proof)
    live = true
    expect(lease.read()).toBeUndefined()
    expect((await lease.store.load()).ok).toBe(false)
    expect(proof.read).toHaveBeenCalledTimes(1)
  })

  it.each(['native', 'enhanced', 'absent'] as const)('hands off only the approved World (%s)', async variant => {
    const ctx = new Context()
    class Settings {}
    class Editor {}
    const selected = { dir: '/fixture', installAnchor: '/fixture/anchor' }
    ctx.provide('loader', { builtins: {} } as never)
    ctx.provide('sandboxPolicy', { workspaceRoot: selected.dir } as never)
    ctx.provide('settings', new Settings() as never)
    ctx.provide('configEditor', new Editor() as never)
    const { source } = fixture()
    source.inspectRemoteFiles.mockClear()
    const approved = { ...selected, packageName: 'fixture', packageDir: '/fixture', patchPath: '/fixture/patch' }
    const approval = { profile: selected, approved, legacyRoot: '/fixture/legacy' }
    const deployment = {
      host: {}, settings: Settings, editor: Editor, current: () => true, approve: () => approval,
      prepare: async () => {}, start: async () => {}, ...(variant === 'absent' ? {} : source),
    }
    const load = managedBoot(deployment as never)
    const world = await load(variant === 'native' ? 'native' : 'enhanced', {
      async boot(_host: unknown, _profile: unknown, _options: unknown, install: (root: Context) => Promise<void>) {
        await install(ctx)
        return ctx
      },
    } as never)
    stageAuthorityLaunch(ctx, { profile, install, supervisedEntry: true, ticket: { supervised: () => true },
      enhanced: {} } as never)
    bindInstalledRemote(ctx, { ...world })
    bindInstalledRemote(ctx, world)
    const startup = installedAuthority(ctx)!
    startup.identity = { profile: startup.launch.profile, install } as never
    startup.policyCurrent = () => true
    startup.host = { connected: true, captureConnection: () => () => true, dispose: async () => {} } as never
    const lease = installedRemoteDeployment(ctx)
    if (variant === 'enhanced') {
      expect(lease?.current()).toBe(true)
      expect(source.inspectRemoteFiles).toHaveBeenCalledWith(expect.objectContaining({ mode: 'enhanced' }), selected)
      selected.dir = '/changed'
      expect(lease?.current()).toBe(false)
      selected.dir = '/fixture'
      expect(lease?.current()).toBe(false)
    } else {
      expect(lease).toBeUndefined()
      expect(source.inspectRemoteFiles).not.toHaveBeenCalled()
    }
    await disposeInstalledAuthority(ctx)
    await world.release()
  })

  it.each([false, true])('requires the supervised Enhanced startup and retires with it (%s)', async enhanced => {
    const ctx = new Context()
    const world = {}
    offerRemoteDeployment(world, fixture().bind)
    stageAuthorityLaunch(ctx, { profile, install, supervisedEntry: true, ticket: { supervised: () => true },
      enhanced: enhanced ? {} : undefined } as never)
    bindInstalledRemote(ctx, world)
    const startup = installedAuthority(ctx)!
    startup.identity = { profile: startup.launch.profile, install } as never
    startup.policyCurrent = () => true
    startup.host = { connected: true, captureConnection: () => () => true, dispose: async () => {} } as never
    const lease = installedRemoteDeployment(ctx)
    expect(!!lease).toBe(enhanced)
    await disposeInstalledAuthority(ctx)
    if (enhanced) expect(lease?.signal.aborted).toBe(true)
    expect(installedRemoteDeployment(ctx)).toBeUndefined()
    await ctx.fiber.dispose()
  })
})

describe.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('live SSH deployment input', () => {
  it.each(['service', 'package', 'withdrawal', 'throw'])('retires on %s loss until a new launch', async loss => {
    const home = mkdtempSync(join(tmpdir(), 'managed-files-'))
    const ctx = new Context()
    const release = '0.2.2-rc.5'
    try {
      ctx.provide('multiRootCompat', { report: { release, verdict: 'supported' } } as never)
      const dir = provideReadySshProfile(ctx, home, release)
      const { open, controller, proof } = fixture()
      const lease = open()
      let ready = true
      const input = supervisedRemoteInput(ctx, profile, release, lease, () => {
        if (!ready && loss === 'throw') throw new Error('retired')
        return ready
      })!
      expect(input.current(profile, 'v1')).toBe(true)
      expect(input.current({ ...profile }, 'v1')).toBe(false)
      expect(input.current(profile, 'v2')).toBe(false)
      expect(input.enabled() && input.riskConfirmed()).toBe(true)
      expect(evaluateSshCompatibility(input.environment).ok).toBe(true)
      expect(Object.keys(input.store)).toEqual(['load'])
      if (loss === 'package') rmSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh-ssh'), { recursive: true })
      else if (loss === 'withdrawal') controller.abort()
      else ready = false
      expect(input.current(profile, 'v1')).toBe(false)
      ready = true
      expect(input.signal.aborted).toBe(true)
      expect(input.current(profile, 'v1')).toBe(false)
      expect(input.enabled() || input.riskConfirmed()).toBe(false)
      expect((await input.store.load()).ok).toBe(false)
      expect(proof.read).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
