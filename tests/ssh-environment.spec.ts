/** SshEnvironmentManager refusal ordering — injected exec/readFile, no network. */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { classifyInstallation, classifySshCapability, sshPackageVersion, sshPrivateCopy } from '../src/compat/dsh-version.ts'
import { hostKeyFingerprint, parseSshConfig, SshEnvironmentManager } from '../src/remote/ssh-environment.ts'
import { bindSshInitiatorRebind } from '../src/remote/initiator/contract.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import { SftpClient } from '../src/remote/sftp.ts'
import type { DeploymentManifest } from '../src/remote/manifest.ts'

const SSH_G = [
  'user dshbuild', 'hostname 203.0.113.95', 'userknownhostsfile /home/t/.dsh-ssh-test/known_hosts',
  'stricthostkeychecking yes', 'forwardagent no', 'batchmode yes', 'identityfile ~/.dsh-ssh-test/dshbuild_ed25519',
].join('\n')
const KEY_LINE = '203.0.113.95 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestFakeKeyDataForUnitTestOnly123456'
const FP = 'SHA256:ZVJcb8gU2m2/IDlL0Zq4y2dzsJxbaMKHqm12KbIQ8D0'
const environment = (over: object = {}) => ({
  environmentId: 'vps-app', platform: 'linux', account: 'dshbuild', hostKey: FP,
  namespace: 'ns', transport: 'helper' as const, helper: { sha256: 'a'.repeat(64), protocol: 1 },
  connection: { host: 'dsh-vps-build', nodePath: '/opt/node-v24/bin/node', helperPath: '/opt/dsh-helper/node_modules/@deepseek-ai/dsh-ssh/lib/helper.js', workspace: '/srv/dsh/work/app' },
  credentialIsolation: 'unattested' as const, ...over,
})
const manifest = (envs: readonly object[] = [environment()]): DeploymentManifest => ({ schemaVersion: 1, configVersion: 'c', environments: envs as never, bindings: [] })
const calls: string[] = []
const exec = async (file: string, args: readonly string[], _input?: string) => {
  calls.push(`${file} ${args.join(' ')}`)
  if (file === 'ssh' && args[0] === '-G') return { stdout: SSH_G, stderr: '' }
  if (file === 'ssh-keygen' && args[0] === '-F') return { stdout: `${KEY_LINE}\n`, stderr: '' }
  if (file === 'ssh-keygen' && args[0] === '-lf') return { stdout: `256 ${FP} comment (ED25519)\n`, stderr: '' }
  return { stdout: '', stderr: '' }
}
const logger = { debug: () => {}, warn: () => {} }
const eligible = { status: 'eligible' as const, release: '0.2.2-rc.1' }

describe('parseSshConfig', () => {
  it('parses the fields that bind the host identity', () => {
    expect(parseSshConfig(SSH_G)).toMatchObject({ user: 'dshbuild', hostname: '203.0.113.95', strictHostKeyChecking: 'yes', forwardAgent: 'no' })
    expect(() => parseSshConfig('hostname x\nstricthostkeychecking yes\nuser u\nbatchmode yes\nforwardagent no')).not.toThrow()
    expect(() => parseSshConfig('user u\nhostname x\nstricthostkeychecking ask')).toThrowError(/strictHostKeyChecking/)
    expect(() => parseSshConfig('stricthostkeychecking yes')).toThrowError(/no user/)
  })

  it('names the known_hosts lookup OpenSSH-style: HostKeyAlias verbatim else [hostname]:port', () => {
    expect(parseSshConfig(SSH_G).lookupHost).toBe('203.0.113.95')
    expect(parseSshConfig(`${SSH_G}\nport 2222`).lookupHost).toBe('[203.0.113.95]:2222')
    expect(parseSshConfig(`${SSH_G}\nport 2222\nhostkeyalias deploy-key`).lookupHost).toBe('deploy-key')
    expect(parseSshConfig(`${SSH_G}\nport 2222\nhostkeyalias none`).lookupHost).toBe('none')
  })

  it('refuses settings that could rewrite or bypass host-key verification', () => {
    // `ssh -G` normalizes UpdateHostKeys: no->false, yes->true, ask->ask.
    // Only the resolved "never rewrite" spellings pass.
    expect(parseSshConfig(`${SSH_G}\nupdatehostkeys no`).updateHostKeys).toBe('no')
    expect(parseSshConfig(`${SSH_G}\nupdatehostkeys false`).updateHostKeys).toBe('false')
    for (const value of ['yes', 'true', 'ask']) {
      expect(() => parseSshConfig(`${SSH_G}\nupdatehostkeys ${value}`)).toThrowError(/updateHostKeys/)
    }
    expect(() => parseSshConfig(`${SSH_G}\nbatchmode no`)).toThrowError(/batchMode/)
    expect(() => parseSshConfig(`${SSH_G}\nforwardagent yes`)).toThrowError(/forwardAgent/)
    expect(() => parseSshConfig(`${SSH_G}\nstricthostkeychecking accept-new`)).toThrowError(/strictHostKeyChecking/)
  })

  it('collects every active user and global known_hosts source', () => {
    const parsed = parseSshConfig(`${SSH_G}\nglobalknownhostsfile /etc/ssh/ssh_known_hosts /dev/null`)
    expect(parsed.knownHostsFiles).toEqual(['/home/t/.dsh-ssh-test/known_hosts'])
    expect(parsed.globalKnownHostsFiles).toEqual(['/etc/ssh/ssh_known_hosts'])
  })

  it('matches fixed Windows default known_hosts sequences by complete field, not whitespace guessing', () => {
    vi.stubEnv('USERPROFILE', 'C:\\Users\\fixture')
    vi.stubEnv('ProgramData', 'C:\\ProgramData')
    try {
      const parsed = parseSshConfig([
        'user u', 'hostname x',
        'userknownhostsfile C:\\Users\\fixture\\.ssh\\known_hosts C:\\Users\\fixture\\.ssh\\known_hosts2',
        'globalknownhostsfile C:\\ProgramData\\ssh\\ssh_known_hosts C:\\ProgramData\\ssh\\ssh_known_hosts2',
      ].join('\n'), { relaxed: true, windows: true })
      expect(parsed.knownHostsFiles).toEqual(['C:\\Users\\fixture/.ssh/known_hosts', 'C:\\Users\\fixture/.ssh/known_hosts2'])
      expect(parsed.globalKnownHostsFiles).toEqual(['C:\\ProgramData\\ssh/ssh_known_hosts', 'C:\\ProgramData\\ssh/ssh_known_hosts2'])
      expect(() => parseSshConfig('user u\nhostname x\nuserknownhostsfile C:\\one file C:\\two', { relaxed: true, windows: true })).toThrowError(/ambiguous/)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('hostKeyFingerprint', () => {
  it('requires exactly one key and reports the fingerprint', async () => {
    expect(await hostKeyFingerprint('203.0.113.95', ['/kh'], exec)).toEqual({ keys: 1, fingerprint: FP })
    expect(await hostKeyFingerprint('h', ['/kh'], async () => ({ stdout: '', stderr: '' }))).toEqual({ keys: 0, fingerprint: undefined })
    expect(await hostKeyFingerprint('h', ['/kh'], async (f, a) => a[0] === '-F' ? { stdout: `${KEY_LINE}\n${KEY_LINE}\n`, stderr: '' } : { stdout: '', stderr: '' })).toEqual({ keys: 2, fingerprint: undefined })
  })

  it('strict lookup treats only a clean exit-1 miss as absent', async () => {
    const failure = (stdout: string, processStderr: string) => Object.assign(new Error('failed'), { exitCode: 1, stdout, stderr: '', processStderr })
    await expect(hostKeyFingerprint('h', ['/kh'], async () => { throw failure('', '') }, { strict: true })).resolves.toEqual({ keys: 0, fingerprint: undefined })
    await expect(hostKeyFingerprint('h', ['/kh'], async () => { throw failure('partial', '') }, { strict: true })).rejects.toThrow('failed')
    await expect(hostKeyFingerprint('h', ['/kh'], async () => { throw failure('', 'bad known_hosts') }, { strict: true })).rejects.toThrow('failed')
  })
})

describe('SshEnvironmentManager refusal ordering', () => {
  const open = async (opts: Parameters<typeof SshEnvironmentManager.prototype.open>[0] extends never ? never : { env?: object; gate?: object; allow?: boolean }, id = 'vps-app') => {
    const manager = new SshEnvironmentManager({
      manifest: manifest([opts.env === undefined ? environment() : opts.env as never]),
      logger, gate: opts.gate as never ?? eligible,
      allowUnattestedForTesting: opts.allow,
      exec, readFile: () => KEY_LINE,
    })
    return await manager.open(id)
  }
  it('refuses a non-eligible gate before ssh -G runs', async () => {
    calls.length = 0
    await expect(open({ gate: { status: 'absent', reason: 'host-below-floor', detail: 'x', packages: [] } })).rejects.toMatchObject({ code: 'ssh-capability-absent:host-below-floor' })
    expect(calls.filter(call => call.startsWith('ssh -G'))).toHaveLength(0)
  })
  it('refuses sftp transport and unattested isolation before identity work', async () => {
    calls.length = 0
    await expect(open({ env: environment({ transport: 'sftp', helper: null, connection: { host: 'dsh-vps-xfer' } }) })).rejects.toMatchObject({ code: 'transport-not-helper' })
    await expect(open({ allow: false })).rejects.toMatchObject({ code: 'credential-isolation-unattested' })
    expect(calls.filter(call => call.startsWith('ssh -G'))).toHaveLength(0)
  })
  it('refuses a personal helper that predates full-artifact integrity', async () => {
    for (const integrity of [undefined, 1] as const) {
      const manager = new SshEnvironmentManager({
        manifest: manifest([environment({ helper: { sha256: 'a'.repeat(64), protocol: 1, ...(integrity === undefined ? {} : { integrity }), treeSha256: 'b'.repeat(64) } })]),
        logger, gate: eligible, custody: 'personal', exec, readFile: () => KEY_LINE,
      })
      await expect(manager.open('vps-app')).rejects.toMatchObject({ code: 'helper-outdated' })
    }
    expect(calls.filter(call => call.startsWith('ssh -G'))).toHaveLength(0)
    const upgraded = new SshEnvironmentManager({
      manifest: manifest([environment({ helper: { sha256: 'a'.repeat(64), protocol: 1, integrity: 2 as const, treeSha256: 'b'.repeat(64) } })]),
      logger, gate: eligible, custody: 'personal', exec, readFile: () => KEY_LINE,
    })
    // Past the integrity gate, the next refusal is the personal workspace check.
    await expect(upgraded.open('vps-app')).rejects.toMatchObject({ code: 'workspace-invalid' })
  })
  it('refuses account and host-key drift after ssh -G but before loading modules', async () => {
    await expect(open({ allow: true, env: environment({ account: 'other' }) })).rejects.toMatchObject({ code: 'account-mismatch' })
    await expect(open({ allow: true, env: environment({ hostKey: `SHA256:${'B'.repeat(43)}` }) })).rejects.toMatchObject({ code: 'host-key-mismatch' })
  })

  it('verifies the key under HostKeyAlias verbatim and never under the resolved hostname', async () => {
    const lookups: string[] = []
    const execAlias = async (file: string, args: readonly string[]) => {
      if (file === 'ssh' && args[0] === '-G') return { stdout: `${SSH_G}\nhostkeyalias deploy-key`, stderr: '' }
      if (file === 'ssh-keygen' && args[0] === '-F') {
        lookups.push(args[1]!)
        return { stdout: args[1] === 'deploy-key' ? `${KEY_LINE}\n` : '', stderr: '' }
      }
      if (file === 'ssh-keygen' && args[0] === '-lf') return { stdout: `256 ${FP} comment (ED25519)\n`, stderr: '' }
      return { stdout: '', stderr: '' }
    }
    const manager = new SshEnvironmentManager({
      manifest: manifest(), logger, gate: eligible, allowUnattestedForTesting: true, exec: execAlias, readFile: () => KEY_LINE,
    })
    await expect(manager.open('vps-app')).rejects.toSatisfy((error: unknown) => {
      const code = (error as { code?: string }).code ?? ''
      return !code.startsWith('host-key') && !code.startsWith('host-identity') && !code.startsWith('account-')
    })
    expect(lookups).toEqual(['deploy-key'])
  })

  it('looks a non-22 port host up as [hostname]:port', async () => {
    const lookups: string[] = []
    const execPort = async (file: string, args: readonly string[]) => {
      if (file === 'ssh' && args[0] === '-G') return { stdout: `${SSH_G}\nport 2222`, stderr: '' }
      if (file === 'ssh-keygen' && args[0] === '-F') {
        lookups.push(args[1]!)
        return { stdout: args[1] === '[203.0.113.95]:2222' ? `${KEY_LINE}\n` : '', stderr: '' }
      }
      if (file === 'ssh-keygen' && args[0] === '-lf') return { stdout: `256 ${FP} comment (ED25519)\n`, stderr: '' }
      return { stdout: '', stderr: '' }
    }
    const manager = new SshEnvironmentManager({
      manifest: manifest(), logger, gate: eligible, allowUnattestedForTesting: true, exec: execPort, readFile: () => KEY_LINE,
    })
    await expect(manager.open('vps-app')).rejects.toSatisfy((error: unknown) => {
      const code = (error as { code?: string }).code ?? ''
      return !code.startsWith('host-key') && !code.startsWith('host-identity') && !code.startsWith('account-')
    })
    expect(lookups).toEqual(['[203.0.113.95]:2222'])
  })

  it('refuses a manifest from a different initiator before inspecting the alias', async () => {
    const run = vi.fn(exec)
    const entry = environment({ personalIdentity: { hostname: 'host', port: 22, credentialDigest: 'a'.repeat(64), initiator: { kind: 'wsl', distribution: 'Ubuntu 24.04', user: 'ci' } } })
    const manager = new SshEnvironmentManager({
      manifest: { ...manifest([entry]), personalInitiator: { kind: 'windows-openssh' as const } }, logger, gate: eligible, custody: 'personal', exec: run,
      initiator: { kind: 'windows-openssh' },
    })
    try {
      await expect(manager.open('vps-app', '/srv/dsh/work/app')).rejects.toMatchObject({ code: 'initiator-mismatch' })
      await expect(manager.openSftp('vps-app')).rejects.toMatchObject({ code: 'initiator-mismatch' })
      expect(run).not.toHaveBeenCalled()
    } finally { await manager.disposeAll() }
  })

  it('permanently retires the backend when the manifest envelope belongs to another initiator', async () => {
    const A = { kind: 'wsl' as const, distribution: 'Ubuntu 24.04', user: 'ci' }
    const B = { kind: 'wsl' as const, distribution: 'Debian 13', user: 'ci' }
    const connection = environment({
      transfer: { maxBytes: 1024, timeoutMs: 10_000 },
      personalIdentity: { hostname: '203.0.113.95', port: 22, credentialDigest: 'a'.repeat(64), initiator: A },
    })
    const bound = { ...manifest([connection]), personalInitiator: A }
    const clients: { dispose: ReturnType<typeof vi.fn> }[] = []
    const connect = vi.fn(() => {
      const client = { init: async () => ({ version: 3, extensions: { 'hardlink@openssh.com': '1', 'fsync@openssh.com': '1' } }), dispose: vi.fn() }
      clients.push(client)
      return client as unknown as SftpClient
    })
    const manager = new SshEnvironmentManager({
      manifest: bound, logger, gate: eligible, custody: 'personal', exec, readFile: () => KEY_LINE,
      sftpFactory: connect, initiator: A,
    })
    try {
      const first = await manager.openSftp('vps-app')
      const copy = await manager.openTransferSftp('vps-app', new AbortController().signal)
      expect(connect).toHaveBeenCalledTimes(2)
      expect(manager.sftpGenerationOf('vps-app')).toBe(first.generation)
      const cached = manager.openSftp('vps-app')
      const rejection = expect(cached).rejects.toMatchObject({ code: 'initiator-mismatch' })
      manager.rebind({ ...manifest([]), personalInitiator: B })
      await rejection
      manager.rebind(bound)
      expect(manager.capability).toEqual({ eligible: false, reason: 'initiator-mismatch' })
      expect(manager.sftpGenerationOf('vps-app')).toBe('stale')
      expect(manager.generationOf('vps-app')).toBe('stale')
      expect(copy.live()).toBe(false)
      expect(manager.deployment.environments).toHaveLength(0)
      await expect(manager.openSftp('vps-app')).rejects.toMatchObject({ code: 'initiator-mismatch' })
      await expect(manager.openTransferSftp('vps-app', new AbortController().signal)).rejects.toMatchObject({ code: 'initiator-mismatch' })
      await expect(manager.open('vps-app', '/srv/dsh/work/app')).rejects.toMatchObject({ code: 'initiator-mismatch' })
      expect(connect).toHaveBeenCalledTimes(2)
      await manager.disposeAll()
      for (const client of clients) expect(client.dispose).toHaveBeenCalledExactlyOnceWith()
    } finally {
      await manager.disposeAll()
    }
  })

  it('retires the bound backend for good when the published initiator generation moves (B to unset to B)', async () => {
    const A = { kind: 'windows-openssh' as const }
    const connection = environment({
      transfer: { maxBytes: 1024, timeoutMs: 10_000 },
      personalIdentity: { hostname: '203.0.113.95', port: 22, credentialDigest: 'a'.repeat(64), initiator: A },
    })
    const boundManifest = { ...manifest([connection]), personalInitiator: A }
    const clients: { dispose: ReturnType<typeof vi.fn> }[] = []
    const connect = vi.fn(() => {
      const client = { init: async () => ({ version: 3, extensions: { 'hardlink@openssh.com': '1', 'fsync@openssh.com': '1' } }), dispose: vi.fn() }
      clients.push(client)
      return client as unknown as SftpClient
    })
    // The Host's published view: what the registry currently holds.
    const source: { remoteInitiator: WindowsInitiatorIdentity | undefined; remoteManifest: DeploymentManifest | undefined } = {
      remoteInitiator: A, remoteManifest: boundManifest,
    }
    const manager = new SshEnvironmentManager({
      manifest: boundManifest, logger, gate: eligible, custody: 'personal', exec, readFile: () => KEY_LINE,
      sftpFactory: connect, initiator: A,
    })
    const rebind = bindSshInitiatorRebind(manager, source, source.remoteInitiator)
    try {
      const first = await manager.openSftp('vps-app')
      const copy = await manager.openTransferSftp('vps-app', new AbortController().signal)
      expect(connect).toHaveBeenCalledTimes(2)
      expect(manager.sftpGenerationOf('vps-app')).toBe(first.generation)

      // A same-generation manifest rebind keeps the cached session alive.
      source.remoteManifest = { ...boundManifest, configVersion: 'personal-2' }
      await rebind()
      expect(manager.sftpGenerationOf('vps-app')).toBe(first.generation)

      // The published generation moving on retires: a pending open already
      // resolves before the check resumes and must fail instead of being
      // handed out.
      source.remoteInitiator = undefined
      source.remoteManifest = undefined
      const cached = manager.openSftp('vps-app')
      const rejection = expect(cached).rejects.toMatchObject({ code: 'initiator-mismatch' })
      await rebind()
      await rejection
      expect(manager.capability).toEqual({ eligible: false, reason: 'initiator-mismatch' })
      expect(manager.sftpGenerationOf('vps-app')).toBe('stale')
      expect(manager.generationOf('vps-app')).toBe('stale')
      expect(copy.live()).toBe(false)
      expect(manager.deployment.environments).toHaveLength(0)

      // The same spelling returning is a NEW generation — this manager's
      // access is gone for good, never rebound.
      source.remoteInitiator = { kind: 'windows-openssh' }
      source.remoteManifest = boundManifest
      await rebind()
      await expect(manager.openSftp('vps-app')).rejects.toMatchObject({ code: 'initiator-mismatch' })
      await expect(manager.openTransferSftp('vps-app', new AbortController().signal)).rejects.toMatchObject({ code: 'initiator-mismatch' })
      await expect(manager.open('vps-app', '/srv/dsh/work/app')).rejects.toMatchObject({ code: 'initiator-mismatch' })
      expect(connect).toHaveBeenCalledTimes(2)
      await manager.disposeAll()
      for (const client of clients) expect(client.dispose).toHaveBeenCalledExactlyOnceWith()
    } finally {
      await manager.disposeAll()
    }
  })

  it('retires on an Ubuntu to Debian switch and ignores an equal spelling on a new reference', async () => {
    const A = { kind: 'wsl' as const, distribution: 'Ubuntu 24.04', user: 'ci' }
    const C = { kind: 'wsl' as const, distribution: 'Debian 13', user: 'ci' }
    const connection = environment({
      transfer: { maxBytes: 1024, timeoutMs: 10_000 },
      personalIdentity: { hostname: '203.0.113.95', port: 22, credentialDigest: 'a'.repeat(64), initiator: A },
    })
    const boundManifest = { ...manifest([connection]), personalInitiator: A }
    const source: { remoteInitiator: WindowsInitiatorIdentity | undefined; remoteManifest: DeploymentManifest | undefined } = {
      remoteInitiator: A, remoteManifest: boundManifest,
    }
    const manager = new SshEnvironmentManager({
      manifest: boundManifest, logger, gate: eligible, custody: 'personal', exec, readFile: () => KEY_LINE,
      initiator: A,
    })
    const rebind = bindSshInitiatorRebind(manager, source, source.remoteInitiator)
    try {
      // Generations are compared by reference: the published identity moving
      // to another distribution retires, and so does an equal spelling on a
      // new object.
      for (const next of [C, { ...A }]) {
        source.remoteInitiator = next
        await rebind()
      }
      expect(manager.capability).toEqual({ eligible: false, reason: 'initiator-mismatch' })
      await expect(manager.openSftp('vps-app')).rejects.toMatchObject({ code: 'initiator-mismatch' })
      await expect(manager.open('vps-app', '/srv/dsh/work/app')).rejects.toMatchObject({ code: 'initiator-mismatch' })
    } finally {
      await manager.disposeAll()
    }
  })
})


const officialGate = classifySshCapability({
  platform: process.platform, local: classifyInstallation(),
  readVersion: sshPackageVersion, privateCopy: sshPrivateCopy,
})

it.skipIf(officialGate.status !== 'eligible')('mounts the injected connection with the official provider context after identity checks', async () => {
  const binding = environment()
  const assertOpen = vi.fn()
  const connectionFactory = vi.fn(() => (ctx: Context) => {
    const ready = Promise.resolve({ platform: 'linux', workspace: binding.connection.workspace, protocol: 1 })
    ctx.provide('ssh', { ready, assertOpen } as never)
  })
  const manager = new SshEnvironmentManager({
    manifest: manifest([binding]), logger, gate: officialGate, allowUnattestedForTesting: true,
    exec, readFile: () => KEY_LINE, connectionFactory,
  })
  try {
    const opened = await manager.open('vps-app')
    expect(connectionFactory).toHaveBeenCalledExactlyOnceWith({
      environment: binding, gate: officialGate,
      lifetime: expect.objectContaining({ current: expect.any(Function), lost: expect.any(Function) }),
      config: { host: binding.connection.host, launch: { kind: 'node-script', node: binding.connection.nodePath },
        helper: binding.connection.helperPath, helperHash: binding.helper.sha256, workspace: binding.connection.workspace },
    })
    expect(typeof opened.sandbox.confine).toBe('function')
    expect(typeof opened.subprocess.spawn).toBe('function')
    opened.assertAlive()
    expect(assertOpen).toHaveBeenCalled()
  } finally { await manager.disposeAll() }
})


describe('shared SFTP openings', () => {
  it('cancels only the waiting caller and retains the live generation on an unrelated rebind', async () => {
    const connection = environment({ transfer: { maxBytes: 1024, timeoutMs: 10_000 } })
    const entered = Promise.withResolvers<void>()
    const handshake = Promise.withResolvers<{ version: number; extensions: Record<string, string> }>()
    const client = { init: () => { entered.resolve(); return handshake.promise }, dispose: vi.fn() }
    const connect = vi.fn(() => client as unknown as SftpClient)
    const manager = new SshEnvironmentManager({
      manifest: manifest([connection]), logger, gate: eligible, custody: 'personal', exec, readFile: () => KEY_LINE,
      sftpFactory: connect,
    })
    const controller = new AbortController()
    try {
      const first = manager.openSftp('vps-app', controller.signal)
      const second = manager.openSftp('vps-app')
      await entered.promise
      controller.abort()
      await expect(first).rejects.toMatchObject({ name: 'AbortError' })
      handshake.resolve({ version: 3, extensions: { 'hardlink@openssh.com': '1', 'fsync@openssh.com': '1' } })
      const opened = await second
      expect(connect).toHaveBeenCalledExactlyOnceWith(connection, expect.any(Function))
      expect(client.dispose).not.toHaveBeenCalled()

      manager.rebind(manifest([{ ...connection, displayName: 'Renamed' }, environment({ environmentId: 'vps-other' })]))
      expect(await manager.openSftp('vps-app')).toBe(opened)
      expect(manager.sftpGenerationOf('vps-app')).toBe(opened.generation)

      manager.rebind(manifest([{ ...connection, hostKey: `SHA256:${'B'.repeat(43)}` }]))
      expect(manager.sftpGenerationOf('vps-app')).toBe('stale')
      await expect.poll(() => client.dispose.mock.calls.length).toBe(1)
    } finally {
      await manager.disposeAll()
    }
  })
})


it('gives simultaneous copies separate SFTP channels', async () => {
  const connection = environment({ transfer: { maxBytes: 1024, timeoutMs: 10_000 } })
  const manager = new SshEnvironmentManager({
    manifest: manifest([connection]), logger, gate: eligible, custody: 'personal', exec, readFile: () => KEY_LINE,
  })
  const clients: { dispose: ReturnType<typeof vi.fn> }[] = []
  const connect = vi.spyOn(SftpClient, 'connect').mockImplementation(() => {
    const client = { init: async () => ({ version: 3, extensions: { 'hardlink@openssh.com': '1', 'fsync@openssh.com': '1' } }), dispose: vi.fn() }
    clients.push(client)
    return client as never
  })
  try {
    const signal = new AbortController().signal
    const first = await manager.openTransferSftp('vps-app', signal)
    const second = await manager.openTransferSftp('vps-app', signal)
    expect(second.generation).not.toBe(first.generation)
    await first.dispose()
    expect(first.live()).toBe(false)
    expect(second.live()).toBe(true)
    expect(clients[1]!.dispose).not.toHaveBeenCalled()
  } finally {
    await manager.disposeAll()
    connect.mockRestore()
  }
})
