/**
 * D13 · POSIX personal-custody, in-memory Settings and SFTP.
 * Confirmed hardlink followed by shutdown during cleanup keeps the result.
 * A link without an acknowledgement stays unknown. Neither case implies
 * that the last admission alone is the publication boundary.
 */
import { listToolDefinitions } from '../support/tool-executor.ts'
import { writeFileSync } from 'node:fs'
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
  signals: [] as AbortSignal[],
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
beforeEach(() => { fixture = createFixtureWorkspace('remote-switch-postadmission') })
afterEach(async () => {
  await world?.dispose(); world = undefined; fixture.dispose()
  probe.signals.length = 0
  probe.attest.mockClear(); probe.personalMounts = 0; probe.remotes = undefined; probe.backends = undefined
})

vi.mock('../../src/remote/transfer.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/remote/transfer.ts')>()
  return { ...actual, remoteCopyTool: (...args: Parameters<typeof actual.remoteCopyTool>) => {
    const tool = actual.remoteCopyTool(...args)
    return { ...tool, execute: (...call: Parameters<typeof tool.execute>) => {
      probe.signals.push(call[1].signal)
      return tool.execute(...call)
    } }
  } }
})
const rows = () => listToolDefinitions(world!.ctx, world!.agent).map(row => row.name)
  .filter(name => name === 'remote_copy' || name === 'remote_bash').sort()

interface SwitchHooks {
  setSource(source: () => { enabled?: unknown }): void
  onChange(): void
  validate(value: { enabled?: unknown; mode?: unknown; team?: unknown }): void
}

/** A minimal Settings host: the persisted value is `live`, flipped by the test. */
function installSettings(ctx: Context, live: { enabled: boolean; mode?: string; team?: Record<string, unknown> }): () => SwitchHooks | undefined {
  let hooks: SwitchHooks | undefined
  ctx.provide('settings', {
    installSection: (_owner: Context, ns: string, _schema: unknown, value: unknown, callbacks: SwitchHooks) => {
      if (ns !== 'multi-root-remote-tools') return
      hooks = callbacks
      callbacks.setSource(() => live)
    },
  } as never)
  return () => hooks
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
  await world.ctx.plugin({ name: 'remote-switch-postadmission', inject, apply: (ctx: Context) => applyRemoteTools(ctx, config) })
  return { hooks, live }
}

/** The personal config the export needs: build env + binding with both directions. */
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

const exportArgs = {
  from: { environmentId: 'local', rootId: 'primary', relativePath: 'out.txt' },
  to: { environmentId: 'build', rootId: 'app', relativePath: 'exported.txt' },
}
const exportArgs2 = {
  from: { environmentId: 'local', rootId: 'primary', relativePath: 'out.txt' },
  to: { environmentId: 'build', rootId: 'app', relativePath: 'exported-2.txt' },
}
const localToLocal = {
  from: { environmentId: 'local', rootId: 'primary', relativePath: 'a' },
  to: { environmentId: 'local', rootId: 'primary', relativePath: 'b' },
}

const remoteStaging = (remote: FakeRemote) =>
  [...remote.files.keys()].filter(name => name.includes('.dsh-staging-'))

/** Bring the row up through the real switch and admit the copy path. */
async function switchOn(hooks: () => SwitchHooks | undefined, live: { enabled: boolean }): Promise<void> {
  live.enabled = true
  hooks()!.onChange()
  await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('ready')
  await expect.poll(rows).toEqual(['remote_bash', 'remote_copy'])
  await registerRemote(world!, 'build', 'app')
}

describe.skipIf(process.platform === 'win32')('remote-switch post-admission completion (ACC-REMOTE-021)', () => {
  gated(`an export parked inside the publish cleanup completes committed after the switch closes${gateSkipped}`, async () => {
    const personalPath = join(fixture.base, 'personal.json')
    writePersonalConfig(personalPath)
    const { hooks, live } = await mountRow({
      remote: { enabled: false, personalPath, credentialRoot: join(fixture.base, 'cred') },
      config: { enabled: false },
    })
    await expect.poll(() => hooks(), { timeout: 2_000 }).not.toBeUndefined()
    const remote = world!.remotes.get('build')!
    remote.directory('/srv/root')
    writeFileSync(join(fixture.workspace, 'out.txt'), 'export bytes\n')
    await switchOn(hooks, live)
    expect(probe.personalMounts).toBe(1)

    // Park the publish-cleanup remove: the hardlink already materialized the
    // target — final admission done, publish initiated — when the switch flips.
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const realRemove = remote.sftp.remove
    vi.spyOn(remote.sftp, 'remove').mockImplementationOnce(async (path: string) => {
      entered.resolve()
      await resume.promise
      return await realRemove(path)
    })
    const pending = world!.call('remote_copy', exportArgs) as Promise<{ status?: string; code?: string; stage?: string; staging?: string; bytes?: number }>
    await Promise.race([entered.promise, pending.then(result => { throw new Error(JSON.stringify(result)) })])

    // The REAL switch-off while the op is past its final admission.
    try {
      expect(remote.read('/srv/root/exported.txt')?.toString()).toBe('export bytes\n')
      expect(remoteStaging(remote)).toHaveLength(1)
      expect(probe.signals[0]!.aborted).toBe(false)
      live.enabled = false
      hooks()!.onChange()
      await expect.poll(() => probe.signals[0]!.aborted, { interval: 5, timeout: 600 }).toBe(true)
      await expect.poll(rows, { interval: 5, timeout: 250 }).toEqual([])
      expect(remoteStaging(remote)).toHaveLength(1)
    } finally { resume.resolve() }
    const outcome = await pending
    // In-flight work completes per its ORIGINAL admission: the cleanup remove
    // is cancellation-independent, the committed result is delivered intact.
    expect(outcome).toMatchObject({ status: 'committed', stage: 'cleanup', staging: 'removed' })
    await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('disabled')
    expect(rows()).toEqual([])
    expect(world!.stack.registry.remoteEnabled).toBe(false)

    // The publish was real: target exists on the remote, staging is gone.
    expect(remote.read('/srv/root/exported.txt')?.toString()).toBe('export bytes\n')
    expect(remoteStaging(remote)).toEqual([])

    // New operations refuse while off; the tool row is absent.
    expect(await world!.call('remote_copy', exportArgs2)).toMatchObject({ isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } })
    await expect(registerRemote(world!, 'build', 'app')).rejects.toMatchObject({ code: 'remote-unavailable' })

    // Re-enable: a FRESH control plane mounts — the same args are a NEW
    // operation (the committed file already exists, so no-replace refuses).
    live.enabled = true
    hooks()!.onChange()
    await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('ready')
    await expect.poll(rows).toEqual(['remote_bash', 'remote_copy'])
    expect(probe.personalMounts).toBe(2)
    await registerRemote(world!, 'build', 'app')
    expect(await world!.call('remote_copy', exportArgs)).toMatchObject({ status: 'failed', code: 'target-exists' })
    const second = await world!.call('remote_copy', exportArgs2) as { status?: string }
    expect(second.status).toBe('committed')
    expect(remote.read('/srv/root/exported-2.txt')?.toString()).toBe('export bytes\n')
    expect(remoteStaging(remote)).toEqual([])
    expect(remote.sftpCalls.filter(call => call.startsWith('hardlink')).length).toBe(2)
  })

  gated(`a publish mutation whose acknowledgement is lost reports unknown — never fabricated${gateSkipped}`, async () => {
    const personalPath = join(fixture.base, 'personal.json')
    writePersonalConfig(personalPath)
    const { hooks, live } = await mountRow({
      remote: { enabled: false, personalPath, credentialRoot: join(fixture.base, 'cred') },
      config: { enabled: false },
    })
    await expect.poll(() => hooks(), { timeout: 2_000 }).not.toBeUndefined()
    const remote = world!.remotes.get('build')!
    remote.directory('/srv/root')
    writeFileSync(join(fixture.workspace, 'out.txt'), 'export bytes\n')
    await switchOn(hooks, live)
    expect(probe.personalMounts).toBe(1)

    // Park the publish hardlink ON THE WIRE: its acknowledgement is lost when
    // the switch tears the tracked signal down.
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const realLink = remote.sftp.hardlink
    vi.spyOn(remote.sftp, 'hardlink').mockImplementationOnce(async (oldPath: string, newPath: string) => {
      entered.resolve()
      await resume.promise
      return await realLink(oldPath, newPath)
    })
    const pending = world!.call('remote_copy', exportArgs) as Promise<{ status?: string; code?: string; stage?: string; staging?: string; operationId: string; reconcileId?: string }>
    await Promise.race([entered.promise, pending.then(result => { throw new Error(JSON.stringify(result)) })])

    live.enabled = false
    hooks()!.onChange()

    // The abandoned waiter reports `unknown` — the outcome cannot be proven,
    // and the operation is never automatically retried.
    const outcome = await pending
    expect(outcome).toMatchObject({ status: 'unknown', code: 'connection-lost', stage: 'publish', staging: 'unknown' })
    expect(probe.signals[0]!.aborted).toBe(true)
    expect(outcome.reconcileId).toMatch(/^[a-f0-9-]{36}$/i)
    expect(outcome.reconcileId).toBe(outcome.operationId)
    expect(remoteStaging(remote)).toEqual(['/srv/root/.dsh-staging-' + outcome.operationId])
    await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('disabled')
    expect(rows()).toEqual([])

    // Releasing the parked wire call may still land the link — consistent
    // with `unknown`: the operator must reconcile via reconcileId, and the
    // staging object is left for that reconciliation.
    resume.resolve()
    await expect.poll(() => remote.read('/srv/root/exported.txt') !== undefined, { timeout: 2_000 }).toBe(true)
    expect(remoteStaging(remote).length).toBe(1)

    // New operations refuse while off; a fresh control plane mounts on
    // re-enable — nothing about the abandoned generation is reused.
    expect(await world!.call('remote_copy', localToLocal)).toMatchObject({ isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } })
    live.enabled = true
    hooks()!.onChange()
    await expect.poll(() => world!.stack.registry.remoteStatus.state, { timeout: 5_000 }).toBe('ready')
    await expect.poll(rows).toEqual(['remote_bash', 'remote_copy'])
    expect(probe.personalMounts).toBe(2)
    await registerRemote(world!, 'build', 'app')
    expect(probe.signals).toHaveLength(1)
    const again = await world!.call('remote_copy', exportArgs) as { status?: string; code?: string; operationId: string }
    expect(again.operationId).not.toBe(outcome.operationId)
    expect(remote.sftp.hardlink).toHaveBeenCalledTimes(1)
    // The reconciled operator sees the true post-state: the first op's link
    // DID land, so no-replace refuses — the result was honestly `unknown`.
    expect(again).toMatchObject({ status: 'failed', code: 'target-exists' })
  })
})
