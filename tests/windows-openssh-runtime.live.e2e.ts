/**
 * Live Windows OpenSSH backend evidence against the dedicated user-mode Ubuntu fixture.
 * This composition uses the real backend, real System32 OpenSSH children, the real
 * official Helper protocol and real SFTP. It never runs unless the caller explicitly
 * supplies the fixture description; it is not product admission evidence.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import Sessions, { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import type { SshCapability } from '../src/compat/dsh-version.ts'
import { loadHostSshProtocol, requireHostSshArtifact } from '../src/compat/ssh-packages.ts'
import { openAuthorityStorage } from '../src/compat/authority-storage.ts'
import { createWindowsOpenSshInitiator, createWindowsOpenSshPersonalOperations, windowsOpenSshExec } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { helperEntryCurrentPath, type HelperInstallResult } from '../src/remote/personal/operations.ts'
import { clientPskPlan } from '../src/compat/ssh-stream-ciphers.ts'
import { openWindowsOpenSshControl } from '../src/remote/initiator/windows-openssh-control.ts'
import { spawnWindowsOpenSsh, windowsOpenSshFixtureOptions, windowsOpenSshSessionArgs } from '../src/remote/initiator/windows-openssh.ts'
import { P_CREAT, P_EXCL, P_READ, P_WRITE } from '../src/remote/sftp.ts'
import { savePersonalConfig, toDeploymentManifest, type PersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { remoteDomainSpec, REMOTE_TABLE_NAME } from '../src/remote/records.ts'
import { remoteBashTool } from '../src/remote/exec-tool.ts'
import { remoteCopyTool } from '../src/remote/transfer.ts'
import { lazySshExecBackend } from '../src/remote/ssh-exec-backend.ts'
import { SshEndpointVerifier } from '../src/remote/ssh-verifier.ts'
import type { RemoteControlPlane } from '../src/remote/plane.ts'
import type { storeIdentity } from '../src/authority/native.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'
import { mountRegistryStack } from './support/registry-stack.ts'

const RAW = process.env.DSH_TEST_WINDOWS_OPENSSH_FIXTURE
const liveDescribe = describe.skipIf(RAW === undefined || process.platform !== 'win32')
const fixture = RAW === undefined ? {} as never : JSON.parse(RAW) as {
  readonly config: string
  readonly alias: string
  readonly node: string
  readonly workspace: string
  readonly account: string
  readonly hostname: string
  readonly port: number
  readonly hostKey: string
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

type StreamName = 'stdin' | 'stdout' | 'stderr' | 'control' | 'terminal'
type Prepared = {
  readonly id: string
  readonly streams: Partial<Record<StreamName, { readonly path: string; readonly capability: string }>>
}
type Outcome = { readonly exitCode: number | null; readonly signal: string | null }
type Done = { readonly outcome: Outcome }

const logger = { debug: () => {}, warn: () => {} }
const environment = (helper: PersonalEnvironment['helper'] = null): PersonalEnvironment => ({
  environmentId: 'fixture-box',
  platform: 'linux',
  endpoint: { hostname: fixture.hostname, port: fixture.port, user: fixture.account },
  credential: { kind: 'ssh-config', alias: fixture.alias },
  hostKey: fixture.hostKey,
  helper,
  exec: {
    shell: ['/bin/bash', '-c'], env: { PATH: '/usr/bin:/bin' }, maxTimeoutMs: 30_000,
    stdoutLimit: 1024 * 1024, stderrLimit: 1024 * 1024, terminateGraceMs: 2_000,
  },
  transfer: { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
})

interface TracedChild {
  readonly child: ChildProcessWithoutNullStreams
  readonly relay: boolean
  heartbeats: number
}

function tracedStart(children: TracedChild[]): typeof spawnWindowsOpenSsh {
  return (file, args) => {
    const child = spawnWindowsOpenSsh(file, args)
    const relay = typeof args.at(-1) === 'string' && args.at(-1)!.includes('process.stdin.pipe(socket)')
    const traced: TracedChild = { child, relay, heartbeats: 0 }
    if (!relay) {
      const stdin = child.stdin as unknown as { write: (...args: unknown[]) => unknown }
      const write = stdin.write.bind(child.stdin)
      stdin.write = (...writeArgs: unknown[]) => {
        if (typeof writeArgs[0] === 'string' && writeArgs[0].includes('"method":"heartbeat"')) traced.heartbeats++
        if (Buffer.isBuffer(writeArgs[0]) && writeArgs[0].includes(Buffer.from('"method":"heartbeat"'))) traced.heartbeats++
        return write(...writeArgs)
      }
    }
    children.push(traced)
    return child
  }
}

let installedCache: (HelperInstallResult & { protocol: number }) | undefined
async function installFixtureHelper(testing: { configFile: string; start: typeof spawnWindowsOpenSsh }) {
  const operations = createWindowsOpenSshPersonalOperations({ gate, testing })
  const probe = await operations.testConnection(environment())
  expect(probe.platform).toBe('linux')
  expect(probe.nodePath === undefined || probe.nodePath === fixture.node).toBe(true)
  if (installedCache === undefined) installedCache = await operations.installHelper(environment(), fixture.node)
  const installed = installedCache
  const artifact = requireHostSshArtifact(gate)
  expect(installed.protocol).toBe(3)
  expect(installed.sha256).toBe(artifact.sha256)
  expect(installed.integrity).toBe(2)
  expect(installed.treeSha256).toMatch(/^[0-9a-f]{64}$/u)
  return installed
}

function launchEntry(installed: HelperInstallResult): string {
  return clientPskPlan().kind === 'fallback' ? helperEntryCurrentPath(installed.helperPath) : installed.helperPath
}

const shQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/** Run one fixture-only remote shell command through the same production Windows argv. */
async function fixtureShell(command: string): Promise<string> {
  const args = [
    ...windowsOpenSshFixtureOptions,
    ...windowsOpenSshSessionArgs(fixture.alias, fixture.config),
    command,
  ]
  const { stdout } = await windowsOpenSshExec('ssh', args, { timeoutMs: 10_000 })
  return stdout.trim()
}

const scanHelperSource = `const fs=require("node:fs");
const [node,entry]=process.argv.slice(1);
for (const pid of fs.readdirSync("/proc").filter(name=>/^[0-9]+$/.test(name))) {
  try {
    const parts=fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\\0").filter(Boolean);
    if (parts[0]===node&&parts[1]==="--disable-sigusr1"&&parts[2]===entry) process.stdout.write(pid+"\\n");
  } catch {}
}`

async function helperPids(entry: string): Promise<Set<number>> {
  const command = `${shQuote(fixture.node)} -e ${shQuote(scanHelperSource)} ${shQuote(fixture.node)} ${shQuote(entry)}`
  const stdout = await fixtureShell(command)
  return new Set(stdout.split('\n').filter(line => line !== '').map(line => Number(line)))
}

async function killExactHelper(pid: number, entry: string): Promise<void> {
  const source = `const fs=require("node:fs");
const [pid,node,entry]=process.argv.slice(1);
const parts=fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\\0").filter(Boolean);
if (parts[0]!==node||parts[1]!=="--disable-sigusr1"||parts[2]!==entry) process.exit(1);
process.kill(Number(pid),"SIGTERM");`
  await fixtureShell(`${shQuote(fixture.node)} -e ${shQuote(source)} ${shQuote(String(pid))} ${shQuote(fixture.node)} ${shQuote(entry)}`)
}

function deployment(helper: NonNullable<PersonalEnvironment['helper']>, primary = 'C:\\fixture-primary') {
  const personal = environment({
    nodePath: fixture.node,
    helperPath: helper.helperPath,
    sha256: helper.sha256,
    protocol: 3,
    integrity: 2,
    treeSha256: helper.treeSha256,
  })
  return toDeploymentManifest({
    schemaVersion: 2,
    revision: 1,
    environments: [personal],
    bindings: [{
      primary, environmentId: 'fixture-box', rootId: 'app', path: fixture.workspace, actions: ['read', 'write', 'exec'],
      transfers: [
        { direction: 'import', peer: { environmentId: 'local', rootId: 'primary' } },
        { direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } },
      ],
    }],
  }, 'Windows SSH live fixture', { kind: 'windows-openssh' }).manifest
}

async function openLiveToolHarness(
  testing: { configFile: string; start: typeof spawnWindowsOpenSsh },
  installed: HelperInstallResult & { protocol: number },
) {
  const local = createFixtureWorkspace('windows-openssh-live')
  let stack: Awaited<ReturnType<typeof mountRegistryStack>> | undefined
  let backend: ReturnType<typeof createWindowsOpenSshInitiator> | undefined
  const dispose = async (): Promise<void> => {
    await backend?.runtime.disposeAll().catch(() => {})
    if (stack !== undefined) await stack.dispose().catch(() => {})
    local.dispose()
  }
  try {
    const helper = {
      nodePath: fixture.node,
      helperPath: installed.helperPath,
      sha256: installed.sha256,
      protocol: 3,
      integrity: 2 as const,
      treeSha256: installed.treeSha256,
    }
    const personalConfig: PersonalConfig = {
      schemaVersion: 2,
      revision: 1,
      environments: [environment(helper)],
      bindings: [{
        primary: local.workspace, environmentId: 'fixture-box', rootId: 'app', path: fixture.workspace,
        actions: ['read', 'write', 'exec'],
        transfers: [
          { direction: 'import', peer: { environmentId: 'local', rootId: 'primary' } },
          { direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } },
        ],
      }],
    }
    const personalPath = join(local.base, 'private', 'remote-personal.json')
    const credentialRoot = join(local.base, 'cred')
    await savePersonalConfig(personalPath, personalConfig, 0, undefined, { kind: 'windows-openssh' })
    await saveWindowsInitiatorSelection(personalPath, 0, { kind: 'windows-openssh' })

    stack = await mountRegistryStack(join(local.base, 'store'), {
      remoteEnvironments: { enabled: true, personalPath, credentialRoot },
    }, {
      beforeGate: async ctx => {
        await ctx.plugin(Projections)
        await ctx.plugin(Sessions)
        await ctx.plugin(Policy, { mode: 'workspace-write', workspaceRoot: local.workspace })
      },
    })
    expect(stack.registry.authority.kind).toBe('active')
    expect(stack.registry.remoteStatus).toMatchObject({ state: 'platform-deferred', code: 'windows-initiator-runtime-wired' })
    const plane = (stack.registry as unknown as { remotePlane: RemoteControlPlane }).remotePlane
    expect(plane.client).toBeUndefined()
    const transport = plane as unknown as { server?: unknown; table?: unknown }
    expect(transport.server).toBeDefined()
    expect(transport.table).toBeUndefined()
    await expect(handlePersonalEndpoint(stack.ctx, stack.registry, local.workspace, { endpoint: 'sshState', sessionId: 'live' }))
      .rejects.toMatchObject({ code: 'remote-personal-unavailable' })

    // TEST-ONLY composition seam required for backend evidence on win32:
    // production remote-2 authenticates hello but does not admit requests.
    // Here the real remote domain is opened and only the personal-refresh
    // re-entry is frozen; verification, sandboxing, SFTP and the wire are real.
    const medium = (stack.registry as unknown as { medium?: ReturnType<typeof storeIdentity> }).medium
    expect(medium).toBeDefined()
    const domain = await openAuthorityStorage(stack.ctx, medium!.root, remoteDomainSpec)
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

    const manifest = deployment(installed, local.workspace)
    backend = createWindowsOpenSshInitiator({ manifest, logger, gate, initiator: { kind: 'windows-openssh' }, testing })
    const unsetVerifier = stack.registry.setRemoteEndpointVerifier(new SshEndpointVerifier(backend.runtime))
    const disposeVerifier = dispose
    const disposeAll = async (): Promise<void> => { unsetVerifier(); await disposeVerifier() }
    try {
      await stack.registry.addRemote(local.workspace, { environmentId: 'fixture-box', rootId: 'app' })
      const remoteEnvironment = manifest.environments.find(entry => entry.environmentId === 'fixture-box')!
      const execBackend = lazySshExecBackend(remoteEnvironment, backend.runtime, fixture.workspace)
      expect(execBackend).toBeDefined()
      const session = stack.ctx.sessions.create(SessionId(`windows-live-${randomUUID()}`), { meta: { cwd: local.workspace } })
      const signal = new AbortController().signal
      const bash = remoteBashTool({
        registry: stack.registry,
        backendFor: environmentId => environmentId === 'fixture-box' ? execBackend : undefined,
      })
      const copy = remoteCopyTool({ registry: stack.registry, deps: { manager: backend.runtime } })
      return { local, stack, backend, session, signal, bash, copy, dispose: disposeAll }
    } catch (error) {
      unsetVerifier()
      throw error
    }
  } catch (error) {
    await dispose()
    throw error
  }
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

liveDescribe('Windows OpenSSH live fixture backend', () => {
  it('installs exactly, opens a real Helper, heartbeats, uses SFTP, and reopens only as a new generation after control loss', async () => {
    const children: TracedChild[] = []
    const start = tracedStart(children)
    const testing = { configFile: fixture.config, start }
    const installed = await installFixtureHelper(testing)
    const manifest = deployment(installed)
    const backend = createWindowsOpenSshInitiator({ manifest, logger, gate, initiator: { kind: 'windows-openssh' }, testing })
    try {
      const opened = await backend.runtime.open('fixture-box', fixture.workspace)
      expect(opened.hello).toMatchObject({ protocol: 3, platform: 'linux', workspace: fixture.workspace, executable: fixture.node })
      const generation = opened.generation
      const controlChild = children.find(entry => !entry.relay)
      expect(controlChild).toBeDefined()
      await new Promise(resolve => setTimeout(resolve, 11_000))
      expect(controlChild!.heartbeats).toBeGreaterThan(0)

      const sftp = await backend.runtime.openSftp('fixture-box')
      const path = `${fixture.workspace}/dsh-windows-live-${randomUUID()}.bin`
      const payload = Buffer.from(randomUUID().repeat(128), 'utf8')
      const write = await sftp.client.open(path, P_WRITE | P_CREAT | P_EXCL, 0o600)
      await sftp.client.write(write, 0, payload)
      await sftp.client.close(write)
      const read = await sftp.client.open(path, P_READ)
      const echoed = await sftp.client.read(read, 0, payload.length)
      await sftp.client.close(read)
      expect(echoed.equals(payload)).toBe(true)
      await sftp.client.remove(path)

      await opened.dispose()
      const reopened = await backend.runtime.open('fixture-box', fixture.workspace)
      expect(reopened.generation).not.toBe(generation)
      expect(reopened.hello.protocol).toBe(3)
      const lostControlChild = children.filter(entry => !entry.relay).at(-1)
      expect(lostControlChild).toBeDefined()
      lostControlChild!.child.kill()
      await expect.poll(() => backend.runtime.generationOf('fixture-box', fixture.workspace), { timeout: 8_000 }).toBe('stale')
      expect(() => reopened.assertAlive()).toThrow()
      const third = await backend.runtime.open('fixture-box', fixture.workspace)
      expect(third.generation).not.toBe(reopened.generation)
      expect(third.hello.protocol).toBe(3)
    } finally {
      await backend.runtime.disposeAll().catch(() => {})
    }
  }, 180_000)

  it('carries binary stdin/stdout/stderr through three authenticated TLS relay streams and reports relay loss', async () => {
    const children: TracedChild[] = []
    const start = tracedStart(children)
    const testing = { configFile: fixture.config, start }
    const installed = await installFixtureHelper(testing)
    const artifact = requireHostSshArtifact(gate)
    const { protocol, schemas } = await loadHostSshProtocol(gate)
    const control = openWindowsOpenSshControl({
      alias: fixture.alias,
      config: fixture.config,
      node: fixture.node,
      helper: launchEntry(installed),
      digest: artifact.sha256,
      workspace: fixture.workspace,
      platform: 'linux',
      fixture: true,
    }, protocol, schemas, start)
    try {
      const hello = await control.ready
      expect(hello.workspace).toBe(fixture.workspace)
      const prepared = await control.request('process.prepare', {
        argv: ['/bin/bash', '-c', 'cat; printf relay-stderr >&2'],
        cwd: fixture.workspace,
        graceMs: 2_000,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      }, schemas.preparedSchema as unknown as z.ZodType<Prepared>)
      const stdinEndpoint = prepared.streams.stdin
      const stdoutEndpoint = prepared.streams.stdout
      const stderrEndpoint = prepared.streams.stderr
      expect(stdinEndpoint).toBeDefined(); expect(stdoutEndpoint).toBeDefined(); expect(stderrEndpoint).toBeDefined()
      const [stdin, stdout, stderr] = await Promise.all([
        control.connectStream(stdinEndpoint!),
        control.connectStream(stdoutEndpoint!),
        control.connectStream(stderrEndpoint!),
      ])
      const readAll = (socket: typeof stdout) => new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = []
        let total = 0
        socket.on('data', chunk => {
          total += chunk.length
          if (total > 128 * 1024) { reject(new Error('bounded stream payload exceeded')); socket.destroy(); return }
          chunks.push(Buffer.from(chunk))
        })
        socket.once('error', reject)
        socket.once('end', () => resolve(Buffer.concat(chunks)))
        socket.resume()
      })
      const out = readAll(stdout)
      const err = readAll(stderr)
      void out.catch(() => {})
      void err.catch(() => {})
      stdout.end()
      stderr.end()
      await control.request('process.start', { id: prepared.id }, z.object({}).strict() as never)
      const payload = Buffer.alloc(65_537)
      for (let index = 0; index < payload.length; index++) payload[index] = index % 251
      stdin.resume()
      stdin.end(payload)
      const done = await control.request('process.done', { id: prepared.id }, schemas.doneSchema as unknown as z.ZodType<Done>)
      const [outBytes, errBytes] = await Promise.all([out, err])
      expect(outBytes.length).toBe(65_537)
      expect(outBytes.equals(payload)).toBe(true)
      expect(sha256(outBytes)).toBe(sha256(payload))
      expect(errBytes.toString()).toBe('relay-stderr')
      expect(done.outcome).toEqual({ exitCode: 0, signal: null })
      expect(() => control.assertOpen()).not.toThrow()

      const cancelled = await control.request('process.prepare', {
        argv: ['/bin/bash', '-c', 'cat'],
        cwd: fixture.workspace,
        graceMs: 2_000,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      }, schemas.preparedSchema as unknown as z.ZodType<Prepared>)
      const caller = new AbortController()
      const [cancelledStdout, cancelledStderr] = await Promise.all([
        control.connectStream(cancelled.streams.stdout!, caller.signal),
        control.connectStream(cancelled.streams.stderr!),
      ])
      expect(cancelledStdout.destroyed).toBe(false)
      expect(cancelledStderr.destroyed).toBe(false)
      caller.abort()
      await expect.poll(() => cancelledStdout.destroyed, { timeout: 5_000 }).toBe(true)
      expect(() => control.assertOpen()).not.toThrow()

      const second = await control.request('process.prepare', {
        argv: ['/bin/bash', '-c', 'cat'],
        cwd: fixture.workspace,
        graceMs: 2_000,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      }, schemas.preparedSchema as unknown as z.ZodType<Prepared>)
      const relayCount = children.filter(entry => entry.relay).length
      const [faultStdout, faultStderr] = await Promise.all([
        control.connectStream(second.streams.stdout!),
        control.connectStream(second.streams.stderr!),
      ])
      expect(faultStdout.destroyed).toBe(false)
      expect(faultStderr.destroyed).toBe(false)
      const relay = children.filter(entry => entry.relay).at(-2)
      expect(children.filter(entry => entry.relay).length).toBe(relayCount + 2)
      relay!.child.kill()
      await expect.poll(() => {
        try { control.assertOpen(); return false } catch { return true }
      }, { timeout: 8_000 }).toBe(true)
    } finally {
      await control.dispose().catch(() => {})
    }
  }, 180_000)

  it('invalidates the control generation when the exact remote Helper process exits', async () => {
    const children: TracedChild[] = []
    const start = tracedStart(children)
    const testing = { configFile: fixture.config, start }
    const installed = await installFixtureHelper(testing)
    const artifact = requireHostSshArtifact(gate)
    const { protocol, schemas } = await loadHostSshProtocol(gate)
    const entry = launchEntry(installed)
    const before = await helperPids(entry)
    const control = openWindowsOpenSshControl({
      alias: fixture.alias,
      config: fixture.config,
      node: fixture.node,
      helper: entry,
      digest: artifact.sha256,
      workspace: fixture.workspace,
      platform: 'linux',
      fixture: true,
    }, protocol, schemas, start)
    try {
      await control.ready
      const after = await helperPids(entry)
      const created = [...after].filter(pid => !before.has(pid))
      expect(created).toHaveLength(1)
      await killExactHelper(created[0]!, entry)
      await expect.poll(() => {
        try { control.assertOpen(); return false } catch { return true }
      }, { timeout: 8_000 }).toBe(true)
      await expect(control.dispose()).rejects.toThrow()
    } finally {
      await control.dispose().catch(() => {})
    }
  }, 180_000)

  it('invalidates the control generation for an injected stdout cut while the local ssh child remains alive', async () => {
    const children: TracedChild[] = []
    const start = tracedStart(children)
    const testing = { configFile: fixture.config, start }
    const installed = await installFixtureHelper(testing)
    const artifact = requireHostSshArtifact(gate)
    const { protocol, schemas } = await loadHostSshProtocol(gate)
    const control = openWindowsOpenSshControl({
      alias: fixture.alias,
      config: fixture.config,
      node: fixture.node,
      helper: launchEntry(installed),
      digest: artifact.sha256,
      workspace: fixture.workspace,
      platform: 'linux',
      fixture: true,
    }, protocol, schemas, start)
    try {
      await control.ready
      const controlChild = children.find(entry => !entry.relay)
      expect(controlChild).toBeDefined()
      controlChild!.child.stdout.destroy()
      await expect.poll(() => {
        try { control.assertOpen(); return false } catch { return true }
      }, { timeout: 8_000 }).toBe(true)
      await expect(control.dispose()).rejects.toThrow()
    } finally {
      await control.dispose().catch(() => {})
    }
  }, 180_000)

  it('refuses production deployment before spawn when the recorded Helper digest differs', async () => {
    const children: TracedChild[] = []
    const start = tracedStart(children)
    const testing = { configFile: fixture.config, start }
    const installed = await installFixtureHelper(testing)
    const tampered = { ...installed, sha256: '0'.repeat(64) }
    const backend = createWindowsOpenSshInitiator({
      manifest: deployment(tampered), logger, gate, initiator: { kind: 'windows-openssh' }, testing,
    })
    try {
      const before = children.length
      await expect(backend.runtime.open('fixture-box', fixture.workspace)).rejects.toMatchObject({ code: 'helper-hash-mismatch' })
      expect(children).toHaveLength(before)
    } finally {
      await backend.runtime.disposeAll().catch(() => {})
    }
  }, 60_000)

  it.each(['bash', 'upload', 'download'] as const)('runs remote %s evidence through real registry admission without changing production gates', async action => {
    const children: TracedChild[] = []
    const start = tracedStart(children)
    const testing = { configFile: fixture.config, start }
    const installed = await installFixtureHelper(testing)
    const harness = await openLiveToolHarness(testing, installed)
    try {
      if (action === 'bash') {
        const bashResult = await harness.bash.execute({
          environmentId: 'fixture-box', rootId: 'app', command: 'printf windows-remote-bash-ok', timeoutMs: 10_000,
        }, { agent: { session: harness.session }, name: 'remote_bash', signal: harness.signal } as never)
        expect(bashResult).toMatchObject({ status: 'scope-exited', scope: 'confirmed', exitCode: 0, stdout: expect.stringContaining('windows-remote-bash-ok') })
      } else if (action === 'upload') {
        const sourceName = `windows-live-source-${randomUUID()}.bin`
        const remoteName = `windows-live-upload-${randomUUID()}.bin`
        const payload = Buffer.alloc(8_191)
        for (let index = 0; index < payload.length; index++) payload[index] = (index * 17) % 251
        writeFileSync(join(harness.local.workspace, sourceName), payload, { mode: 0o600 })
        const request = {
          from: { rootId: 'primary', relativePath: sourceName },
          to: { environmentId: 'fixture-box', rootId: 'app', relativePath: remoteName },
        }
        const copyResult = await harness.copy.execute(request, { agent: { session: harness.session }, name: 'remote_copy', signal: harness.signal })
        expect(copyResult).toMatchObject({ status: 'committed', stage: 'cleanup' })
        const sftp = await harness.backend.runtime.openSftp('fixture-box')
        const remotePath = `${fixture.workspace}/${remoteName}`
        const readRemote = async (): Promise<Buffer> => {
          const handle = await sftp.client.open(remotePath, P_READ)
          try { return await sftp.client.read(handle, 0, payload.length) }
          finally { await sftp.client.close(handle) }
        }
        const copied = await readRemote()
        expect(copied.length).toBe(payload.length)
        expect(copied.equals(payload)).toBe(true)
        expect(sha256(copied)).toBe(sha256(payload))

        writeFileSync(join(harness.local.workspace, sourceName), 'replacement-must-not-publish')
        const refused = await harness.copy.execute(request, { agent: { session: harness.session }, name: 'remote_copy', signal: harness.signal })
        expect(refused).toMatchObject({ status: 'failed', code: 'target-exists', stage: 'preflight', staging: 'none' })
        expect((await readRemote()).equals(payload)).toBe(true)
        await sftp.client.remove(remotePath)
      } else {
        const remoteName = `windows-live-download-source-${randomUUID()}.bin`
        const localName = `windows-live-download-${randomUUID()}.bin`
        const payload = Buffer.alloc(8_193)
        for (let index = 0; index < payload.length; index++) payload[index] = (index * 19) % 251
        const replacement = Buffer.alloc(payload.length)
        for (let index = 0; index < replacement.length; index++) replacement[index] = (index * 23) % 251
        const sftp = await harness.backend.runtime.openSftp('fixture-box')
        const remotePath = `${fixture.workspace}/${remoteName}`
        const write = await sftp.client.open(remotePath, P_WRITE | P_CREAT | P_EXCL, 0o600)
        await sftp.client.write(write, 0, payload)
        await sftp.client.close(write)
        const request = {
          from: { environmentId: 'fixture-box', rootId: 'app', relativePath: remoteName },
          to: { environmentId: 'local', rootId: 'primary', relativePath: localName },
        }
        const copyResult = await harness.copy.execute(request, { agent: { session: harness.session }, name: 'remote_copy', signal: harness.signal })
        expect(copyResult).toMatchObject({ status: 'committed', stage: 'cleanup' })
        const copied = readFileSync(join(harness.local.workspace, localName))
        expect(copied.length).toBe(payload.length)
        expect(copied.equals(payload)).toBe(true)
        expect(sha256(copied)).toBe(sha256(payload))

        const rewrite = await sftp.client.open(remotePath, P_WRITE)
        await sftp.client.write(rewrite, 0, replacement)
        await sftp.client.close(rewrite)
        const refused = await harness.copy.execute(request, { agent: { session: harness.session }, name: 'remote_copy', signal: harness.signal })
        expect(refused).toMatchObject({ status: 'failed', code: 'target-exists', stage: 'preflight', staging: 'none' })
        expect(readFileSync(join(harness.local.workspace, localName)).equals(payload)).toBe(true)
        await sftp.client.remove(remotePath)
      }
    } finally {
      await harness.dispose()
    }
  }, 240_000)
})
