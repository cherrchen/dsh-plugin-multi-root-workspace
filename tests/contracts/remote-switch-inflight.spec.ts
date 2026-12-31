/**
 * D10 (244g ACC-REMOTE-021): the REAL live switch — not a manual dispose —
 * propagates to an in-flight `remote_copy`: the tracked tool signal aborts
 * during the fiber teardown, the transfer settles `cancelled` inside the
 * fixed vocabulary, nothing publishes, no staging residue leaks, new calls
 * are refused while off, and re-enabling mounts a FRESH control surface that
 * does not resume the retired operation.
 *
 * Fixture stack: the personal-custody row + TestManager/FakeRemote in-memory
 * remotes (no SSH), the Settings-host hook replica from
 * remote-tools-switch.spec.ts, and the hang-read pattern of the offline
 * relay suite — all synthetic, POSIX-gated and SSH-gate-gated like the
 * parent spec.
 */
import { LocalBinarySink } from '../../src/remote/local-sink.ts'
import { listToolDefinitions } from '../support/tool-executor.ts'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { provideReadySshProfile } from '../support/ssh-profile.ts'
import type { Context } from '@deepseek-ai/cordis'
import { apply as applyRemoteTools, inject } from '../../src/remote/tools.ts'
import { classifyInstallation, classifySshCapability, sshPackageVersion, sshPrivateCopy } from '../../src/compat/dsh-version.ts'
import type { RemoteExecutionBackend } from '../../src/remote/exec.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from '../support/temp-workspace.ts'
import { mountRemoteTools, registerRemote, type RemoteToolsWorld } from '../support/remote-tools.ts'
import { fakeExecBackend, FAKE_EXEC, type FakeRemote } from '../support/fake-remote.ts'

const probe = vi.hoisted(() => ({
  attest: vi.fn(),
  personalMounts: 0,
  remotes: undefined as ReadonlyMap<string, FakeRemote> | undefined,
  backends: undefined as ReadonlyMap<string, RemoteExecutionBackend> | undefined,
}))

vi.mock('../../src/remote/broker/attest.ts', () => ({ attestBroker: probe.attest }))

// Personal custody builds its manager directly (no broker); the fake manager
// stands in so admission runs end-to-end without touching ssh(1).
vi.mock('../../src/remote/ssh-environment.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/remote/ssh-environment.ts')>()
  const { FakeManager } = await import('../support/fake-remote.ts')
  class TestManager extends FakeManager {
    constructor(options: { manifest: never }) {
      if (probe.remotes === undefined || probe.backends === undefined) throw new Error('test fake remotes not installed')
      super(options.manifest, probe.remotes, probe.backends)
      probe.personalMounts++
    }
    rebind(manifest: unknown) {
      Object.assign(this, { deployment: manifest })
    }
  }
  return { ...original, SshEnvironmentManager: TestManager }
})

// Tool-mount assertions require an installation eligible for personal SSH.
const realGate = classifySshCapability({
  platform: process.platform,
  local: classifyInstallation(),
  readVersion: sshPackageVersion,
  privateCopy: sshPrivateCopy,
})
const gated = it.skipIf(realGate.status !== 'eligible')
const gateSkipped = realGate.status === 'eligible' ? '' : ` (skipped: ${realGate.status === 'absent' ? realGate.reason : 'n/a'})`

let fixture: FixtureWorkspace
let world: RemoteToolsWorld | undefined
beforeEach(() => { fixture = createFixtureWorkspace('remote-switch-inflight') })
afterEach(async () => {
  await world?.dispose(); world = undefined; fixture.dispose()
  vi.restoreAllMocks()
  probe.attest.mockClear(); probe.personalMounts = 0; probe.remotes = undefined; probe.backends = undefined
})

interface SwitchHooks {
  setSource(source: () => { enabled?: unknown }): void
  onChange(): void
  validate(value: { enabled?: unknown; mode?: unknown; team?: unknown }): void
}

/** A minimal Settings host: the persisted value is `live`, flipped by the test. */
function installSettings(ctx: Context, live: { enabled: boolean; mode?: string; team?: Record<string, unknown> }, seeds?: unknown[]): () => SwitchHooks | undefined {
  let hooks: SwitchHooks | undefined
  ctx.provide('settings', {
    installSection: (_owner: Context, ns: string, _schema: unknown, value: unknown, callbacks: SwitchHooks) => {
      if (ns !== 'multi-root-remote-tools') return
      seeds?.push(value)
      hooks = callbacks
      callbacks.setSource(() => live)
    },
  } as never)
  return () => hooks
}

/** A valid local→local copy: the registered tool refuses it without admission. */
const localToLocal = {
  from: { environmentId: 'local', rootId: 'primary', relativePath: 'a' },
  to: { environmentId: 'local', rootId: 'primary', relativePath: 'b' },
}

async function mountRow(
  options: {
    remote?: { enabled?: boolean; personalPath?: string; credentialRoot?: string }
    config?: { enabled?: boolean }
  } = {},
): Promise<{ hooks: () => SwitchHooks | undefined; live: { enabled: boolean; mode?: string; team?: Record<string, unknown> } }> {
  world = await mountRemoteTools(fixture, {
    withTools: false,
    remote: { personalPath: join(fixture.base, 'personal.json'), credentialRoot: join(fixture.base, 'cred'), ...options.remote },
  })
  provideReadySshProfile(world.ctx, fixture.base, world.ctx.multiRootCompat.report.release!)
  probe.remotes = world.remotes
  probe.backends = new Map([['build', fakeExecBackend(world.remotes.get('build')!, FAKE_EXEC)]])
  const live: { enabled: boolean; mode?: string; team?: Record<string, unknown> } = {
    enabled: options.config?.enabled ?? options.remote?.enabled ?? false,
  }
  const hooks = installSettings(world.ctx, live)
  const config = {
    ...(options.config?.enabled === undefined ? {} : { enabled: options.config.enabled }),
  }
  await world.ctx.plugin({ name: 'remote-switch-inflight', inject, apply: (ctx: Context) => applyRemoteTools(ctx, config) })
  return { hooks, live }
}

/** The personal config the in-flight import needs: build env + binding with both directions. */
function writePersonalConfig(personalPath: string): void {
  writeFileSync(personalPath, JSON.stringify({
    schemaVersion: 1, revision: 0,
    environments: [{
      environmentId: 'build', platform: 'linux',
      endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
      credential: { kind: 'ssh-config', alias: 'build-host' },
      hostKey: `SHA256:${'A'.repeat(43)}`, helper: null,
      workspace: '/srv/root',
      transfer: { maxBytes: 1024 * 1024, timeoutMs: 10_000 },
    }],
    bindings: [{
      primary: fixture.workspace, environmentId: 'build', rootId: 'app', path: '/srv/root',
      actions: ['read', 'write', 'exec'],
      transfers: [
        { direction: 'import', peer: { environmentId: 'local', rootId: 'primary' } },
        { direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } },
      ],
    }],
  }), { mode: 0o600 })
}

const importArgs = {
  from: { environmentId: 'build', rootId: 'app', relativePath: 'src/a.txt' },
  to: { environmentId: 'local', rootId: 'primary', relativePath: 'imported.txt' },
}

const copyRows = () => listToolDefinitions(world!.ctx).filter(tool => tool.name === 'remote_copy').length
const stagingResidue = () => readdirSync(fixture.workspace).filter(name => name.includes('.dsh-staging-'))

describe.skipIf(process.platform === 'win32')('remote-switch in-flight copy (ACC-REMOTE-021)', () => {
  gated(`the real switch-off aborts an in-flight import, publishes nothing, and reopening mints a fresh mount${gateSkipped}`, async () => {
    const personalPath = join(fixture.base, 'personal.json')
    const credentialRoot = join(fixture.base, 'cred')
    writePersonalConfig(personalPath)
    const { hooks, live } = await mountRow({
      remote: { enabled: false, personalPath, credentialRoot },
      config: { enabled: false },
    })
    await expect.poll(() => hooks(), { timeout: 2_000 }).not.toBeUndefined()
    world!.remotes.get('build')!.seed('/srv/root/src/a.txt', 'personal bytes\n')

    // Switch ON through the Settings hook — the real sync() path.
    live.enabled = true
    hooks()!.onChange()
    await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('ready')
    await expect.poll(copyRows).toBe(1)
    expect(probe.personalMounts).toBe(1)
    expect(probe.attest).not.toHaveBeenCalled()
    await registerRemote(world!, 'build', 'app')

    // Park the source READ: the copy is in flight inside the tracked tool.
    const remote = world!.remotes.get('build')!
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const read = remote.sftp.read
    const publish = vi.spyOn(LocalBinarySink.prototype, 'publish')
    const write = vi.spyOn(remote.sftp, 'write')
    const returned = Promise.withResolvers<void>()
    const reads = vi.spyOn(remote.sftp, 'read').mockImplementationOnce(async (...args) => {
      const old = await read(...args)
      entered.resolve()
      await resume.promise
      returned.resolve()
      return old
    })
    const pending = world!.call('remote_copy', importArgs) as Promise<{ status?: string; code?: string; staging?: string }>
    try {
      await Promise.race([entered.promise, pending.then(result => { throw new Error(JSON.stringify(result)) })])

      expect(stagingResidue()).toHaveLength(1)
      expect(publish).not.toHaveBeenCalled()
      // Switch OFF through the same hook — no manual dispose.
      live.enabled = false
      hooks()!.onChange()

      const outcome = await pending
      // The tracked signal aborts the operation inside the fixed vocabulary:
      // a pre-publish failure reports `cancelled` with its own staging gone.
      expect(outcome).toMatchObject({ status: 'failed', code: 'cancelled', staging: 'removed' })

      await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('disabled')
      await expect.poll(copyRows).toBe(0)
      expect(world!.stack.registry.remoteEnabled).toBe(false)

      // Nothing published, no residue: the destination file never appeared and
      // the aborted transfer removed its own staging object.
      expect(readdirSync(fixture.workspace)).not.toContain('imported.txt')
      expect(stagingResidue()).toEqual([])
      const sourceCalls = world!.remotes.get('build')!.sftpCalls
      expect(sourceCalls.filter(call => call.startsWith('hardlink') || call.startsWith('remove') || call.startsWith('write '))).toEqual([])

      // While off: new calls refuse; the tool row is absent.
      expect(await world!.call('remote_copy', importArgs)).toMatchObject({ isError: true })
      await expect(registerRemote(world!, 'build', 'app')).rejects.toMatchObject({ code: 'remote-unavailable' })

      // Switch ON again: a NEW personal manager + tools mount, not a reuse.
      live.enabled = true
      hooks()!.onChange()
      await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('ready')
      await expect.poll(copyRows).toBe(1)
      expect(probe.personalMounts).toBe(2)
      await registerRemote(world!, 'build', 'app')

      expect(publish).not.toHaveBeenCalled()
    } finally { resume.resolve() }
    await returned.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(publish).not.toHaveBeenCalled()
    expect(reads).toHaveBeenCalledTimes(1)
    expect(write).not.toHaveBeenCalled()
    expect(stagingResidue()).toEqual([])
    expect(readdirSync(fixture.workspace)).not.toContain('imported.txt')
    remote.seed('/srv/root/src/a.txt', 'fresh bytes\n')
    // Repeating the same args is a NEW operation — the retired one does not
    // resume: exactly one publish event, exactly one destination file.
    const second = await world!.call('remote_copy', importArgs) as { status?: string; bytes?: number }
    expect(second.status).toBe('committed')
    expect(publish).toHaveBeenCalledTimes(1)
    expect(write).not.toHaveBeenCalled()
    expect(readFileSync(join(fixture.workspace, 'imported.txt'), 'utf8')).toBe('fresh bytes\n')
    expect(stagingResidue()).toEqual([])
  })

  gated(`switch-off keeps an idle copy tool from a later publish: off-on cycles never duplicate${gateSkipped}`, async () => {
    const personalPath = join(fixture.base, 'personal.json')
    const credentialRoot = join(fixture.base, 'cred')
    writePersonalConfig(personalPath)
    const { hooks, live } = await mountRow({
      remote: { enabled: false, personalPath, credentialRoot },
      config: { enabled: false },
    })
    await expect.poll(() => hooks(), { timeout: 2_000 }).not.toBeUndefined()
    world!.remotes.get('build')!.seed('/srv/root/src/a.txt', 'cycle bytes\n')

    const published = vi.spyOn(LocalBinarySink.prototype, 'publish')
    for (const cycle of [1, 2] as const) {
      live.enabled = true
      hooks()!.onChange()
      await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('ready')
      await expect.poll(copyRows).toBe(1)
      expect(probe.personalMounts).toBe(cycle)
      await registerRemote(world!, 'build', 'app')
      const result = await world!.call('remote_copy', {
        from: { environmentId: 'build', rootId: 'app', relativePath: 'src/a.txt' },
        to: { environmentId: 'local', rootId: 'primary', relativePath: `cycle-${cycle}.txt` },
      }) as { status?: string }
      expect(result.status).toBe('committed')

      live.enabled = false
      hooks()!.onChange()
      await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('disabled')
      await expect.poll(copyRows).toBe(0)
      expect(await world!.call('remote_copy', localToLocal)).toMatchObject({ isError: true })
      expect(published).toHaveBeenCalledTimes(cycle)
      expect(stagingResidue()).toEqual([])
    }
    // Two cycles ⇒ two distinct committed files, zero staging residue, and no
    // remote-side publish verbs ever fired on the source.
    expect(readFileSync(join(fixture.workspace, 'cycle-1.txt'), 'utf8')).toBe('cycle bytes\n')
    expect(readFileSync(join(fixture.workspace, 'cycle-2.txt'), 'utf8')).toBe('cycle bytes\n')
    expect(stagingResidue()).toEqual([])
    expect(world!.remotes.get('build')!.sftpCalls.filter(call => call.startsWith('hardlink'))).toEqual([])
  })
})
