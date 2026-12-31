/**
 * Fault-injection live evidence over the REAL official SSH stack: host-key
 * rotation recovery, a mid-transfer connection kill, the orphaned-remote-child
 * probe, and the registry-level rollback drill (revoke → historical reference
 * refuses → re-admit recovers). Gated on DSH_MULTI_ROOT_SSH_LIVE — the same
 * deployment as remote-ssh.live.e2e.ts.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { ChildProcess } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import { runRemoteCommand, type RemoteExecutionBackend } from '../src/remote/exec.ts'
import { runRemoteCopy, type RemoteCopyDeps } from '../src/remote/transfer.ts'
import { SshEnvironmentManager } from '../src/remote/ssh-environment.ts'
import { sshExecBackend } from '../src/remote/ssh-exec-backend.ts'
import { SshEndpointVerifier } from '../src/remote/ssh-verifier.ts'
import type { DeploymentManifest } from '../src/remote/manifest.ts'
import { relayBudget, relayMiB, relayTestTimeoutMs, withRelayEvidence } from './support/relay-fault-evidence.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'
import { SessionStore as Sessions, createTestSession } from './support/session.ts'
const LIVE = process.env.DSH_MULTI_ROOT_SSH_LIVE
const liveDescribe = describe.skipIf(LIVE === undefined || process.platform === 'win32')
const live = LIVE === undefined ? {} as never : JSON.parse(readFileSync(LIVE, 'utf8')) as {
  hostKey: string; account: string; buildHost: string; xferHost: string; xferAccount?: string
  nodePath: string; helperPath: string; helperSha256: string
  workspaceApp: string; workspaceLib: string; outsideSentinel: string
}

const logger = { debug: (m: string) => console.debug(m), warn: (m: string) => console.warn(m) }

const base = () => mkdtempSync(join(tmpdir(), 'remote-faults-live-'))
const sessionOf = (stack: RegistryStack, workspace: string, seq: number) =>
  createTestSession(stack.ctx, SessionId(`fault-${seq}`), { meta: { cwd: workspace } })
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })
// Keep process handles from this test only. A host alias is not ownership:
// never signal unrelated sessions or interpret a descriptor as a regex.
const children = new Set<ChildProcess>()
const spawnChannel = channel('child_process')
function observe(message: unknown) {
  const child = (message as { process: ChildProcess }).process
  children.add(child)
  child.once('close', () => children.delete(child))
}
function killBuildSsh() {
  const owned = [...children].filter(child => child.spawnfile === 'ssh'
    && child.spawnargs.at(-2) === live.buildHost
    && (child.spawnargs.includes('-M') || child.spawnargs.at(-1) === 'sftp'))
  if (!owned.length) throw new Error('no test SSH connection to interrupt')
  for (const child of owned) {
    if (!child.kill('SIGKILL')) throw new Error('SSH fault injection failed')
  }
}

function manifest(overrides: (env: Record<string, unknown>) => Record<string, unknown> = env => env): DeploymentManifest {
  const helperEnv = (environmentId: string, root: string, namespace: string) => overrides({
    environmentId, platform: 'linux', account: live.account, hostKey: live.hostKey,
    namespace, transport: 'helper', helper: { sha256: live.helperSha256, protocol: 3 },
    connection: { host: live.buildHost, nodePath: live.nodePath, helperPath: live.helperPath, workspace: root },
    exec: { shell: ['/bin/bash', '-c'], env: { PATH: '/usr/bin:/bin' }, maxTimeoutMs: 60_000, stdoutLimit: 8 * 1024, stderrLimit: 4 * 1024, terminateGraceMs: 2_000 },
    transfer: { ...relayBudget },
    credentialIsolation: 'unattested',
  })
  return {
    schemaVersion: 1, configVersion: 'fault-1',
    environments: [
      helperEnv('vps-app', live.workspaceApp, 'ns-app'),
      overrides({
        environmentId: 'vps-xfer', platform: 'linux', account: live.xferAccount ?? 'dshxfer',
        hostKey: live.hostKey, namespace: 'ns-xfer', transport: 'sftp', helper: null,
        connection: { host: live.xferHost }, transfer: { ...relayBudget },
        credentialIsolation: 'unattested',
      }),
    ] as never,
    bindings: [
      { primary: '', environmentId: 'vps-app', rootId: 'app', path: live.workspaceApp, actions: ['read', 'write', 'exec'], transfers: [
        { direction: 'export', peer: { environmentId: 'vps-xfer', rootId: 'import' } },
      ] },
      { primary: '', environmentId: 'vps-xfer', rootId: 'import', path: '/import', actions: ['read', 'write'], transfers: [
        { direction: 'import', peer: { environmentId: 'local', rootId: 'primary' } },
        { direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } },
        { direction: 'import', peer: { environmentId: 'vps-app', rootId: 'app' } },
      ] },
    ] as never,
  }
}

const stacks: RegistryStack[] = []
const managers: SshEnvironmentManager[] = []
const dirs: string[] = []
beforeEach(() => { spawnChannel.subscribe(observe) })
afterEach(async () => {
  spawnChannel.unsubscribe(observe)
  children.clear()
  for (const stack of stacks.splice(0).reverse()) await stack.dispose()
  for (const manager of managers.splice(0).reverse()) await manager.disposeAll().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function mount(overrides?: (env: Record<string, unknown>) => Record<string, unknown>, log = logger) {
  const root = base(); dirs.push(root)
  const workspace = join(root, 'ws'); mkdirSync(workspace)
  const m = manifest(overrides)
  for (const binding of m.bindings) binding.primary = workspace
  const manifestPath = join(root, 'manifest.json'); writeFileSync(manifestPath, JSON.stringify(m)); chmodSync(manifestPath, 0o600)
  const manager = new SshEnvironmentManager({ manifest: m, logger: log, allowUnattestedForTesting: true }); managers.push(manager)
  const stack = await mountRegistryStack(join(root, 'store'), {
    remoteEnvironments: { enabled: true, manifestPath },
  }, {
    // This suite creates its own private manifest as the invoking user.
    allowUserOwnedRemoteManifestForTesting: true,
    beforeGate: async ctx => {
      await ctx.plugin(Projections); await ctx.plugin(Sessions)
      await ctx.plugin(Policy, { mode: 'workspace-write', workspaceRoot: workspace })
    },
  })
  stacks.push(stack)
  const { state, reason } = stack.registry.remoteStatus
  expect(state, reason?.match(/cannot listen for registry Hosts|EPERM|EACCES|EADDRINUSE|ENOENT/)?.[0]).toBe('ready')
  stack.registry.setRemoteEndpointVerifier(new SshEndpointVerifier(manager))
  const backends = new Map<string, RemoteExecutionBackend>()
  return {
    stack, manager, manifest: m, workspace,
    openBackend: async (environmentId: string) => {
      const environment = m.environments.find(e => e.environmentId === environmentId)!
      backends.set(environmentId, sshExecBackend(environment, await manager.open(environmentId), manager)!)
    },
    run: (request: Record<string, unknown>, seq = 1) => runRemoteCommand(
      stack.registry, (id: string) => backends.get(id),
      { session: sessionOf(stack, workspace, seq), environmentId: 'vps-app', rootId: 'app', command: 'true', timeoutMs: 60_000, ...request } as never,
      'remote_bash', new AbortController().signal,
    ),
    copy: (request: Record<string, unknown>, seq: number, onStage?: RemoteCopyDeps['onStage'], signal?: AbortSignal) => runRemoteCopy(
      stack.registry, { manager, onStage }, {
        session: sessionOf(stack, workspace, seq),
        from: { environmentId: 'local', rootId: 'primary', relativePath: 'a.txt' },
        to: { environmentId: 'vps-xfer', rootId: 'import', relativePath: 'fault.txt' },
        ...request,
      } as never, 'remote_copy', signal ?? new AbortController().signal,
    ),
    listing: async (environmentId: string, dir: string) => {
      const env = await manager.openSftp(environmentId)
      return (await env.client.readdir(dir)).map(entry => entry.name)
    },
  }
}

liveDescribe('real-stack fault injection and rollback', () => {
  it('host-key rotation: wrong fingerprint refuses, corrected manifest recovers', async () => {
    const wrong = await mount(env => env.environmentId === 'vps-app' ? { ...env, hostKey: `SHA256:${'C'.repeat(43)}` } : env)
    await expect(wrong.manager.open('vps-app')).rejects.toMatchObject({ code: 'host-key-mismatch' })

    const recovered = await mount()
    await expect(recovered.manager.open('vps-app')).resolves.toBeDefined()
    await recovered.stack.registry.addRemote(recovered.workspace, { environmentId: 'vps-app', rootId: 'app' })
    const list = await recovered.stack.registry.remoteList(recovered.workspace)
    expect(list.grants.some(g => g.environmentId === 'vps-app' && g.state === 'registered')).toBe(true)
  }, 120_000)

  it('mid-transfer connection kill: never committed, stale generation replaced, no destination residue', () => withRelayEvidence(async trace => {
    trace.step('mount')
    const m = await mount(undefined, { debug() {}, warn() {} })
    trace.step('registerSource')
    await m.stack.registry.addRemote(m.workspace, { environmentId: 'vps-app', rootId: 'app' })
    trace.step('registerDestination')
    await m.stack.registry.addRemote(m.workspace, { environmentId: 'vps-xfer', rootId: 'import' })
    trace.step('open')
    await m.openBackend('vps-app')
    trace.step('seed')
    const seeded = await m.run({ command: `head -c ${relayMiB}M /dev/urandom > big.bin && echo seeded` })
    trace.step('checkSeed')
    expect(seeded).toMatchObject({ status: 'scope-exited', exitCode: 0 })

    const generationBefore = m.manager.generationOf('vps-app')
    let interrupted = false
    trace.step('copy')
    const killed = await m.copy({
      from: { environmentId: 'vps-app', rootId: 'app', relativePath: 'big.bin' },
      to: { environmentId: 'vps-xfer', rootId: 'import', relativePath: 'killed-relay.bin' },
    }, 2, stage => {
      trace.callback(stage)
      if (stage !== 'staging') return
      killBuildSsh()
      interrupted = true
      trace.interrupted()
    })
    trace.returned(killed)
    trace.step('checkInterrupt')
    expect(interrupted).toBe(true)
    trace.step('checkCommit')
    expect(killed.status).not.toBe('committed')
    trace.step('checkStatus')
    expect(['unknown', 'failed', 'cancelled']).toContain(killed.status)

    // The killed connection is stale; the next open must be a fresh
    // generation. The upstream child-close event races our check — poll until
    // the corpse is detected rather than assuming a fixed latency.
    trace.step('reopen')
    for (let i = 0; i < 100 && m.manager.generationOf('vps-app') === generationBefore; i++) {
      await m.manager.open('vps-app').catch(() => {})
      if (m.manager.generationOf('vps-app') !== generationBefore) break
      await sleep(50)
    }
    expect(m.manager.generationOf('vps-app')).not.toBe(generationBefore)
    // The destination never published the killed name and left no staging file.
    trace.step('list')
    const names = await m.listing('vps-xfer', '/import')
    trace.step('checkTarget')
    expect(names).not.toContain('killed-relay.bin')
    trace.step('checkResidue')
    expect(names.filter(name => name.startsWith('.dsh-staging-'))).toEqual([])
    trace.step('cleanup')
    await m.run({ command: 'rm -f big.bin' }, 3)
  }), relayTestTimeoutMs)

  it('in-flight abort: cancelling mid-transfer never commits and cleans staging', async () => {
    const m = await mount()
    await m.stack.registry.addRemote(m.workspace, { environmentId: 'vps-app', rootId: 'app' })
    await m.stack.registry.addRemote(m.workspace, { environmentId: 'vps-xfer', rootId: 'import' })
    await m.openBackend('vps-app')
    const seeded = await m.run({ command: 'head -c 24M /dev/urandom > big2.bin && echo seeded' })
    expect(seeded, JSON.stringify(seeded)).toMatchObject({ status: 'scope-exited', exitCode: 0 })
    // A leftover from an earlier run would fail preflight before staging.
    const purge = await m.manager.openSftp('vps-xfer')
    await purge.client.remove('/import/cancel-relay.bin').catch(() => {})

    const abort = new AbortController()
    // 'staging' fires only after the stream finishes; arm the abort at the
    // preflight boundary so it lands inside the read loop's aborted check.
    const cancelled = await m.copy({
      from: { environmentId: 'vps-app', rootId: 'app', relativePath: 'big2.bin' },
      to: { environmentId: 'vps-xfer', rootId: 'import', relativePath: 'cancel-relay.bin' },
    }, 9, async stage => { if (stage === 'preflight') setTimeout(() => abort.abort(), 150).unref() }, abort.signal)
    // The loop throws RemoteCopyError('cancelled') through the generic catch:
    // status 'failed' with code 'cancelled' — the 'cancelled' status is only
    // produced by the post-verify admission-changed path.
    expect(cancelled, JSON.stringify(cancelled)).toMatchObject({ status: 'failed', code: 'cancelled' })

    const names = await m.listing('vps-xfer', '/import')
    expect(names).not.toContain('cancel-relay.bin')
    expect(names.filter(name => name.startsWith('.dsh-staging-'))).toEqual([])
    await m.run({ command: 'rm -f big2.bin' }, 10)
  }, 240_000)

  it('killing the ssh session leaves no orphaned remote child', async () => {
    const m = await mount()
    await m.stack.registry.addRemote(m.workspace, { environmentId: 'vps-app', rootId: 'app' })
    await m.openBackend('vps-app')
    const orphan = m.run({ command: 'sleep 45' }, 4)
    await sleep(400)
    killBuildSsh()
    const result = await orphan
    expect(result.status, JSON.stringify(result)).not.toBe('scope-exited')

    // A fresh connection proves sshd reaped the dead session's process group.
    await m.openBackend('vps-app')
    const check = await m.run({ command: 'pgrep -x sleep || echo clean' }, 5)
    expect(check.status === 'scope-exited' || check.status === 'exited' ? check.stdout : '', JSON.stringify(check)).toContain('clean')
  }, 240_000)

  it('rollback drill: revoke refuses historical references, re-admit recovers', async () => {
    const m = await mount()
    writeFileSync(join(m.workspace, 'a.txt'), 'rollback-payload\n')
    await m.stack.registry.addRemote(m.workspace, { environmentId: 'vps-xfer', rootId: 'import' })
    // A leftover from an earlier interrupted run must not poison the drill.
    const purge = await m.manager.openSftp('vps-xfer')
    await purge.client.remove('/import/fault.txt').catch(() => {})
    await purge.client.remove('/import/fault-again.txt').catch(() => {})
    const admitted = await m.copy({}, 6)
    expect(admitted, JSON.stringify(admitted)).toMatchObject({ status: 'committed' })

    // Rollback: revoke the registration — the previously admitted reference
    // is history now and must be refused, not cached.
    await m.stack.registry.removeRemote(m.workspace, { environmentId: 'vps-xfer', rootId: 'import' })
    const refused = await m.copy({}, 7)
    expect(refused).toMatchObject({ status: 'failed', code: 'endpoint-not-registered' })

    await m.stack.registry.addRemote(m.workspace, { environmentId: 'vps-xfer', rootId: 'import' })
    // Re-admission restores admission; the publish itself still refuses to
    // overwrite the committed name, so the proof lands under a fresh name.
    const readmitted = await m.copy({ to: { environmentId: 'vps-xfer', rootId: 'import', relativePath: 'fault-again.txt' } }, 8)
    expect(readmitted, JSON.stringify(readmitted)).toMatchObject({ status: 'committed' })
    const env = await m.manager.openSftp('vps-xfer')
    await env.client.remove('/import/fault.txt').catch(() => {})
    await env.client.remove('/import/fault-again.txt').catch(() => {})
  }, 180_000)
})
