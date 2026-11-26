/**
 * Live WSL Bridge evidence against the dedicated user-mode Ubuntu sshd fixture.
 * This source only runs when DSH_TEST_WSL_BRIDGE_FIXTURE explicitly describes
 * that synthetic fixture. It uses the real WSL probe, real installed Bridge,
 * real ACK, official Helper, real registry admission, and real SFTP. It is not
 * product admission evidence and does not claim a direct TLS stdin/stdout pipe.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { beforeAll, describe, expect, it } from 'vitest'
import Sessions, { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import type { SshCapability } from '../src/compat/dsh-version.ts'
import { requireHostSshArtifact } from '../src/compat/ssh-packages.ts'
import { openAuthorityStorage } from '../src/compat/authority-storage.ts'
import { createWindowsOpenSshPersonalOperations } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { createWslInitiator } from '../src/remote/initiator/wsl-bridge-runtime.ts'
import { probeWslRuntime, type WslRuntimeFacts } from '../src/remote/initiator/wsl-runtime.ts'
import { wslExecutable } from '../src/remote/initiator/wsl.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import type { SshInitiatorRuntime } from '../src/remote/initiator/contract.ts'
import type { HelperInstallResult } from '../src/remote/personal/operations.ts'
import { savePersonalConfig, toDeploymentManifest, type PersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { environmentDigest, parseDeploymentManifest, type DeploymentManifest, type RemoteEnvironment } from '../src/remote/manifest.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { remoteDomainSpec, REMOTE_TABLE_NAME } from '../src/remote/records.ts'
import { remoteBashTool } from '../src/remote/exec-tool.ts'
import { remoteCopyTool } from '../src/remote/transfer.ts'
import { lazySshExecBackend } from '../src/remote/ssh-exec-backend.ts'
import { SshEndpointVerifier } from '../src/remote/ssh-verifier.ts'
import type { RemoteControlPlane } from '../src/remote/plane.ts'
import { P_CREAT, P_EXCL, P_READ, P_WRITE } from '../src/remote/sftp.ts'
import type { storeIdentity } from '../src/authority/native.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'

const RAW = process.env.DSH_TEST_WSL_BRIDGE_FIXTURE
const liveDescribe = describe.skipIf(RAW === undefined || process.platform !== 'win32')
type Distro = 'Ubuntu' | 'Debian'
const distros: readonly Distro[] = ['Ubuntu', 'Debian']

const fixture = RAW === undefined ? {} as never : JSON.parse(RAW) as {
  readonly records: Record<Distro, {
    readonly node: string
    readonly ssh: string
    readonly bridge: { readonly id: string; readonly treeSha256: string }
  }>
  readonly windowsConfig: string
  readonly account: string
  readonly targetNode: string
  readonly workspace: string
  readonly hostKey: string
  readonly port: number
  readonly hostnames: Record<Distro, string>
}

const require = createRequire(import.meta.url)
const sshPackageJson = require.resolve('@deepseek-ai/dsh-ssh/package.json')
const sshVersion = (require(sshPackageJson) as { version: string }).version
const locations = Object.fromEntries([
  '@deepseek-ai/dsh-ssh',
  '@deepseek-ai/dsh-fs-ssh',
  '@deepseek-ai/dsh-subprocess-ssh',
  '@deepseek-ai/dsh-sandbox-ssh',
].map(name => {
  const manifest = require.resolve(`${name}/package.json`)
  return [name, { root: dirname(manifest), entry: require.resolve(name) }]
}))
const gate: Extract<SshCapability, { status: 'eligible' }> = { status: 'eligible', release: sshVersion, locations }
const logger = { debug: () => {}, warn: () => {} }
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

const environment = (distro: Distro, helper: PersonalEnvironment['helper'] = null): PersonalEnvironment => ({
  environmentId: 'fixture-box',
  platform: 'linux',
  endpoint: { hostname: fixture.hostnames[distro], port: fixture.port, user: fixture.account },
  credential: { kind: 'ssh-config', alias: 'fixture' },
  hostKey: fixture.hostKey,
  helper,
  exec: {
    shell: ['/bin/bash', '-c'], env: { PATH: '/usr/bin:/bin' }, maxTimeoutMs: 30_000,
    stdoutLimit: 1024 * 1024, stderrLimit: 1024 * 1024, terminateGraceMs: 2_000,
  },
  transfer: { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
})

async function installFixtureHelper(): Promise<HelperInstallResult & { protocol: number }> {
  const operations = createWindowsOpenSshPersonalOperations({ gate, testing: { configFile: fixture.windowsConfig } })
  const bridgeEnvironment = environment('Ubuntu')
  const installEnvironment: PersonalEnvironment = {
    ...bridgeEnvironment,
    endpoint: { ...bridgeEnvironment.endpoint, port: 32223 },
  }
  const probe = await operations.testConnection(installEnvironment)
  expect(probe.platform).toBe('linux')
  expect(probe.nodePath === undefined || probe.nodePath === fixture.targetNode).toBe(true)
  const installed = await operations.installHelper(installEnvironment, fixture.targetNode) as HelperInstallResult & { protocol: number }
  const artifact = requireHostSshArtifact(gate)
  expect(installed.protocol).toBe(3)
  expect(installed.sha256).toBe(artifact.sha256)
  expect(installed.integrity).toBe(2)
  expect(installed.treeSha256).toMatch(/^[0-9a-f]{64}$/u)
  return installed
}

function helperMetadata(installed: HelperInstallResult): NonNullable<PersonalEnvironment['helper']> {
  return {
    nodePath: fixture.targetNode,
    helperPath: installed.helperPath,
    sha256: installed.sha256,
    protocol: 3,
    integrity: 2,
    treeSha256: installed.treeSha256,
  }
}

function personalConfig(distro: Distro, primary: string, installed: HelperInstallResult): PersonalConfig {
  return {
    schemaVersion: 2,
    revision: 1,
    environments: [environment(distro, helperMetadata(installed))],
    bindings: [{
      primary,
      environmentId: 'fixture-box',
      rootId: 'app',
      path: fixture.workspace,
      actions: ['read', 'write', 'exec'],
      transfers: [
        { direction: 'import', peer: { environmentId: 'local', rootId: 'primary' } },
        { direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } },
      ],
    }],
  }
}

interface LiveRig {
  readonly distro: Distro
  readonly local: FixtureWorkspace
  readonly stack: RegistryStack
  readonly facts: WslRuntimeFacts
  readonly runtime: SshInitiatorRuntime
  readonly manifest: DeploymentManifest
  readonly remoteEnvironment: RemoteEnvironment
  readonly digest: string
  dispose(): Promise<void>
}

const trackedRuntimes: Array<{ readonly distribution: Distro; readonly runtime: SshInitiatorRuntime }> = []
const trackRuntime = (distribution: Distro, runtime: SshInitiatorRuntime): void => {
  trackedRuntimes.push({ distribution, runtime })
}
const untrackRuntime = (runtime: SshInitiatorRuntime): void => {
  const index = trackedRuntimes.findIndex(entry => entry.runtime === runtime)
  if (index >= 0) trackedRuntimes.splice(index, 1)
}
async function disposeTrackedRuntimes(distribution: Distro): Promise<void> {
  const entries = trackedRuntimes.filter(entry => entry.distribution === distribution)
  for (const entry of entries) untrackRuntime(entry.runtime)
  await Promise.allSettled(entries.map(async entry => { await entry.runtime.disposeAll() }))
}

const factsCache = new Map<Distro, Promise<WslRuntimeFacts>>()
function factsFor(distro: Distro): Promise<WslRuntimeFacts> {
  let facts = factsCache.get(distro)
  if (facts === undefined) {
    facts = probeWslRuntime({ distribution: distro, node: fixture.records[distro].node, ssh: fixture.records[distro].ssh })
    factsCache.set(distro, facts)
  }
  return facts
}

async function openRig(distro: Distro, installed: HelperInstallResult): Promise<LiveRig> {
  const local = createFixtureWorkspace(`wsl-bridge-live-${distro.toLowerCase()}`)
  let stack: RegistryStack | undefined
  try {
    const facts = await factsFor(distro)
    const personalPath = join(local.base, 'private', 'remote-personal.json')
    const credentialRoot = join(local.base, 'cred')
    const saved = await savePersonalConfig(personalPath, personalConfig(distro, local.workspace, installed), 0, undefined, facts.identity)
    await saveWindowsInitiatorSelection(personalPath, 0, { kind: 'wsl', distribution: distro })
    stack = await mountRegistryStack(join(local.base, 'store'), {
      remoteEnvironments: { enabled: true, personalPath, credentialRoot, wslRuntimePaths: fixture.records },
    }, {
      beforeGate: async ctx => {
        await ctx.plugin(Projections)
        await ctx.plugin(Sessions)
        await ctx.plugin(Policy, { mode: 'workspace-write', workspaceRoot: local.workspace })
      },
    })
    expect(stack.registry.authority.kind).toBe('active')
    expect(stack.registry.remoteInitiator).toEqual(facts.identity)
    expect(stack.registry.remoteManifestDigest).toBe(saved.digest)
    expect(stack.registry.remoteManifest?.personalInitiator).toEqual(facts.identity)
    expect(stack.registry.remoteStatus).toMatchObject({ state: 'platform-deferred', code: 'windows-initiator-runtime-wired' })
    const plane = (stack.registry as unknown as { remotePlane: RemoteControlPlane }).remotePlane
    expect((plane as unknown as { client?: unknown }).client).toBeUndefined()
    expect((plane as unknown as { server?: unknown }).server).toBeUndefined()
    await expect(handlePersonalEndpoint(stack.ctx, stack.registry, local.workspace, { endpoint: 'sshState', sessionId: 'live' }))
      .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    const runtime = stack.registry.remoteWslInitiatorRuntime
    expect(runtime).toBeDefined()
    expect(runtime!.capability.eligible).toBe(true)
    expect(runtime!.deployment).toEqual(stack.registry.remoteManifest)
    const manifest = stack.registry.remoteManifest!
    const remoteEnvironment = manifest.environments.find(entry => entry.environmentId === 'fixture-box')!
    trackRuntime(distro, runtime!)
    let disposed = false
    return {
      distro,
      local,
      stack,
      facts,
      runtime: runtime!,
      manifest,
      remoteEnvironment,
      digest: environmentDigest(remoteEnvironment),
      dispose: async () => {
        if (disposed) return
        disposed = true
        untrackRuntime(runtime!)
        try {
          await runtime!.disposeAll().catch(() => {})
          await stack!.dispose()
        } finally { local.dispose() }
      },
    }
  } catch (error) {
    if (stack !== undefined) await stack.dispose().catch(() => {})
    local.dispose()
    throw error
  }
}

async function openLiveToolHarness(rig: LiveRig) {
  const plane = (rig.stack.registry as unknown as { remotePlane: RemoteControlPlane }).remotePlane
  const medium = (rig.stack.registry as unknown as { medium?: ReturnType<typeof storeIdentity> }).medium
  expect(medium).toBeDefined()
  const domain = await openAuthorityStorage(rig.stack.ctx, medium!.root, remoteDomainSpec)
  const mutablePlane = plane as unknown as {
    state: unknown
    domain: unknown
    table: unknown
    refreshWindowsPersonal: () => Promise<void>
  }
  mutablePlane.domain = domain
  mutablePlane.table = domain.table(REMOTE_TABLE_NAME)
  mutablePlane.state = { state: 'ready' }
  mutablePlane.refreshWindowsPersonal = async () => {}

  const unsetVerifier = rig.stack.registry.setRemoteEndpointVerifier(new SshEndpointVerifier(rig.runtime))
  try {
    await rig.stack.registry.addRemote(rig.local.workspace, { environmentId: 'fixture-box', rootId: 'app' })
    const execBackend = lazySshExecBackend(rig.remoteEnvironment, rig.runtime, fixture.workspace)
    expect(execBackend).toBeDefined()
    const session = rig.stack.ctx.sessions.create(SessionId(`wsl-live-${randomUUID()}`), { meta: { cwd: rig.local.workspace } })
    const signal = new AbortController().signal
    const bash = remoteBashTool({
      registry: rig.stack.registry,
      backendFor: environmentId => environmentId === 'fixture-box' ? execBackend : undefined,
    })
    const copy = remoteCopyTool({ registry: rig.stack.registry, deps: { manager: rig.runtime } })
    return { session, signal, bash, copy, disposeVerifier: unsetVerifier }
  } catch (error) {
    unsetVerifier()
    throw error
  }
}

async function directRuntimeEvidence(rig: LiveRig): Promise<void> {
  const opened = await rig.runtime.open('fixture-box', fixture.workspace, rig.digest)
  expect(opened.hello).toMatchObject({
    protocol: 3,
    platform: 'linux',
    workspace: fixture.workspace,
    executable: fixture.targetNode,
  })
  const sftp = await rig.runtime.openSftp('fixture-box', undefined, rig.digest)
  const base = `${fixture.workspace}/dsh-wsl-live-${randomUUID()}`
  const path = `${base}.bin`
  const link = `${base}.link`
  const payload = Buffer.alloc(65_537)
  for (let index = 0; index < payload.length; index++) payload[index] = (index * 31) % 251
  try {
    const write = await sftp.client.open(path, P_WRITE | P_CREAT | P_EXCL, 0o600)
    await sftp.client.write(write, 0, payload)
    await sftp.client.fsync(write)
    await sftp.client.close(write)
    await sftp.client.hardlink(path, link)
    await expect(sftp.client.hardlink(path, link)).rejects.toThrow()
    const read = await sftp.client.open(link, P_READ)
    const echoed = await sftp.client.read(read, 0, payload.length)
    await sftp.client.close(read)
    expect(echoed.length).toBe(payload.length)
    expect(echoed.equals(payload)).toBe(true)
    expect(sha256(echoed)).toBe(sha256(payload))
  } finally {
    await sftp.client.remove(link).catch(() => {})
    await sftp.client.remove(path).catch(() => {})
  }
  await sftp.dispose()
  expect(rig.runtime.sftpGenerationOf('fixture-box')).toBe('stale')
  await opened.dispose()
  expect(rig.runtime.generationOf('fixture-box', fixture.workspace)).toBe('stale')
}

async function toolEvidence(rig: LiveRig): Promise<void> {
  const harness = await openLiveToolHarness(rig)
  const remoteCleanup: string[] = []
  try {
    const bashResult = await harness.bash.execute({
      environmentId: 'fixture-box', rootId: 'app', command: 'printf wsl-remote-bash-ok', timeoutMs: 10_000,
    }, { agent: { session: harness.session }, name: 'remote_bash', signal: harness.signal } as never)
    expect(bashResult).toMatchObject({ status: 'scope-exited', scope: 'confirmed', exitCode: 0, stdout: expect.stringContaining('wsl-remote-bash-ok') })

    const uploadSource = `wsl-live-source-${randomUUID()}.bin`
    const uploadTarget = `wsl-live-upload-${randomUUID()}.bin`
    const uploadPayload = Buffer.alloc(8_191)
    for (let index = 0; index < uploadPayload.length; index++) uploadPayload[index] = (index * 17) % 251
    writeFileSync(join(rig.local.workspace, uploadSource), uploadPayload, { mode: 0o600 })
    const uploadRequest = {
      from: { rootId: 'primary', relativePath: uploadSource },
      to: { environmentId: 'fixture-box', rootId: 'app', relativePath: uploadTarget },
    }
    const upload = await harness.copy.execute(uploadRequest, { agent: { session: harness.session }, name: 'remote_copy', signal: harness.signal } as never)
    expect(upload).toMatchObject({ status: 'committed', stage: 'cleanup' })
    const uploadPath = `${fixture.workspace}/${uploadTarget}`
    remoteCleanup.push(uploadPath)
    const sftp = await rig.runtime.openSftp('fixture-box', undefined, rig.digest)
    const readRemote = async (path: string, length: number): Promise<Buffer> => {
      const handle = await sftp.client.open(path, P_READ)
      try { return await sftp.client.read(handle, 0, length) }
      finally { await sftp.client.close(handle) }
    }
    const uploaded = await readRemote(uploadPath, uploadPayload.length)
    expect(uploaded.equals(uploadPayload)).toBe(true)
    expect(sha256(uploaded)).toBe(sha256(uploadPayload))
    writeFileSync(join(rig.local.workspace, uploadSource), 'replacement-must-not-publish')
    const uploadRefused = await harness.copy.execute(uploadRequest, { agent: { session: harness.session }, name: 'remote_copy', signal: harness.signal } as never)
    expect(uploadRefused).toMatchObject({ status: 'failed', code: 'target-exists', stage: 'preflight', staging: 'none' })
    expect((await readRemote(uploadPath, uploadPayload.length)).equals(uploadPayload)).toBe(true)

    const downloadSource = `wsl-live-download-source-${randomUUID()}.bin`
    const downloadTarget = `wsl-live-download-${randomUUID()}.bin`
    const downloadPayload = Buffer.alloc(8_193)
    for (let index = 0; index < downloadPayload.length; index++) downloadPayload[index] = (index * 19) % 251
    const downloadPath = `${fixture.workspace}/${downloadSource}`
    remoteCleanup.push(downloadPath)
    const write = await sftp.client.open(downloadPath, P_WRITE | P_CREAT | P_EXCL, 0o600)
    await sftp.client.write(write, 0, downloadPayload)
    await sftp.client.close(write)
    const downloadRequest = {
      from: { environmentId: 'fixture-box', rootId: 'app', relativePath: downloadSource },
      to: { environmentId: 'local', rootId: 'primary', relativePath: downloadTarget },
    }
    const download = await harness.copy.execute(downloadRequest, { agent: { session: harness.session }, name: 'remote_copy', signal: harness.signal } as never)
    expect(download).toMatchObject({ status: 'committed', stage: 'cleanup' })
    const downloaded = readFileSync(join(rig.local.workspace, downloadTarget))
    expect(downloaded.equals(downloadPayload)).toBe(true)
    expect(sha256(downloaded)).toBe(sha256(downloadPayload))

    const replacement = Buffer.alloc(downloadPayload.length)
    for (let index = 0; index < replacement.length; index++) replacement[index] = (index * 23) % 251
    const rewrite = await sftp.client.open(downloadPath, P_WRITE)
    await sftp.client.write(rewrite, 0, replacement)
    await sftp.client.close(rewrite)
    const downloadRefused = await harness.copy.execute(downloadRequest, { agent: { session: harness.session }, name: 'remote_copy', signal: harness.signal } as never)
    expect(downloadRefused).toMatchObject({ status: 'failed', code: 'target-exists', stage: 'preflight', staging: 'none' })
    expect(readFileSync(join(rig.local.workspace, downloadTarget)).equals(downloadPayload)).toBe(true)
  } finally {
    harness.disposeVerifier()
    if (remoteCleanup.length !== 0) {
      const sftp = await rig.runtime.openSftp('fixture-box', undefined, rig.digest).catch(() => undefined)
      for (const path of remoteCleanup) await sftp?.client.remove(path).catch(() => {})
    }
  }
}

function emptyManifest(identity: WindowsInitiatorIdentity, label: string): DeploymentManifest {
  return parseDeploymentManifest(JSON.stringify({
    schemaVersion: 1,
    configVersion: label,
    personalInitiator: identity,
    environments: [],
    bindings: [],
  }), '<wsl-live-empty>', { personal: true, windowsPrimary: true }).manifest
}

type Start = NonNullable<Parameters<typeof createWslInitiator>[0]['start']>
function realStart(children: ChildProcessWithoutNullStreams[]): Start {
  return (file, args, options) => {
    const child = spawn(file, [...args], options)
    children.push(child)
    return child
  }
}

const SCAN_BRIDGE_SOURCE = `const fs=require("node:fs");
const id=process.argv[1];
for (const pid of fs.readdirSync("/proc").filter(name=>/^[0-9]+$/.test(name))) {
  try {
    const parts=fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\\0").filter(Boolean);
    if (parts[0]!==process.execPath||parts[1]!=="-e"||parts.at(-2)!=="launch") continue;
    try {
      const payload=JSON.parse(parts.at(-1));
      if (payload&&payload.id===id) process.stdout.write(pid+"\\n");
    } catch {}
  } catch {}
}`

const KILL_BRIDGE_SOURCE = `const fs=require("node:fs");
const [pid,id]=process.argv.slice(1);
const parts=fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\\0").filter(Boolean);
if (parts[0]!==process.execPath||parts[1]!=="-e"||parts.at(-2)!=="launch") process.exit(2);
let payload;
try { payload=JSON.parse(parts.at(-1)) } catch { process.exit(3) }
if (!payload||payload.id!==id) process.exit(4);
process.kill(Number(pid),"SIGKILL");`

async function runWslNode(distro: Distro, node: string, source: string, args: readonly string[]): Promise<string> {
  return await new Promise((resolve, reject) => {
    execFile(wslExecutable(), ['--distribution', distro, '--exec', node, '-e', source, '--', ...args], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true,
    }, (error, stdout) => error === null ? resolve(stdout) : reject(error))
  })
}

async function scanBridgePids(distro: Distro, facts: WslRuntimeFacts, id: string): Promise<number[]> {
  const stdout = await runWslNode(distro, facts.node, SCAN_BRIDGE_SOURCE, [id])
  return stdout.split('\n').filter(line => line !== '').map(line => Number(line))
}

async function killExactBridge(distro: Distro, facts: WslRuntimeFacts, pid: number, id: string): Promise<void> {
  await runWslNode(distro, facts.node, KILL_BRIDGE_SOURCE, [String(pid), id])
}

liveDescribe('WSL Bridge live fixture runtime', () => {
  let installed: HelperInstallResult & { protocol: number }

  beforeAll(async () => {
    installed = await installFixtureHelper()
  }, 180_000)

  it.each(distros)('ACKs through the plane and executes direct plus admitted tool evidence on %s', async distro => {
    const rig = await openRig(distro, installed)
    try {
      await directRuntimeEvidence(rig)
      await toolEvidence(rig)
    } finally {
      await rig.dispose()
    }
  }, 300_000)

  it('refuses a Debian alias/endpoint mismatch before Helper or SFTP use', async () => {
    const distro: Distro = 'Debian'
    const facts = await factsFor(distro)
    const correct = toDeploymentManifest(personalConfig(distro, 'C:\\wsl-live-cross-primary', installed), '<wsl-live-cross>', facts.identity).manifest
    const tampered = structuredClone(correct)
    tampered.environments[0]!.personalIdentity!.hostname = fixture.hostnames.Ubuntu
    const backend = createWslInitiator({ facts, pin: fixture.records[distro].bridge, logger })
    trackRuntime(distro, backend.runtime)
    try {
      await backend.runtime.rebind(tampered)
      expect(backend.runtime.capability.eligible).toBe(true)
      const digest = environmentDigest(tampered.environments[0]!)
      await expect(backend.runtime.open('fixture-box', fixture.workspace, digest)).rejects.toMatchObject({ code: 'host-identity-unverifiable' })
      await expect(backend.runtime.openSftp('fixture-box', undefined, digest)).rejects.toMatchObject({ code: 'host-identity-unverifiable' })
    } finally {
      untrackRuntime(backend.runtime)
      await backend.runtime.disposeAll().catch(() => {})
    }
  }, 120_000)

  it.each(distros)('invalidates on a Host stdout cut and only recovers through an explicit rebind on %s', async distro => {
    await disposeTrackedRuntimes(distro)
    const facts = await factsFor(distro)
    const children: ChildProcessWithoutNullStreams[] = []
    const backend = createWslInitiator({ facts, pin: fixture.records[distro].bridge, logger, start: realStart(children) })
    trackRuntime(distro, backend.runtime)
    try {
      const manifest = emptyManifest(facts.identity, `wsl-live-stdout-${distro}`)
      await backend.runtime.rebind(manifest)
      expect(backend.runtime.capability.eligible).toBe(true)
      expect(children).toHaveLength(1)
      children[0]!.stdout.destroy()
      await expect.poll(() => backend.runtime.capability.eligible, { timeout: 8_000 }).toBe(false)
      const launched = children.length
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(children).toHaveLength(launched)
      await backend.runtime.rebind(manifest)
      expect(children).toHaveLength(launched + 1)
      expect(backend.runtime.capability.eligible).toBe(true)
    } finally {
      untrackRuntime(backend.runtime)
      await backend.runtime.disposeAll().catch(() => {})
    }
  }, 120_000)

  it.each(distros)('invalidates after SIGKILL of the exact verified guest Bridge process on %s', async distro => {
    await disposeTrackedRuntimes(distro)
    const facts = await factsFor(distro)
    const pin = fixture.records[distro].bridge
    await expect.poll(async () => (await scanBridgePids(distro, facts, pin.id)).length, { timeout: 8_000, interval: 250 }).toBe(0)
    const children: ChildProcessWithoutNullStreams[] = []
    const backend = createWslInitiator({ facts, pin, logger, start: realStart(children) })
    trackRuntime(distro, backend.runtime)
    try {
      await backend.runtime.rebind(emptyManifest(facts.identity, `wsl-live-kill-${distro}`))
      expect(backend.runtime.capability.eligible).toBe(true)
      expect(children).toHaveLength(1)
      const pids = await scanBridgePids(distro, facts, pin.id)
      expect(pids).toHaveLength(1)
      await killExactBridge(distro, facts, pids[0]!, pin.id)
      await expect.poll(() => backend.runtime.capability.eligible, { timeout: 8_000 }).toBe(false)
      expect(backend.runtime.capability).toEqual({ eligible: false, reason: 'wsl-bridge-unavailable' })
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(children).toHaveLength(1)
    } finally {
      untrackRuntime(backend.runtime)
      await backend.runtime.disposeAll().catch(() => {})
    }
  }, 120_000)
})
