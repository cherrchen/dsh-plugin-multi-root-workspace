/** Opt-in Windows CI fixtures. Never serialize a credential into a test result. */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { it, expect } from 'vitest'
import { createOpenSshPort, createWindowsInitiatorPorts } from '@dsh-plugin-multi-root-workspace/adapters/ssh'
import { prepareProtectedStore } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { createWindowsInitiatorManager } from '@dsh-plugin-multi-root-workspace/features/remote'
import type { Hash, Id, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createFileWindowsInitiatorDeploymentStore, createFileWindowsInitiatorStore, createOpenSshTransportPort,
} from '../packages/distribution/src/internal/feature-adapters.ts'
import { createPlatformFixture } from './support/platform-fixture.ts'
import { featureOrigin } from './support/feature-fixtures.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { createWslInitiator } from '../src/remote/initiator/wsl-bridge-runtime.ts'
import { WSL_BRIDGE_HELPER_SHA256, WSL_BRIDGE_RELEASE } from '../src/remote/initiator/wsl-deployment.ts'
import { probeWslRuntime } from '../src/remote/initiator/wsl-runtime.ts'
import { toDeploymentManifest } from '../src/remote/personal/config.ts'

const windows = process.platform === 'win32'
function must<T>(value: Result<T>): T {
  if (!value.ok) throw new Error(value.error.code)
  return value.value
}

it.runIf(windows && !!process.env.S65_DESCRIPTOR)('protects password fixture inputs under a private NTFS store', () => {
  const path = process.env.S65_DESCRIPTOR!
  const { config, container, password, publicKey } = JSON.parse(process.env.S65_INPUT!)
  const adminConfig = join(dirname(path), 'admin.conf')
  const secretFile = join(dirname(path), 'password')
  const files = openWindowsPersonalFiles(path, true)
  try {
    files.writeBytes(adminConfig, readFileSync(config))
    files.writeBytes(secretFile, Buffer.from(password))
    files.write(path, { container, adminConfig, secretFile, port: 32224, publicKey })
    expect(files.fileState(path)).toBeDefined()
  } finally { files.close() }
})

it.runIf(windows && !!process.env.S65_OUTPUT)('installs pinned Helper on the isolated target', { timeout: 360000 }, async () => {
  const b = JSON.parse(process.env.DSH_TEST_WINDOWS_OPENSSH_FIXTURE!)
  const { node, ssh, bridge } = JSON.parse(process.env.S65_GUEST!)
  const facts = await probeWslRuntime({ distribution: 'Ubuntu', node, ssh })
  const { manifest } = toDeploymentManifest({
    schemaVersion: 2, revision: 0, bindings: [], environments: [{
      environmentId: 'fixture-box', platform: 'linux', endpoint: { hostname: b.hostname, port: b.port, user: b.account },
      credential: { kind: 'ssh-config', alias: b.alias }, hostKey: b.hostKey, helper: null,
      transfer: { maxBytes: 65536, timeoutMs: 30000 },
    }],
  }, 'isolated-guest', facts.identity)
  const { runtime } = createWslInitiator({ facts, pin: bridge, logger: { debug() {}, warn() {} } })
  try {
    await runtime.rebind(manifest)
    expect(runtime.capability.eligible).toBe(true)
    const result = await runtime.personalManagement!.installHelper!({ environmentId: 'fixture-box', nodePath: b.node }, {
      signal: new AbortController().signal, assertCurrent: () => expect(runtime.capability.eligible).toBe(true),
    })
    expect(result).toMatchObject({ protocol: 3, integrity: 2, sha256: WSL_BRIDGE_HELPER_SHA256 })
    const { nodePath, helperPath, sha256, treeSha256 } = result
    expect(treeSha256).toMatch(/^[0-9a-f]{64}$/u)
    writeFileSync(process.env.S65_OUTPUT!, JSON.stringify({ nodePath, helperPath, sha256, treeSha256, release: WSL_BRIDGE_RELEASE }))
  } finally { await runtime.disposeAll() }
})

it.runIf(windows && !!process.env.DSH_TEST_S65_WSL).each([
  'single-byte download', 'active handles across B-C-B', 'post-confirm drift', 'single-use Helper ticket',
])('persists real selections and verifies %s', { timeout: 600000 }, async scenario => {
  const f = JSON.parse(process.env.DSH_TEST_S65_WSL!)
  const fixture = createPlatformFixture('s65-live')
  const { directory } = must(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
  const helperPath = join(fixture.base, 'host-helper.js')
  const bytes = readFileSync('node_modules/@deepseek-ai/dsh-ssh/lib/helper.js')
  writeFileSync(helperPath, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex') as Hash
  const budget = () => ({ signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60000 })
  const native = { kind: 'windows-openssh' } as const
  let injectDrift = false
  function reload() {
    const journal = createFileWindowsInitiatorDeploymentStore(directory, fixture.profile)
    const ports = createWindowsInitiatorPorts({
      deploymentStore: journal, helper: { path: helperPath, sha256, protocol: 3 },
      wslRuntimePaths: { [f.distribution]: { node: f.node, npmCli: f.npmCli, ssh: f.ssh } },
    })
    const store = createFileWindowsInitiatorStore(directory, fixture.profile)
    const manager = createWindowsInitiatorManager({
      store, wslEnabled: true, wslDeploymentAcked: true, bridgeSupported: true,
      ports: {
        ...ports,
        async prove(request) {
          if (injectDrift && request.phase === 'confirm') {
            expect(must(await store.load())).toMatchObject({ stage: 'switching', active: false })
            writeFileSync(helperPath, 'drift')
          }
          return ports.prove(request)
        },
      },
    })
    return { manager, journal, ports, async close() { await manager.dispose(); await journal.dispose() } }
  }
  let host = reload()
  const activate = async (choice: unknown) => {
    const prepared = must(await host.manager.prepare(choice))
    const state = must(await host.manager.confirmSwitch(prepared.selectionId, true))
    expect(state.active).toBe(true)
    return state
  }
  const ssh = createOpenSshPort()
  let transport: ReturnType<typeof createOpenSshTransportPort> | undefined
  try {
    const b = await activate(native)
    const c = await activate({ kind: 'wsl-bridge', distribution: f.distribution })
    expect(c.retired).toContain(b.generation)
    await host.close()
    host = reload()
    expect(must(await host.manager.status())).toEqual(c)
    const record = must(await host.journal.load()).records.find(r => r.selectionId === c.selectionId)!
    const endpoint = {
      origin: featureOrigin(), connectionId: 'connection' as Id, environmentId: 'isolated', rootId: 'fixture',
      host: f.host, port: f.port, hostKey: f.fingerprint, path: f.root, configVersion: 'v1',
      platform: 'linux' as const, nodePath: f.nodePath, helperPath: f.helperPath,
      helper: { sha256: f.sha256, treeSha256: f.treeSha256, protocol: 3, integrity: 2 } as const,
      initiator: { backend: 'wsl-bridge' as const, generation: c.generation! },
    }
    let nativeOpens = 0
    let drifted = false
    transport = createOpenSshTransportPort({
      ssh: { ...ssh, open(...args) { nativeOpens++; return ssh.open(...args) } },
      resolveConnection: () => ({ ...endpoint, user: f.user, hostKeyFingerprint: f.fingerprint, credentialRef: 'fixture' }),
      current: async e => {
        const state = must(await host.manager.status())
        return state.active && state.generation === e.initiator?.generation && state.backend === e.initiator.backend
      },
      openGuest: (_, __, limit) => host.ports.openGuest(drifted ? { ...record, proofDigest: sha256 } : record, {
        ...endpoint, alias: f.alias, user: f.user, primary: 'C:\\isolated', namespace: 'isolated',
        actions: ['read', 'write', 'exec'], transfer: { maxBytes: 65536, timeoutMs: 30000 },
      }, limit),
    })
    if (scenario === 'post-confirm drift') {
      drifted = true
      expect(await transport.open(endpoint, budget())).toMatchObject({ ok: false, error: { code: 'endpoint-withheld' } })
      expect(nativeOpens).toBe(0)
      drifted = false
      const pending = must(await host.manager.prepare(native))
      injectDrift = true
      const failed = must(await host.manager.confirmSwitch(pending.selectionId, true))
      expect(failed).toMatchObject({ active: false, stage: 'unavailable', failureCode: 'proof-failed', generation: null })
      expect(failed.retired).toContain(c.generation)
      writeFileSync(helperPath, bytes)
      await host.close()
      host = reload()
      expect(must(await host.manager.status())).toEqual(failed)
      expect((await transport.open(endpoint, budget())).ok).toBe(false)
      expect(nativeOpens).toBe(0)
      return
    }
    if (scenario === 'single-use Helper ticket') {
      const { helper, session } = must(await host.ports.openGuest(record, {
        ...endpoint, alias: f.alias, user: f.user, primary: 'C:\\isolated', namespace: 'isolated',
        actions: ['read', 'exec'],
      }, budget()))
      try {
        if (!helper) throw new Error('missing-guest-helper')
        const proof = await helper.confine(['/bin/true'], {
          workspaceRoot: f.root, sessionId: endpoint.origin.session, mode: 'read-only',
        }, budget().signal)
        const invoke = () => helper.spawn({
          callId: randomUUID() as Id, environmentId: endpoint.environmentId, rootId: endpoint.rootId,
          configVersion: endpoint.configVersion, argv: proof.argv, cwdRelative: '', timeoutMs: 10000, policy: sha256,
        }, budget())
        const child = must(await invoke())
        try { expect(must(await child.exited).exitCode).toBe(0) } finally { await child.dispose() }
        expect(await invoke()).toMatchObject({ ok: false, error: { code: 'admission-changed' } })
      } finally {
        await helper?.dispose()
        session.dispose()
      }
      return
    }
    const handle = must(await transport.open(endpoint, budget())).handle
    expect(must(await transport.list(handle, '', budget())).some(entry => entry.name === 'fixture.txt')).toBe(true)
    const guest = execFileSync(join(process.env.SystemRoot!, 'System32', 'wsl.exe'),
      ['-d', f.distribution, '--exec', 'ss', '-Hntp', 'state', 'established', 'dport', '=', String(f.port)], { encoding: 'utf8' })
    expect(guest.includes('"ssh"')).toBe(true)
    const stream = must(await transport.read(handle, 'fixture.txt', 'download', budget()))
    if (scenario === 'single-byte download') {
      try { expect(must(await stream.pull('0' as never, 1, budget())).length).toBe(1) }
      finally { await stream.dispose() }
      return
    }
    expect(Buffer.from(must(await stream.pull('0' as never, 3, budget()))).toString()).toBe('s65')
    const stage = must(await transport.stage(handle, 'pending-' + randomUUID(), budget()))
    must(await stage.write(Buffer.from('first'), budget()))
    const back = await activate(native)
    expect(back.retired).toContain(c.generation)
    expect(back.generation).not.toBe(b.generation)
    expect(await stream.pull('3' as never, 3, budget())).toMatchObject({ ok: false, error: { code: 'admission-changed' } })
    expect(await stage.write(Buffer.from('late'), budget())).toMatchObject({ ok: false, error: { code: 'admission-changed' } })
    expect((await transport.list(handle, '', budget())).ok).toBe(false)
    expect((await transport.spawnBound(handle, {
      callId: 'late' as Id, environmentId: endpoint.environmentId, rootId: endpoint.rootId, configVersion: 'v1',
      argv: ['/bin/true'], cwdRelative: '', timeoutMs: 10000, policy: sha256,
    }, budget())).ok).toBe(false)
    expect((await transport.open(endpoint, budget())).ok).toBe(false)
    await stage.dispose()
    await stream.dispose()
    expect(nativeOpens).toBe(0)
  } finally {
    await transport?.dispose()
    await ssh.dispose()
    await host.close()
    fixture.dispose()
  }
})
