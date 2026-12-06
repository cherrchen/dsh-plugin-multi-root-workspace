/**
 * Live WSL Bridge evidence against the dedicated user-mode Ubuntu sshd fixture.
 * This source only runs when DSH_TEST_WSL_BRIDGE_FIXTURE explicitly describes
 * that synthetic fixture. It uses the real WSL probe, real installed Bridge,
 * real ACK, official Helper, real registry admission, and real SFTP. It is not
 * product admission evidence and does not claim a direct TLS stdin/stdout pipe.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { beforeAll, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import type { SshCapability } from '../src/compat/dsh-version.ts'
import { requireHostSshArtifact } from '../src/compat/ssh-packages.ts'
import { createWindowsOpenSshInitiator, createWindowsOpenSshPersonalOperations } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { createWslInitiator } from '../src/remote/initiator/wsl-bridge-runtime.ts'
import { WSL_BRIDGE_HELPER_SHA256, WSL_BRIDGE_RELEASE } from '../src/remote/initiator/wsl-deployment.ts'
import { probeWslRuntime, type WslRuntimeFacts } from '../src/remote/initiator/wsl-runtime.ts'
import { decodeWslList, wslExecutable } from '../src/remote/initiator/wsl.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import type { SshInitiatorRuntime } from '../src/remote/initiator/contract.ts'
import type { HelperInstallResult } from '../src/remote/personal/operations.ts'
import { savePersonalConfig, toDeploymentManifest, type PersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { environmentDigest, parseDeploymentManifest, type DeploymentManifest, type RemoteEnvironment } from '../src/remote/manifest.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import type { RemoteControlPlane } from '../src/remote/plane.ts'
import { remoteBashTool } from '../src/remote/exec-tool.ts'
import { remoteCopyTool } from '../src/remote/transfer.ts'
import { lazySshExecBackend } from '../src/remote/ssh-exec-backend.ts'
import { SshEndpointVerifier } from '../src/remote/ssh-verifier.ts'
import { P_CREAT, P_EXCL, P_READ, P_WRITE } from '../src/remote/sftp.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'
import { SessionStore as Sessions, createTestSession } from './support/session.ts'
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
  readonly windowsPort?: number
  readonly windowsHostname?: string
  readonly hostnames: Record<Distro, string>
}

const windowsPort = fixture.windowsPort ?? 32223
const windowsHostname = (): string => fixture.windowsHostname ?? fixture.hostnames.Ubuntu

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

async function installWindowsFixtureHelper(): Promise<HelperInstallResult & { protocol: number }> {
  const operations = createWindowsOpenSshPersonalOperations({ gate, testing: { configFile: fixture.windowsConfig } })
  const bridgeEnvironment = environment('Ubuntu')
  const installEnvironment: PersonalEnvironment = {
    ...bridgeEnvironment,
    endpoint: { ...bridgeEnvironment.endpoint, hostname: windowsHostname(), port: windowsPort },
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

async function installBridgeFixtureHelper(): Promise<HelperInstallResult & { protocol: number }> {
  const distro = 'Ubuntu'
  const facts = await factsFor(distro)
  const { exec: _exec, ...uninstalled } = environment(distro)
  const { manifest } = toDeploymentManifest({
    schemaVersion: 2, revision: 0, environments: [uninstalled], bindings: [],
  }, '<wsl-live-install>', facts.identity)
  const runtime = createWslInitiator({ facts, pin: fixture.records[distro].bridge, logger }).runtime
  try {
    await runtime.rebind(manifest)
    expect(runtime.capability.eligible).toBe(true)
    const installed = await runtime.personalManagement!.installHelper!({ environmentId: 'fixture-box', nodePath: fixture.targetNode }, {
      signal: new AbortController().signal,
      assertCurrent: () => { expect(runtime.capability.eligible).toBe(true) },
    })
    expect(installed.protocol).toBe(3)
    expect(installed.integrity).toBe(2)
    expect(installed.nodePath).toBe(fixture.targetNode)
    expect(installed.sha256).toBe(WSL_BRIDGE_HELPER_SHA256)
    expect(installed.treeSha256).toMatch(/^[0-9a-f]{64}$/u)
    for (const guest of distros) {
      const artifact = await runWslNode(guest, fixture.records[guest].node, `
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const packageRoot = path.join(os.userInfo().homedir, '.dsh-wsl-bridge', process.argv[1], 'node_modules', '@deepseek-ai', 'dsh-ssh');
const version = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version;
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(path.join(packageRoot, 'lib', 'helper.js'))).digest('hex');
process.stdout.write(JSON.stringify({ version, sha256 }));
`, [fixture.records[guest].bridge.id])
      expect(JSON.parse(artifact)).toEqual({ version: WSL_BRIDGE_RELEASE, sha256: installed.sha256 })
    }
    return installed
  } finally {
    await runtime.disposeAll()
  }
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

interface LiveLifecycle {
  readonly children: ChildProcessWithoutNullStreams[]
  readonly diagnostics: string[]
}

interface LiveRig {
  readonly distro: Distro
  readonly local: FixtureWorkspace
  readonly personalPath: string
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

async function openRig(distro: Distro, installed: HelperInstallResult, lifecycle?: LiveLifecycle): Promise<LiveRig> {
  const local = createFixtureWorkspace(`wsl-bridge-live-${distro.toLowerCase()}`)
  let stack: RegistryStack | undefined
  try {
    const facts = await factsFor(distro)
    const personalPath = join(local.base, 'private', 'remote-personal.json')
    const credentialRoot = join(local.base, 'cred')
    const saved = await savePersonalConfig(personalPath, personalConfig(distro, local.workspace, installed), 0, undefined, facts.identity)
    await saveWindowsInitiatorSelection(personalPath, 0, { kind: 'wsl', distribution: distro })
    const wslInitiatorFactoryForTesting: typeof createWslInitiator | undefined = lifecycle === undefined ? undefined : options => createWslInitiator({
      ...options,
      start: realStart(lifecycle.children),
      logger: { ...options.logger, debug: message => { lifecycle.diagnostics.push(message) } },
    })
    stack = await mountRegistryStack(join(local.base, 'store'), {
      remoteEnvironments: { enabled: true, personalPath, credentialRoot, wslRuntimePaths: fixture.records },
    }, {
      beforeGate: async ctx => {
        await ctx.plugin(Projections)
        await ctx.plugin(Sessions)
        await ctx.plugin(Policy, { mode: 'workspace-write', workspaceRoot: local.workspace })
      },
      ...(wslInitiatorFactoryForTesting === undefined ? {} : { wslInitiatorFactoryForTesting }),
      windowsOpenSshFactoryForTesting: options => createWindowsOpenSshInitiator({ ...options, gate: options.gate ?? gate, testing: { configFile: fixture.windowsConfig } }),
    })
    expect(stack.registry.authority.kind).toBe('active')
    expect(stack.registry.remoteInitiator).toEqual(facts.identity)
    expect(stack.registry.remoteManifestDigest).toBe(saved.digest)
    expect(stack.registry.remoteManifest?.personalInitiator).toEqual(facts.identity)
    expect(stack.registry.remoteStatus).toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })
    const plane = (stack.registry as unknown as { remotePlane: RemoteControlPlane }).remotePlane
    expect(plane.client).toBeUndefined()
    const transport = plane as unknown as { server?: unknown; table?: unknown }
    expect(transport.server).toBeDefined()
    expect(transport.table).toBeDefined()
    // This alias-only rig must reject Link before it can touch the operator's SSH config.
    expect(existsSync(credentialRoot)).toBe(false)
    await expect(handlePersonalEndpoint(stack.ctx, stack.registry, local.workspace, { endpoint: 'sshConfigLink', sessionId: 'live' }))
      .rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    expect(existsSync(credentialRoot)).toBe(false)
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
      personalPath,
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
  const unsetVerifier = rig.stack.registry.setRemoteEndpointVerifier(new SshEndpointVerifier(rig.runtime))
  try {
    await rig.stack.registry.addRemote(rig.local.workspace, { environmentId: 'fixture-box', rootId: 'app' })
    const execBackend = lazySshExecBackend(rig.remoteEnvironment, rig.runtime, fixture.workspace)
    expect(execBackend).toBeDefined()
    const session = createTestSession(rig.stack.ctx, SessionId(`wsl-live-${randomUUID()}`), { meta: { cwd: rig.local.workspace } })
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

const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'"

const SCAN_HELPER_SOURCE = String.raw`const fs=require('node:fs');
const helper=process.argv[1];
for(const pid of fs.readdirSync('/proc').filter(name=>/^[1-9][0-9]*$/.test(name))){
  try{
    const args=fs.readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0');
    if(args.length!==4||args[0]!==process.execPath||args[1]!=='--disable-sigusr1'||args[2]!==helper||args[3]!=='') continue;
    const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');
    const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
    if(!/^[0-9]+$/.test(fields[19])) throw new Error('fixture-process-stat-invalid');
    if(fields[0]!=='Z'&&fields[0]!=='X') process.stdout.write(pid+':'+fields[19]+'\n');
  }catch(error){if(!['ENOENT','ESRCH','EACCES','EPERM'].includes(error.code)) throw error;}
}`

interface HelperIdentity {
  readonly pid: number
  readonly startTick: string
  readonly key: string
}

/** One bounded independent fixture SSH session; observer failures never expose argv, credentials, or fixture paths. */
async function fixtureSsh(source: string, args: readonly string[], timeoutMs = 8_000): Promise<string> {
  const command = [fixture.targetNode, '-e', source, '--', ...args].map(shellQuote).join(' ')
  return await new Promise<string>((resolve, reject) => {
    execFile(wslExecutable(), [
      '--distribution', 'Ubuntu', '--exec', fixture.records.Ubuntu.ssh,
      '-n', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ConnectTimeout=3', 'fixture', command,
    ], {
      encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true,
    }, (error, output) => {
      if (error !== null) {
        reject(new Error(`fixture-observer-ssh-failed: ${String(error.code ?? 'timeout')}`))
        return
      }
      resolve(output as string)
    })
  })
}

async function scanOfficialHelpersOnce(installed: HelperInstallResult): Promise<Map<string, HelperIdentity>> {
  const stdout = await fixtureSsh(SCAN_HELPER_SOURCE, [installed.helperPath])
  const helpers = new Map<string, HelperIdentity>()
  for (const line of stdout.split('\n').filter(entry => entry !== '')) {
    const match = /^([1-9][0-9]*):([0-9]+)$/u.exec(line)
    if (match === null) throw new Error('fixture-helper-scan-invalid')
    const pid = Number(match[1])
    const startTick = match[2]!
    const key = `${pid}:${startTick}`
    if (helpers.has(key)) throw new Error('fixture-helper-scan-duplicate')
    helpers.set(key, { pid, startTick, key })
  }
  return helpers
}

/** Fresh independent fixture SSH scan of the official Helper identity; transport errors are never process absence. */
async function scanOfficialHelpers(installed: HelperInstallResult): Promise<Map<string, HelperIdentity>> {
  try {
    return await scanOfficialHelpersOnce(installed)
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('fixture-observer-ssh-failed:')) throw error
    return await scanOfficialHelpersOnce(installed)
  }
}

const SCAN_HELPER_IDENTITY_SOURCE = String.raw`const fs=require('node:fs'); const [pid,tick]=process.argv.slice(1); if(!/^[1-9][0-9]*$/.test(pid)||!/^[0-9]+$/.test(tick)) throw new Error('fixture-process-identity-invalid'); let stat; try { stat=fs.readFileSync('/proc/'+pid+'/stat','utf8'); } catch(e){if(e.code!=='ENOENT'&&e.code!=='ESRCH')throw e;} if(stat===undefined){process.stdout.write('exited');}else{const f=stat.slice(stat.lastIndexOf(')')+2).split(' ');if(!/^[0-9]+$/.test(f[19]))throw new Error('fixture-process-stat-invalid');process.stdout.write(f[19]!==tick||f[0]==='Z'||f[0]==='X'?'exited':'alive');}`

interface HelperExitObservation {
  readonly exited: boolean
  readonly outcome: 'exited' | 'last-seen-alive' | 'unknown'
  readonly elapsedMs: number
  readonly probeErrors: number
}

async function waitForOfficialHelperExit(identity: HelperIdentity, injectionStarted: number): Promise<HelperExitObservation> {
  const deadline = injectionStarted + 32_000
  let probeErrors = 0
  let lastSuccessfulAlive = false
  const observation = (outcome: HelperExitObservation['outcome']): HelperExitObservation => ({
    exited: outcome === 'exited',
    outcome,
    elapsedMs: Math.round(performance.now() - injectionStarted),
    probeErrors,
  })
  for (;;) {
    let remaining = Math.floor(deadline - performance.now())
    if (remaining <= 0) return observation(lastSuccessfulAlive ? 'last-seen-alive' : 'unknown')
    try {
      const output = await fixtureSsh(SCAN_HELPER_IDENTITY_SOURCE, [String(identity.pid), identity.startTick], Math.min(5_000, remaining))
      const completedBeforeDeadline = performance.now() < deadline
      if (output === 'exited') {
        if (completedBeforeDeadline) return observation('exited')
      } else if (output === 'alive') {
        if (completedBeforeDeadline) lastSuccessfulAlive = true
      } else {
        throw new Error('fixture-helper-identity-scan-invalid')
      }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('fixture-observer-ssh-failed:')) throw error
      probeErrors += 1
    }
    remaining = Math.floor(deadline - performance.now())
    if (remaining <= 0) return observation(lastSuccessfulAlive ? 'last-seen-alive' : 'unknown')
    await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)))
  }
}

interface WslDistributionState {
  readonly name: string
  readonly state: string
  readonly version: string
}

async function selectedWslDistributionStates(): Promise<WslDistributionState[]> {
  const stdout = await new Promise<Buffer>((resolve, reject) => {
    execFile(wslExecutable(), ['--list', '--verbose'], {
      encoding: 'buffer', timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true,
    }, (error, output) => error === null ? resolve(output as Buffer) : reject(error))
  })
  const rows: WslDistributionState[] = []
  for (const line of decodeWslList(stdout).replace(/\r\n/gu, '\n').split('\n').filter(entry => entry !== '').slice(1)) {
    const row = /^(?:\* |  )([^\r\n]+)$/u.exec(line)
    if (row === null) continue
    const columns = row[1]!.split(/[ \t]{2,}/u)
    if (columns.length !== 3) continue
    const [name, state, version] = columns as [string, string, string]
    if (name === 'Ubuntu' || name === 'Debian') rows.push({ name, state, version })
  }
  if (!rows.some(row => row.name === 'Ubuntu') || !rows.some(row => row.name === 'Debian')) throw new Error('fixture-wsl-state-invalid')
  return rows
}

const formatWslStates = (rows: readonly WslDistributionState[]): string => rows.map(row => `${row.name}:${row.state}/${row.version}`).join(',')

async function terminateDebian(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(wslExecutable(), ['--terminate', 'Debian'], { timeout: 15_000, windowsHide: true }, error => error === null ? resolve() : reject(error))
  })
}

async function assertUbuntuFixturePorts(): Promise<void> {
  const endpoints = [{ host: windowsHostname(), port: windowsPort }, { host: fixture.hostnames.Ubuntu, port: fixture.port }]
  const source = `const endpoints=JSON.parse(process.argv[1]);
let remaining=endpoints.length,failed=false;
for(const endpoint of endpoints){
  const socket=require("node:net").connect(endpoint);
  socket.setTimeout(2000);
  const finish=ok=>{socket.destroy();failed||=!ok;if(--remaining===0&&failed)process.exit(1)};
  socket.once("connect",()=>finish(true));
  socket.once("timeout",()=>finish(false));
  socket.once("error",()=>finish(false));
}`
  await runWslNode('Ubuntu', fixture.records.Ubuntu.node, source, [JSON.stringify(endpoints)])
}

type LifecycleState = 'ack-only' | 'idle-helper' | 'in-flight'
type LifecycleEvent = 'sigkill' | 'stdout-cut' | 'terminate'
type LiveOpened = Awaited<ReturnType<SshInitiatorRuntime['open']>>
type DoneObservation = Promise<{ rejected: boolean; value?: unknown; error?: unknown }>

interface LifecyclePreparation {
  readonly opened?: LiveOpened
  readonly identity?: HelperIdentity
  readonly doneResult?: DoneObservation
}

async function startLiveFlight(opened: LiveOpened): Promise<{ doneResult: DoneObservation }> {
  const confined = await opened.sandbox.confine(['/bin/sleep', '90'], { mode: 'workspace-write', workspaceRoot: fixture.workspace, sessionId: 'wsl-live-lifecycle' })
  const handle = opened.subprocess.spawn({
    argv: confined.argv,
    cwd: fixture.workspace,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
    graceMs: 1000,
  }) as unknown as { started: Promise<void>; done: Promise<{ exitCode: number | null }> }
  expect(handle.started).toBeInstanceOf(Promise)
  await handle.started
  let doneSettled = false
  const doneResult: DoneObservation = handle.done.then(
    value => ({ rejected: false, value }),
    error => ({ rejected: true, error }),
  ).then(result => {
    doneSettled = true
    return result
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(doneSettled).toBe(false)
  return { doneResult }
}

async function prepareLifecycleState(rig: LiveRig, installed: HelperInstallResult, state: LifecycleState): Promise<LifecyclePreparation> {
  if (state === 'ack-only') return {}
  const before = await scanOfficialHelpers(installed)
  const opened = await rig.runtime.open('fixture-box', fixture.workspace, rig.digest)
  const after = await scanOfficialHelpers(installed)
  const added = [...after.values()].filter(entry => !before.has(entry.key))
  expect(added).toHaveLength(1)
  const identity = added[0]!
  if (state === 'idle-helper') return { opened, identity }
  return { opened, identity, ...(await startLiveFlight(opened)) }
}

async function runLifecycleLossCase(distro: Distro, event: LifecycleEvent, state: LifecycleState, installed: HelperInstallResult): Promise<void> {
  await disposeTrackedRuntimes(distro)
  const facts = await factsFor(distro)
  const pin = fixture.records[distro].bridge
  if (event === 'sigkill') {
    await expect.poll(async () => (await scanBridgePids(distro, facts, pin.id)).length, { timeout: 8_000, interval: 250 }).toBe(0)
  }
  const lifecycle: LiveLifecycle = { children: [], diagnostics: [] }
  const rig = await openRig(distro, installed, lifecycle)
  const originalDigest = rig.stack.registry.remoteManifestDigest
  expect(originalDigest).toMatch(/^[0-9a-f]{64}$/u)
  expect(lifecycle.children).toHaveLength(1)
  let replacementRuntime: SshInitiatorRuntime | undefined
  let recovered = false
  try {
    const preparation = await prepareLifecycleState(rig, installed, state)
    let bridgePid: number | undefined
    if (event !== 'stdout-cut') {
      const pids = await scanBridgePids(distro, facts, pin.id)
      expect(pids).toHaveLength(1)
      bridgePid = pids[0]
    }
    const statesBefore = event === 'terminate' ? await selectedWslDistributionStates() : undefined
    const immediatelyBefore = await scanOfficialHelpers(installed)
    if (preparation.identity !== undefined) expect(immediatelyBefore.has(preparation.identity.key)).toBe(true)

    const injectionStarted = performance.now()
    if (event === 'sigkill') await killExactBridge(distro, facts, bridgePid!, pin.id)
    else if (event === 'stdout-cut') lifecycle.children[0]!.stdout.destroy()
    else await terminateDebian()
    const helperExit = preparation.identity === undefined ? undefined : waitForOfficialHelperExit(preparation.identity, injectionStarted)
    void helperExit?.catch(() => {})

    await expect.poll(() => rig.runtime.capability.eligible, { timeout: 8_000, interval: 100 }).toBe(false)
    await expect.poll(() => rig.stack.registry.remoteStatus.code, { timeout: 8_000, interval: 100 }).toBe('windows-initiator-runtime-unavailable')
    const lossCode = rig.stack.registry.remoteStatus.code
    expect(rig.runtime.capability).toEqual({ eligible: false, reason: 'wsl-bridge-unavailable' })
    expect(rig.stack.registry.remoteWslInitiatorRuntime).toBeUndefined()
    expect(rig.stack.registry.remoteInitiator).toBeUndefined()
    expect(rig.stack.registry.remoteManifest).toBeUndefined()
    expect(rig.stack.registry.remoteManifestDigest).toBeUndefined()
    expect(rig.stack.registry.remoteStatus.state).toBe('platform-deferred')
    if (preparation.opened !== undefined) expect(() => preparation.opened!.assertAlive()).toThrow()
    if (preparation.doneResult !== undefined) expect(await preparation.doneResult).toMatchObject({ rejected: true })

    await expect.poll(() => lifecycle.diagnostics.filter(message => message.startsWith('wsl-bridge-close-local-')).join(','), { timeout: 3_000, interval: 50 })
      .toBe('wsl-bridge-close-local-unknown')
    const closeDiagnostic = lifecycle.diagnostics.find(message => message.startsWith('wsl-bridge-close-local-'))!
    const childrenAtLoss = lifecycle.children.length
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(lifecycle.children).toHaveLength(childrenAtLoss)
    await expect(rig.stack.registry.withRemoteOperation({ session: undefined, toolName: 'remote_bash', purpose: 'exec', endpoints: [] }, () => { throw new Error('admitted') }))
      .rejects.toMatchObject({ code: 'remote-unavailable' })
    expect(lifecycle.children).toHaveLength(childrenAtLoss)

    let statesAfterLoss: readonly WslDistributionState[] | undefined
    if (event === 'terminate') {
      await expect.poll(async () => (await selectedWslDistributionStates()).find(row => row.name === 'Debian')?.state, { timeout: 8_000, interval: 250 }).toMatch(/^stopped$/iu)
      statesAfterLoss = await selectedWslDistributionStates()
      expect(statesAfterLoss.find(row => row.name === 'Ubuntu')?.state).toMatch(/^running$/iu)
      await scanOfficialHelpers(installed)
    }

    const exitObservation = helperExit === undefined ? undefined : await helperExit
    if (exitObservation !== undefined) {
      console.info(`W3C-OBSERVE distro=${distro} event=${event} state=${state} helper=${preparation.identity?.key ?? '-'} outcome=${exitObservation.outcome} elapsedMs=${exitObservation.elapsedMs} probeErrors=${exitObservation.probeErrors}`)
    }

    await rig.stack.registry.refreshRemotePersonal()
    const replacement = rig.stack.registry.remoteWslInitiatorRuntime
    replacementRuntime = replacement
    expect(replacement).toBeDefined()
    expect(replacement).not.toBe(rig.runtime)
    expect(replacement!.capability.eligible).toBe(true)
    expect(rig.stack.registry.remoteInitiator).toEqual(rig.facts.identity)
    expect(rig.stack.registry.remoteManifestDigest).toBe(originalDigest)
    expect(rig.stack.registry.remoteStatus).toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })
    expect(lifecycle.children).toHaveLength(childrenAtLoss + 1)
    const childrenBeforeRetiredRebind = lifecycle.children.length
    await rig.runtime.rebind(rig.manifest)
    expect(lifecycle.children).toHaveLength(childrenBeforeRetiredRebind)
    expect(rig.runtime.capability.eligible).toBe(false)

    let recoveryCheck = 'not-required'
    if (event === 'terminate') {
      if (state === 'ack-only') {
        const reopened = await replacement!.open('fixture-box', fixture.workspace, rig.digest)
        expect(reopened.hello).toMatchObject({ protocol: 3, platform: 'linux', workspace: fixture.workspace })
        await reopened.dispose()
        recoveryCheck = 'helper-open'
      } else {
        const sftp = await replacement!.openSftp('fixture-box', undefined, rig.digest)
        expect(await sftp.client.realpath(fixture.workspace)).toBe(fixture.workspace)
        await sftp.dispose()
        recoveryCheck = 'sftp-realpath'
      }
      await assertUbuntuFixturePorts()
    }
    recovered = true
    const statesAfterRefresh = event === 'terminate' ? await selectedWslDistributionStates() : undefined
    if (statesAfterRefresh !== undefined) expect(statesAfterRefresh.find(row => row.name === 'Debian')?.state).toMatch(/^running$/iu)
    console.info(`W3C-LIVE distro=${distro} event=${event} state=${state} helper=${preparation.identity?.key ?? '-'} elapsedMs=${exitObservation?.elapsedMs ?? '-'} probeErrors=${exitObservation?.probeErrors ?? '-'} loss=${lossCode}/${rig.runtime.capability.eligible ? 'eligible' : 'wsl-bridge-unavailable'} close=${closeDiagnostic} noLaunchBeforeRefresh=true recovered=${recovered} recoveryCheck=${recoveryCheck}${statesBefore === undefined ? '' : ` wslBefore=${formatWslStates(statesBefore)}`}${statesAfterLoss === undefined ? '' : ` wslAfterLoss=${formatWslStates(statesAfterLoss)}`}${statesAfterRefresh === undefined ? '' : ` wslAfterRefresh=${formatWslStates(statesAfterRefresh)}`}`)
    if (exitObservation !== undefined) expect(exitObservation).toMatchObject({ exited: true, outcome: 'exited' })
  } finally {
    if (replacementRuntime !== undefined) await replacementRuntime.disposeAll().catch(() => {})
    await rig.dispose()
  }
}

const lifecycleStates: readonly { readonly state: LifecycleState; readonly label: string }[] = [
  { state: 'ack-only', label: 'ACK-only' },
  { state: 'idle-helper', label: 'idle Helper' },
  { state: 'in-flight', label: 'in-flight process' },
]

liveDescribe('WSL Bridge live fixture runtime', () => {
  let installed: HelperInstallResult & { protocol: number }

  beforeAll(async () => {
    installed = await installBridgeFixtureHelper()
  }, 180_000)

  it.each(distros)('ACKs the current owner generation and executes direct and admitted tool evidence on %s', async distro => {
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

  it.each(distros.flatMap(distro => lifecycleStates.map(entry => ({ distro, ...entry }))))(
    'fails closed and recovers after SIGKILL with $label on $distro',
    async ({ distro, state }) => { await runLifecycleLossCase(distro, 'sigkill', state, installed) },
    150_000,
  )

  it.each(distros)(
    'fails closed and recovers after a stdout cut with idle Helper on %s',
    async distro => { await runLifecycleLossCase(distro, 'stdout-cut', 'idle-helper', installed) },
    150_000,
  )

  // Terminate stops every process in the selected distro; opt in only for this isolated fixture Debian, never a shared or personal distro.
  it.skipIf(process.env.DSH_TEST_WSL_BRIDGE_TERMINATE !== 'Debian').each(lifecycleStates)(
    'fails closed and recovers after Debian terminate with $label',
    async ({ state }) => { await runLifecycleLossCase('Debian', 'terminate', state, installed) },
    180_000,
  )

  it.each(distros)('rejects a foreign deployment pin on %s', async distro => {
    await disposeTrackedRuntimes(distro)
    const facts = await factsFor(distro)
    const foreign: Distro = distro === 'Ubuntu' ? 'Debian' : 'Ubuntu'
    const pin = fixture.records[foreign].bridge
    const children: ChildProcessWithoutNullStreams[] = []
    const launches: string[][] = []
    const backend = createWslInitiator({
      facts,
      pin,
      logger,
      start: (file, args, options) => {
        launches.push([...args])
        return realStart(children)(file, args, options)
      },
    })
    trackRuntime(distro, backend.runtime)
    try {
      await backend.runtime.rebind(emptyManifest(facts.identity, `wsl-live-wrong-pin-${distro}`))
      expect(backend.runtime.capability.eligible).toBe(false)
      expect(backend.runtime.capability.reason).toBe('wsl-bridge-unavailable')
      expect(backend.runtime.deployment.configVersion).toBe('unavailable')
      expect(children).toHaveLength(1)
      expect(launches).toHaveLength(1)
      expect(launches[0]?.slice(0, 2)).toEqual(['--distribution', distro])
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(children).toHaveLength(1)
      expect(launches).toHaveLength(1)
      expect(await scanBridgePids(distro, facts, pin.id)).toEqual([])
      expect(await scanBridgePids(distro, facts, fixture.records[distro].bridge.id)).toEqual([])
      console.info(`W3C-PIN distro=${distro} foreign=${foreign} eligible=false children=${children.length} crossFallback=false`)
    } finally {
      untrackRuntime(backend.runtime)
      await backend.runtime.disposeAll().catch(() => {})
    }
  }, 120_000)

  it('retires live generations across Ubuntu, Debian and Windows OpenSSH selection changes', async () => {
    const windowsInstalled = await installWindowsFixtureHelper()
    interface SwitchGeneration {
      readonly label: string
      readonly runtime: SshInitiatorRuntime
      readonly manifest: DeploymentManifest
      readonly opened: LiveOpened
      readonly doneResult?: DoneObservation
    }

    const openSwitchFlight = async (label: string, runtime: SshInitiatorRuntime, manifest: DeploymentManifest, startFlight = true): Promise<SwitchGeneration> => {
      const remoteEnvironment = manifest.environments.find(entry => entry.environmentId === 'fixture-box')!
      const opened = await runtime.open('fixture-box', fixture.workspace, environmentDigest(remoteEnvironment))
      if (!startFlight) return { label, runtime, manifest, opened }
      const { doneResult } = await startLiveFlight(opened)
      return { label, runtime, manifest, opened, doneResult }
    }

    const rig = await openRig('Ubuntu', installed)
    const registry = rig.stack.registry
    const runtimes = new Set<SshInitiatorRuntime>([rig.runtime])
    try {
      const ref = { environmentId: 'fixture-box', rootId: 'app' }
      const session = createTestSession(rig.stack.ctx, SessionId(`wsl-live-switch-${randomUUID()}`), { meta: { cwd: rig.local.workspace } })
      const request = { session, toolName: 'remote_bash', purpose: 'exec' as const, endpoints: [ref] }
      const plane = (registry as unknown as { remotePlane: RemoteControlPlane }).remotePlane
      const register = async (runtime: SshInitiatorRuntime): Promise<void> => {
        const off = registry.setRemoteEndpointVerifier(new SshEndpointVerifier(runtime))
        try { await registry.addRemote(rig.local.workspace, ref) } finally { off() }
      }
      await register(rig.runtime)
      let current = await openSwitchFlight('Ubuntu', rig.runtime, rig.manifest)
      expect(registry.remoteInitiator).toEqual(rig.facts.identity)
      let configRevision = 1
      let sidecarRevision = 1
      const chain = ['Debian', 'Ubuntu', 'windows-openssh', 'Debian'] as const
      const observeFlight = async (doneResult: DoneObservation): Promise<'lost' | 'terminated' | 'pending'> => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const outcome = await Promise.race([
            doneResult,
            new Promise<'pending'>(resolve => {
              timer = setTimeout(() => resolve('pending'), 3_000)
            }),
          ])
          if (outcome === 'pending') return 'pending'
          if (!outcome.rejected) expect((outcome.value as { exitCode: number | null }).exitCode).not.toBe(0)
          return outcome.rejected ? 'lost' : 'terminated'
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }
      for (const [step, target] of chain.entries()) {
        const outgoing = current
        const previousInitiator = registry.remoteInitiator
        const finalDestination = step === chain.length - 1
        const configDistro: Distro = target === 'windows-openssh' ? 'Ubuntu' : target
        const effectiveIdentity = target === 'windows-openssh'
          ? { kind: 'windows-openssh' as const }
          : (await factsFor(target)).identity
        const nextConfig = structuredClone(personalConfig(configDistro, rig.local.workspace, target === 'windows-openssh' ? windowsInstalled : installed))
        nextConfig.revision = configRevision + 1
        if (target === 'windows-openssh') {
          nextConfig.environments[0]!.endpoint = { ...nextConfig.environments[0]!.endpoint, hostname: windowsHostname(), port: windowsPort }
        }
        const saved = await savePersonalConfig(rig.personalPath, nextConfig, configRevision, undefined, effectiveIdentity)
        configRevision = nextConfig.revision
        await saveWindowsInitiatorSelection(
          rig.personalPath,
          sidecarRevision,
          target === 'windows-openssh' ? { kind: 'windows-openssh' } : { kind: 'wsl', distribution: target },
        )
        sidecarRevision += 1
        expect(() => plane.validateWindowsAdmissionCurrent()).toThrow(expect.objectContaining({ code: 'config-digest-mismatch' }))
        await registry.refreshRemotePersonal()

        expect(registry.remoteStatus).toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })
        expect(registry.remoteInitiator).toEqual(effectiveIdentity)
        expect(registry.remoteInitiator).not.toBe(previousInitiator)
        expect(Object.isFrozen(registry.remoteInitiator)).toBe(true)
        expect(registry.remoteManifestDigest).toBe(saved.digest)
        const publishedEnvironment = registry.remoteManifest!.environments.find(entry => entry.environmentId === 'fixture-box')!
        expect(publishedEnvironment.connection.host).toBe('fixture')
        expect(publishedEnvironment.personalIdentity).toMatchObject({
          hostname: target === 'windows-openssh' ? windowsHostname() : fixture.hostnames[configDistro],
          port: target === 'windows-openssh' ? windowsPort : fixture.port,
        })
        await expect(registry.withRemoteOperation(request, () => { throw new Error('admitted stale grant') }))
          .rejects.toMatchObject({ code: 'endpoint-withheld' })

        await expect.poll(() => outgoing.runtime.generationOf('fixture-box', fixture.workspace), { timeout: 5_000, interval: 100 }).toBe('stale')
        expect(outgoing.runtime.capability.eligible).toBe(false)
        await outgoing.runtime.rebind(outgoing.manifest)
        expect(outgoing.runtime.capability.eligible).toBe(false)
        await expect(outgoing.runtime.open('fixture-box', fixture.workspace, environmentDigest(outgoing.manifest.environments[0]!))).rejects.toThrow()
        expect(outgoing.doneResult).toBeDefined()
        const flight = await observeFlight(outgoing.doneResult!)

        const runtime = target === 'windows-openssh' ? registry.remoteWindowsOpenSshInitiatorRuntime : registry.remoteWslInitiatorRuntime
        expect(runtime).toBeDefined()
        expect(runtime).not.toBe(outgoing.runtime)
        runtimes.add(runtime!)
        await register(runtime!)
        await expect(registry.withRemoteOperation(request, operation => operation.endpoints.map(endpoint => endpoint.environmentId))).resolves.toEqual(['fixture-box'])
        current = await openSwitchFlight(target, runtime!, registry.remoteManifest!, !finalDestination)
        console.info(`W3C-SWITCH from=${outgoing.label} to=${target} old=stale flight=${flight} digest=${registry.remoteManifestDigest?.slice(0, 12) ?? '-'} admission=old-withheld,new-admitted`)
      }
    } finally {
      await Promise.allSettled([...runtimes].map(async runtime => { await runtime.disposeAll() }))
      await rig.dispose()
    }
  }, 300_000)

  it('rejects late genuine WSL ACK publication and recovers owner and follower only after explicit refresh', async () => {
    type HostRole = 'owner' | 'follower'
    interface HeldAck {
      readonly arrived: PromiseWithResolvers<SshInitiatorRuntime>
      readonly release: PromiseWithResolvers<void>
    }
    interface HeldPair {
      readonly owner: HeldAck
      readonly follower: HeldAck
    }
    interface CapturedRuntime {
      readonly runtime: SshInitiatorRuntime
      retired: boolean
    }

    const local = createFixtureWorkspace('wsl-ack-reread')
    const personalPath = join(local.base, 'private', `ack-reread-${randomUUID()}.json`)
    const storeRoot = join(local.base, 'ack-reread-store')
    const initial = personalConfig('Ubuntu', local.workspace, installed)

    const activeGates: Partial<Record<HostRole, HeldAck>> = {}
    const armedPairs: HeldPair[] = []
    const pendingRefreshes: Promise<void>[] = []
    const ownerCaptured: CapturedRuntime[] = []
    const followerCaptured: CapturedRuntime[] = []
    const factoryFor = (role: HostRole, captured: CapturedRuntime[]): typeof createWslInitiator => options => {
      const backend = createWslInitiator(options)
      const runtime = backend.runtime
      const record: CapturedRuntime = { runtime, retired: false }
      captured.push(record)
      const originalRetire = runtime.retireInitiator.bind(runtime)
      runtime.retireInitiator = () => {
        record.retired = true
        originalRetire()
      }
      const original = runtime.rebind.bind(runtime)
      runtime.rebind = async manifest => {
        await original(manifest)
        const held = activeGates[role]
        if (manifest !== undefined && runtime.capability.eligible && held !== undefined) {
          held.arrived.resolve(runtime)
          await held.release.promise
        }
      }
      return backend
    }
    const armAckGates = (): HeldPair => {
      const pair: HeldPair = {
        owner: { arrived: Promise.withResolvers(), release: Promise.withResolvers() },
        follower: { arrived: Promise.withResolvers(), release: Promise.withResolvers() },
      }
      activeGates.owner = pair.owner
      activeGates.follower = pair.follower
      armedPairs.push(pair)
      return pair
    }
    const disarmAckGates = (): void => {
      activeGates.owner = undefined
      activeGates.follower = undefined
    }
    const bounded = async <T>(promise: Promise<T>, label: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          promise,
          new Promise<T>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`${label}-timeout`)), 30_000)
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    const registryConfig = {
      remoteEnvironments: {
        enabled: true,
        personalPath,
        credentialRoot: join(local.base, 'cred'),
        wslRuntimePaths: fixture.records,
      },
    }
    let owner: RegistryStack | undefined
    let follower: RegistryStack | undefined
    try {
      await savePersonalConfig(personalPath, initial, 0, undefined, { kind: 'windows-openssh' })
      await saveWindowsInitiatorSelection(personalPath, 0, { kind: 'windows-openssh' })
      owner = await mountRegistryStack(storeRoot, registryConfig, {
        wslInitiatorFactoryForTesting: factoryFor('owner', ownerCaptured),
        windowsOpenSshFactoryForTesting: options => createWindowsOpenSshInitiator({ ...options, gate: options.gate ?? gate }),
      })
      await expect.poll(() => owner!.registry.authority.kind, { timeout: 10_000, interval: 50 }).toBe('active')
      follower = await mountRegistryStack(storeRoot, registryConfig, {
        wslInitiatorFactoryForTesting: factoryFor('follower', followerCaptured),
        windowsOpenSshFactoryForTesting: options => createWindowsOpenSshInitiator({ ...options, gate: options.gate ?? gate }),
      })
      await expect.poll(() => follower!.registry.authority.kind, { timeout: 10_000, interval: 50 }).toBe('follower')
      expect(owner.registry.authority.kind).toBe('active')
      await Promise.all([owner.registry.refreshRemotePersonal(), follower.registry.refreshRemotePersonal()])
      expect(owner.registry.remoteInitiator).toEqual({ kind: 'windows-openssh' })
      expect(follower.registry.remoteInitiator).toEqual({ kind: 'windows-openssh' })
      expect(owner.registry.remoteManifestDigest).toBe(follower.registry.remoteManifestDigest)
      await expect.poll(() => owner!.registry.remoteStatus, { timeout: 8_000, interval: 100 }).toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })
      await expect.poll(() => follower!.registry.remoteStatus, { timeout: 8_000, interval: 100 }).toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })

      let configRevision = 1
      let sidecarRevision = 1
      await saveWindowsInitiatorSelection(personalPath, sidecarRevision, { kind: 'wsl', distribution: 'Ubuntu' })
      sidecarRevision += 1
      const ownerPlane = (owner.registry as unknown as { remotePlane: RemoteControlPlane }).remotePlane
      const followerPlane = (follower.registry as unknown as { remotePlane: RemoteControlPlane }).remotePlane
      const ownerTable = (ownerPlane as unknown as { table?: unknown }).table
      expect(ownerTable).toBeDefined()

      const runHeldPhase = async (
        kind: 'sidecar-aba' | 'config-revision',
        capturedOwnerOffset: number,
        capturedFollowerOffset: number,
        mutateProtected: () => Promise<void>,
      ): Promise<void> => {
        const pair = armAckGates()
        const refreshes = [owner!.registry.refreshRemotePersonal(), follower!.registry.refreshRemotePersonal()]
        pendingRefreshes.push(...refreshes)
        try {
          await bounded(Promise.all([pair.owner.arrived.promise, pair.follower.arrived.promise]), `${kind}-ack-arrival`)
          for (const stack of [owner!, follower!]) {
            expect(stack.registry.remoteStatus).toMatchObject({ state: 'platform-deferred', code: 'windows-initiator-resolving' })
            expect(stack.registry.remoteManifest).toBeUndefined()
            expect(stack.registry.remoteManifestDigest).toBeUndefined()
            expect(stack.registry.remoteWslInitiatorRuntime).toBeUndefined()
          }
          await mutateProtected()
          pair.owner.release.resolve()
          pair.follower.release.resolve()
          await Promise.all(refreshes)
        } catch (error) {
          pair.owner.release.resolve()
          pair.follower.release.resolve()
          await Promise.allSettled(refreshes)
          throw error
        } finally {
          disarmAckGates()
        }
        for (const stack of [owner!, follower!]) {
          expect(stack.registry.remoteStatus.code).toBe('personal-config-conflict')
          expect(stack.registry.remoteStatus.state).toBe('platform-deferred')
          expect(stack.registry.remoteManifest).toBeUndefined()
          expect(stack.registry.remoteManifestDigest).toBeUndefined()
          expect(stack.registry.remoteWslInitiatorRuntime).toBeUndefined()
          await expect(stack.registry.withRemoteOperation({ session: undefined, toolName: 'remote_bash', purpose: 'exec', endpoints: [] }, () => { throw new Error('admitted') }))
            .rejects.toMatchObject({ code: 'remote-unavailable' })
        }
        expect((ownerPlane as unknown as { table?: unknown }).table).toBe(ownerTable)
        expect(followerPlane.client).toBeUndefined()
        const ownerPhase = ownerCaptured.slice(capturedOwnerOffset)
        const followerPhase = followerCaptured.slice(capturedFollowerOffset)
        expect(ownerPhase).toHaveLength(1)
        expect(followerPhase).toHaveLength(1)
        expect(ownerPhase[0]!.retired).toBe(true)
        expect(followerPhase[0]!.retired).toBe(true)
        expect(ownerPhase[0]!.runtime.capability.eligible).toBe(false)
        expect(followerPhase[0]!.runtime.capability.eligible).toBe(false)
      }

      await runHeldPhase('sidecar-aba', 0, 0, async () => {
        await saveWindowsInitiatorSelection(personalPath, sidecarRevision, { kind: 'wsl', distribution: 'Debian' })
        sidecarRevision += 1
        await saveWindowsInitiatorSelection(personalPath, sidecarRevision, { kind: 'wsl', distribution: 'Ubuntu' })
        sidecarRevision += 1
      })
      console.info(`W3C-ACK-REREAD kind=sidecar-aba owner=personal-config-conflict follower=personal-config-conflict retired=true`)

      const ownerOffset = ownerCaptured.length
      const followerOffset = followerCaptured.length
      await runHeldPhase('config-revision', ownerOffset, followerOffset, async () => {
        const ubuntuIdentity = (await factsFor('Ubuntu')).identity
        const changed = structuredClone(personalConfig('Ubuntu', local.workspace, installed))
        changed.revision = configRevision + 1
        const transfer = changed.environments[0]!.transfer
        changed.environments[0]!.transfer = {
          maxBytes: transfer?.maxBytes ?? 64 * 1024 * 1024,
          timeoutMs: (transfer?.timeoutMs ?? 120_000) + 1,
        }
        await savePersonalConfig(personalPath, changed, configRevision, undefined, ubuntuIdentity)
        configRevision = changed.revision
      })
      console.info(`W3C-ACK-REREAD kind=config-revision owner=personal-config-conflict follower=personal-config-conflict retired=true`)

      disarmAckGates()
      await owner.registry.refreshRemotePersonal()
      await follower.registry.refreshRemotePersonal()
      await expect.poll(() => owner.registry.remoteStatus, { timeout: 8_000, interval: 100 }).toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })
      await expect.poll(() => follower.registry.remoteStatus, { timeout: 8_000, interval: 100 }).toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })
      expect(owner.registry.remoteManifestDigest).toBeDefined()
      expect(owner.registry.remoteManifestDigest).toBe(follower.registry.remoteManifestDigest)
      expect(owner.registry.remoteWslInitiatorRuntime).toBeDefined()
      expect(follower.registry.remoteWslInitiatorRuntime).toBeDefined()
      expect(owner.registry.remoteWslInitiatorRuntime).not.toBe(follower.registry.remoteWslInitiatorRuntime)
      expect(owner.registry.remoteInitiator).not.toBe(follower.registry.remoteInitiator)
      expect(owner.registry.remoteInitiator).toEqual((await factsFor('Ubuntu')).identity)
      expect(follower.registry.remoteInitiator).toEqual((await factsFor('Ubuntu')).identity)
      expect(ownerPlane.client).toBeUndefined()
      expect((ownerPlane as unknown as { table?: unknown }).table).toBeDefined()
      expect((followerPlane as unknown as { table?: unknown }).table).toBeUndefined()
      expect(followerPlane.client?.epoch).toBe(owner.registry.epoch)
      await expect(follower.registry.remoteList(local.workspace)).resolves.toMatchObject({
        epoch: owner.registry.epoch,
        manifestDigest: owner.registry.remoteManifestDigest,
        grants: [],
      })

      expect(owner.registry.authority.kind).toBe('active')
      expect(follower.registry.authority.kind).toBe('follower')
      expect(follower.registry.epoch).toBe(owner.registry.epoch)
      const snapshot = await follower.registry.refresh(local.workspace)
      expect(Array.isArray(snapshot)).toBe(true)
      expect(follower.registry.epoch).toBe(owner.registry.epoch)
    } finally {
      for (const pair of armedPairs) {
        pair.owner.release.resolve()
        pair.follower.release.resolve()
      }
      disarmAckGates()
      await Promise.allSettled(pendingRefreshes)
      if (follower !== undefined) await follower.dispose().catch(() => {})
      if (owner !== undefined) await owner.dispose().catch(() => {})
      await Promise.allSettled([...ownerCaptured, ...followerCaptured].map(async ({ runtime }) => { await runtime.disposeAll() }))
      local.dispose()
    }
  }, 300_000)
})
