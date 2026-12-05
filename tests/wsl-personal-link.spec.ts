import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { RemoteEnvironment } from '../src/remote/manifest.ts'
import { createWslGuestPersonalManagement } from '../src/remote/initiator/wsl-personal-management.ts'
import {
  publishWslPersonalLink, restoreWslPersonalUserConfig, wslPersonalLinkProjectionDigest,
  wslPersonalLinkStatus, type WslLinkTarget,
} from '../src/remote/initiator/wsl-personal-link.ts'
import { requireEffectiveManagedSshConfig } from '../src/remote/initiator/managed-link-effective.ts'

const store = 'a'.repeat(64)
const otherStore = 'b'.repeat(64)
const fixtureParent = realpathSync(process.env.DSH_TEST_FIXTURE_PARENT ?? homedir())

function fixtureHome(prefix = 'dsh-wsl-link-test-'): string {
  return mkdtempSync(join(fixtureParent, prefix))
}

async function withHome<T>(use: (home: string) => Promise<T>, prefix?: string): Promise<T> {
  const home = fixtureHome(prefix)
  try {
    return await use(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function hostMaterial(seed: number): { readonly material: string; readonly fingerprint: string } {
  const material = Buffer.alloc(32, seed).toString('base64')
  return {
    material,
    fingerprint: `SHA256:${createHash('sha256').update(Buffer.from(material, 'base64')).digest('base64').replace(/=+$/u, '')}`,
  }
}

function target(id: string, seed = 1, options: { readonly hostname?: string; readonly account?: string; readonly key?: Buffer; readonly host?: string } = {}): WslLinkTarget {
  const { material, fingerprint } = hostMaterial(seed)
  const hostname = options.hostname ?? 'build.internal'
  const environment: RemoteEnvironment = {
    environmentId: id,
    platform: 'linux',
    account: options.account ?? 'deploy',
    hostKey: fingerprint,
    namespace: id,
    transport: 'helper',
    helper: null,
    connection: { host: options.host ?? `dsh-${id}` },
    credentialIsolation: 'unattested',
    personalIdentity: { hostname, port: 22, credentialDigest: 'c'.repeat(64) },
  }
  return {
    environment,
    key: options.key ?? Buffer.from(`synthetic-openssh-key-${seed}`),
    knownHost: `${hostname} ssh-ed25519 ${material}`,
  }
}

function writeUserConfig(home: string, text: string): void {
  const sshDir = join(home, '.ssh')
  mkdirSync(sshDir, { mode: 0o700 })
  chmodSync(sshDir, 0o700)
  writeFileSync(join(sshDir, 'config'), text)
  chmodSync(join(sshDir, 'config'), 0o600)
}

const mode = (path: string): number => statSync(path).mode & 0o777
const rootOf = (home: string): string => join(home, '.ssh', '.dsh-personal')
const userConfigOf = (home: string): string => join(home, '.ssh', 'config')
const includeOf = (home: string): string => `Include "${join(home, '.ssh', '.dsh-personal', 'ssh_config').replaceAll('\\', '/')}"`

function strictVerifier(home: string, ids: readonly string[]) {
  return async (environments: readonly RemoteEnvironment[], configFile: string, knownHostsById: ReadonlyMap<string, string>): Promise<void> => {
    expect(environments.map(environment => environment.environmentId)).toEqual([...ids].sort())
    expect([...knownHostsById.keys()].sort()).toEqual([...ids].sort())
    const text = readFileSync(configFile, 'utf8')
    expect(text).toMatch(/^# dsh-wsl-link-v1 [0-9a-f]{64} [0-9a-f]{64} gen-[0-9a-f-]{36}\n/u)
    for (const directive of [
      'IdentityAgent none', 'IdentitiesOnly yes', 'GlobalKnownHostsFile none', 'StrictHostKeyChecking yes',
      'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'ForwardAgent no', 'ClearAllForwardings yes',
      'ProxyCommand none', 'ControlMaster no', 'ControlPath none', 'ControlPersist no', 'UpdateHostKeys no', 'PermitLocalCommand no',
    ]) expect(text).toContain(directive)
    expect(text).not.toContain('synthetic-openssh-key')
    expect(mode(configFile)).toBe(0o600)
    for (const id of ids) {
      const knownHosts = knownHostsById.get(id)
      expect(knownHosts).toBeDefined()
      expect(knownHosts!.startsWith(join(home, '.ssh', '.dsh-personal', 'gen-'))).toBe(true)
      expect(knownHosts!.endsWith(`/kh-${id}`)).toBe(true)
      const keyFile = knownHosts!.replace(`/kh-${id}`, `/id-${id}`)
      expect(text).toContain(`IdentityFile "${keyFile}"`)
      expect(text).toContain(`UserKnownHostsFile "${knownHosts}"`)
      expect(mode(keyFile)).toBe(0o600)
      expect(mode(knownHosts!)).toBe(0o600)
    }
  }
}

async function publish(home: string, targets: readonly WslLinkTarget[], verify = strictVerifier(home, targets.map(item => item.environment.environmentId)), guard: () => void = () => {}) {
  return await publishWslPersonalLink({ home, requireNativeFs: true }, store, targets, guard, verify)
}

describe.skipIf(process.platform !== 'linux')('WSL personal Link protected publication', () => {
  it('rejects effective OpenSSH output with a second identity or unsafe mediator', () => {
    const base = ['identityfile /managed/key', 'identitiesonly yes', 'identityagent none', 'proxycommand none', 'proxyjump none', 'hostkeyalias none', 'canonicalizehostname false'].join('\n')
    expect(() => requireEffectiveManagedSshConfig(base, '/managed/key')).not.toThrow()
    expect(() => requireEffectiveManagedSshConfig(`${base}\nidentityfile /other/key`, '/managed/key')).toThrow('managed identity')
    expect(() => requireEffectiveManagedSshConfig(base.replace('proxycommand none', 'proxycommand proxy.invalid'), '/managed/key')).toThrow('managed identity')
  })

  it('publishes to an absent user config without a backup and reports exact status', async () => {
    await withHome(async home => {
      const item = target('dev-box')
      const originalKey = Buffer.from(item.key)
      const verify = vi.fn(strictVerifier(home, ['dev-box']))
      const guard = vi.fn()
      const receipt = await publish(home, [item], verify, guard)
      expect(receipt.backupName).toBeUndefined()
      expect(receipt.backupDigest).toBeUndefined()
      expect(receipt.userConfigDigest).toMatch(/^[0-9a-f]{64}$/u)
      expect(verify).toHaveBeenCalledTimes(1)
      expect(guard).toHaveBeenCalledTimes(2)
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe(`${includeOf(home)}\n`)
      expect(mode(userConfigOf(home))).toBe(0o600)
      expect(mode(rootOf(home))).toBe(0o700)
      const entries = readdirSync(rootOf(home)).sort()
      expect(entries.filter(name => name === 'ssh_config')).toEqual(['ssh_config'])
      const generation = entries.find(name => name.startsWith('gen-'))
      expect(generation).toBeDefined()
      expect(readdirSync(join(rootOf(home), generation!)).sort()).toEqual(['id-dev-box', 'kh-dev-box'])
      expect(readFileSync(join(rootOf(home), 'ssh_config'), 'utf8')).toContain(`# dsh-wsl-link-v1 ${store} ${receipt.digest} ${generation}`)
      expect(wslPersonalLinkStatus({ home, requireNativeFs: true }, store, receipt.digest, [item.environment])).toBe(true)
      expect(wslPersonalLinkStatus({ home, requireNativeFs: true }, otherStore, receipt.digest, [item.environment])).toBe(false)
      expect(item.key.equals(originalKey)).toBe(true)
      expect(() => restoreWslPersonalUserConfig({ home, requireNativeFs: true }, receipt)).toThrowError(expect.objectContaining({ code: 'personal-config-conflict' }))
    })
  })

  it('preserves CRLF bytes in the same-directory backup, is idempotent, rotates, and cleans the stale generation', async () => {
    await withHome(async home => {
      const original = 'first line\r\nHost example\r\n  HostName example.internal\r\n'
      writeUserConfig(home, original)
      const first = target('dev-box', 1)
      const firstReceipt = await publish(home, [first])
      expect(firstReceipt.backupName).toMatch(/^config\.dsh-backup-[0-9a-f-]{36}$/u)
      const backupPath = join(home, '.ssh', firstReceipt.backupName!)
      expect(readFileSync(backupPath)).toEqual(Buffer.from(original, 'utf8'))
      expect(mode(backupPath)).toBe(0o600)
      const linked = readFileSync(userConfigOf(home), 'utf8')
      expect(linked).toBe(`${includeOf(home)}\n${original}`)
      const stableBefore = readFileSync(join(rootOf(home), 'ssh_config'), 'utf8')
      const firstGeneration = stableBefore.split('\n')[0]!.split(' ').at(-1)!

      const mustNotVerify = vi.fn(async () => { throw new Error('idempotence must not reverify') })
      const secondReceipt = await publish(home, [first], mustNotVerify)
      expect(mustNotVerify).not.toHaveBeenCalled()
      expect(secondReceipt.digest).toBe(firstReceipt.digest)
      expect(secondReceipt.backupName).toBeUndefined()
      expect(readFileSync(join(rootOf(home), 'ssh_config'), 'utf8')).toBe(stableBefore)
      expect(existsSync(join(rootOf(home), firstGeneration))).toBe(true)

      const rotatedTarget = { ...first, key: Buffer.from('synthetic-openssh-key-rotated') }
      const rotatedReceipt = await publish(home, [rotatedTarget])
      expect(rotatedReceipt.digest).not.toBe(firstReceipt.digest)
      const rotatedStable = readFileSync(join(rootOf(home), 'ssh_config'), 'utf8')
      const secondGeneration = rotatedStable.split('\n')[0]!.split(' ').at(-1)!
      expect(secondGeneration).not.toBe(firstGeneration)
      expect(existsSync(join(rootOf(home), firstGeneration))).toBe(false)
      expect(existsSync(join(rootOf(home), secondGeneration))).toBe(true)
      expect(readdirSync(join(rootOf(home), secondGeneration)).sort()).toEqual(['id-dev-box', 'kh-dev-box'])
      expect(readdirSync(join(home, '.ssh')).filter(name => name.startsWith('config.dsh-backup-'))).toHaveLength(1)
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe(linked)
      expect(wslPersonalLinkStatus({ home, requireNativeFs: true }, store, rotatedReceipt.digest, [first.environment])).toBe(true)
      expect(wslPersonalLinkStatus({ home, requireNativeFs: true }, store, firstReceipt.digest, [first.environment])).toBe(false)
    })
  })

  it('restores exact CRLF original bytes from the receipt and refuses a swapped current config', async () => {
    await withHome(async home => {
      const original = 'alpha\r\nbeta\r\n'
      writeUserConfig(home, original)
      const receipt = await publish(home, [target('dev-box')])
      expect(readFileSync(userConfigOf(home), 'utf8')).not.toBe(original)
      restoreWslPersonalUserConfig({ home, requireNativeFs: true }, receipt)
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe(original)
      expect(existsSync(join(home, '.ssh', receipt.backupName!))).toBe(true)
      const generationEntries = readdirSync(rootOf(home)).filter(name => name.startsWith('gen-'))
      expect(generationEntries).toHaveLength(1)
      appendFileSync(userConfigOf(home), 'swapped\r\n')
      expect(() => restoreWslPersonalUserConfig({ home, requireNativeFs: true }, receipt)).toThrowError(expect.objectContaining({ code: 'personal-config-conflict' }))
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe(`${original}swapped\r\n`)
    })
  })

  it('refuses symlinked, hard-linked, and broadly writable ssh file objects', async () => {
    await withHome(async home => {
      const real = join(home, 'real-ssh')
      mkdirSync(real, { mode: 0o700 })
      symlinkSync(real, join(home, '.ssh'), 'dir')
      await expect(publish(home, [target('dev-box')])).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    })
    await withHome(async home => {
      const sshDir = join(home, '.ssh')
      mkdirSync(sshDir, { mode: 0o700 })
      writeFileSync(join(home, 'config-target'), 'symlinked\n')
      chmodSync(join(home, 'config-target'), 0o600)
      symlinkSync(join(home, 'config-target'), userConfigOf(home))
      await expect(publish(home, [target('dev-box')])).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
      expect(readFileSync(join(home, 'config-target'), 'utf8')).toBe('symlinked\n')
    })
    await withHome(async home => {
      writeUserConfig(home, 'hardlinked\n')
      linkSync(userConfigOf(home), join(home, '.ssh', 'config-copy'))
      await expect(publish(home, [target('dev-box')])).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe('hardlinked\n')
    })
    await withHome(async home => {
      writeUserConfig(home, 'wide-file\n')
      chmodSync(userConfigOf(home), 0o644)
      await expect(publish(home, [target('dev-box')])).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe('wide-file\n')
    })
    await withHome(async home => {
      writeUserConfig(home, 'wide\n')
      chmodSync(join(home, '.ssh'), 0o755)
      await expect(publish(home, [target('dev-box')])).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe('wide\n')
    })
  })

  it('refuses another store and an invalid owned stable sink before mutation', async () => {
    await withHome(async home => {
      writeUserConfig(home, 'original\n')
      const receipt = await publish(home, [target('dev-box')])
      const stablePath = join(rootOf(home), 'ssh_config')
      const stableBefore = readFileSync(stablePath, 'utf8')
      const userBefore = readFileSync(userConfigOf(home), 'utf8')
      await expect(publishWslPersonalLink({ home, requireNativeFs: true }, otherStore, [target('dev-box')], () => {}, strictVerifier(home, ['dev-box'])))
        .rejects.toMatchObject({ code: 'personal-config-conflict' })
      expect(readFileSync(stablePath, 'utf8')).toBe(stableBefore)
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe(userBefore)

      writeFileSync(stablePath, `${stableBefore}# invalid owned sink\n`)
      chmodSync(stablePath, 0o600)
      await expect(publish(home, [target('dev-box')])).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
      expect(readFileSync(stablePath, 'utf8')).toBe(`${stableBefore}# invalid owned sink\n`)
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe(userBefore)
      expect(wslPersonalLinkStatus({ home, requireNativeFs: true }, store, receipt.digest, [target('dev-box').environment])).toBe(false)
    })
  })

  it('maps verifier failure to a fixed error and cleans non-active staged keys without touching user config', async () => {
    await withHome(async home => {
      writeUserConfig(home, 'untouched\n')
      const secretKey = Buffer.from('synthetic-openssh-key-proof-failure')
      const item = { ...target('dev-box'), key: secretKey }
      const failure = await publishWslPersonalLink({ home, requireNativeFs: true }, store, [item], () => {}, async () => {
        throw new Error(`sensitive ${home} synthetic-openssh-key-proof-failure`)
      }).catch(error => error)
      expect(failure).toMatchObject({ code: 'ssh-config-link-failed' })
      expect(String(failure.message)).not.toContain(home)
      expect(String(failure.message)).not.toContain('synthetic-openssh-key-proof-failure')
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe('untouched\n')
      expect(readdirSync(rootOf(home))).toEqual([])
      expect(readdirSync(join(home, '.ssh')).filter(name => name.startsWith('config.dsh-backup-'))).toEqual([])
      expect(secretKey.toString()).toBe('synthetic-openssh-key-proof-failure')
    })
  })

  it('detects guard-window user config drift before any stable publication', async () => {
    await withHome(async home => {
      writeUserConfig(home, 'base\n')
      let guards = 0
      const guard = (): void => {
        guards += 1
        if (guards === 2) appendFileSync(userConfigOf(home), 'drift\n')
      }
      const failure = await publish(home, [target('dev-box')], strictVerifier(home, ['dev-box']), guard).catch(error => error)
      expect(failure).toMatchObject({ code: 'personal-config-conflict' })
      expect(guards).toBe(2)
      expect(readdirSync(rootOf(home))).toEqual([])
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe('base\ndrift\n')
    })
  })

  it('refuses a held publication lock without waiting, deleting it, or mutating user config', async () => {
    await withHome(async home => {
      writeUserConfig(home, 'locked\n')
      mkdirSync(rootOf(home), { mode: 0o700 })
      mkdirSync(join(rootOf(home), 'link.lock'), { mode: 0o700 })
      await expect(publish(home, [target('dev-box')])).rejects.toMatchObject({ code: 'personal-config-conflict' })
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe('locked\n')
      expect(readdirSync(rootOf(home))).toEqual(['link.lock'])
    })
  })

  it('rejects duplicate, malformed, oversized, and case-mismatched targets before any file mutation', async () => {
    await withHome(async home => {
      const validTarget = target('dev-box')
      const cases: readonly (readonly WslLinkTarget[])[] = [
        [validTarget, target('dev-box', 2)],
        [{ ...validTarget, key: Buffer.alloc(0) }],
        [{ ...validTarget, key: Buffer.alloc(128 * 1024 + 1, 1) }],
        [{ ...target('dev-box', 1, { host: 'other-alias' }) }],
        [{ ...validTarget, knownHost: validTarget.knownHost.replace(/[A-Za-z0-9+/]+={0,2}$/u, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA') }],
      ]
      for (const items of cases) {
        await expect(publishWslPersonalLink({ home, requireNativeFs: true }, store, items, () => {}, async () => {}))
          .rejects.toMatchObject({ code: 'ssh-config-link-failed' })
      }
      expect(existsSync(join(home, '.ssh'))).toBe(false)
    })
  })

  it('keeps generated aliases and mixed-case paths case-sensitive in exact config references', async () => {
    await withHome(async home => {
      const first = target('zeta-box', 3)
      const second = target('alpha-box', 4)
      await publish(home, [first, second])
      const stable = readFileSync(join(rootOf(home), 'ssh_config'), 'utf8')
      expect(stable.indexOf('Host dsh-alpha-box')).toBeLessThan(stable.indexOf('Host dsh-zeta-box'))
      expect(stable).toContain(`IdentityFile "${home}/.ssh/.dsh-personal/`)
      expect(stable).not.toContain(home.toLowerCase() === home ? 'case-mutation-sentinel' : home.toLowerCase())
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe(`${includeOf(home)}\n`)
    }, 'Dsh-Wsl-Link-Case-')
  })

  it('rejects a non-native filesystem when the production native-fs proof is required', async () => {
    if (!existsSync('/dev/shm')) return
    const home = mkdtempSync('/dev/shm/dsh-wsl-link-test-')
    try {
      chmodSync(home, 0o700)
      await expect(publishWslPersonalLink({ home, requireNativeFs: true }, store, [target('dev-box')], () => {}, async () => {}))
        .rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('proves published key bytes rather than owner, mode, or stable metadata for status', async () => {
    await withHome(async home => {
      const item = target('dev-box')
      const receipt = await publish(home, [item])
      expect(wslPersonalLinkStatus({ home, requireNativeFs: true }, store, receipt.digest, [item.environment])).toBe(true)
      const stable = readFileSync(join(rootOf(home), 'ssh_config'), 'utf8')
      const generation = stable.split('\n')[0]!.split(' ').at(-1)!
      const keyPath = join(rootOf(home), generation, 'id-dev-box')
      writeFileSync(keyPath, 'wrong-key-bytes-with-same-policy')
      chmodSync(keyPath, 0o600)
      expect(mode(keyPath)).toBe(0o600)
      expect(wslPersonalLinkStatus({ home, requireNativeFs: true }, store, receipt.digest, [item.environment])).toBe(false)
    })
  })

  it('refuses a restore receipt whose stable link projection does not match and leaves bytes unchanged', async () => {
    await withHome(async home => {
      const original = 'restore-proof\r\n'
      writeUserConfig(home, original)
      const receipt = await publish(home, [target('dev-box')])
      const linked = readFileSync(userConfigOf(home), 'utf8')
      expect(() => restoreWslPersonalUserConfig({ home, requireNativeFs: true }, { ...receipt, digest: '0'.repeat(64) }))
        .toThrowError(expect.objectContaining({ code: 'personal-config-conflict' }))
      expect(readFileSync(userConfigOf(home), 'utf8')).toBe(linked)
    })
  })


  it('publishes through the guest with real OpenSSH identity verification', async context => {
    if (!existsSync('/usr/bin/ssh') || !existsSync('/usr/bin/ssh-keygen')) context.skip('OpenSSH is not installed')
    await withHome(async home => {
      const generated = join(home, 'fixture-key')
      execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', generated])
      const key = readFileSync(generated)
      try {
        const publicBlob = readFileSync(`${generated}.pub`, 'utf8').split(' ')[1]!
        const hostKey = `SHA256:${createHash('sha256').update(Buffer.from(publicBlob, 'base64')).digest('base64').replace(/=+$/u, '')}`
        const hostname = 'fixture.invalid'
        const port = 32225
        const item = target('dev-box', 1, { key, hostname })
        const environment = { ...item.environment, hostKey, personalIdentity: { ...item.environment.personalIdentity!, port } }
        const knownHost = `[${hostname}]:${port} ssh-ed25519 ${publicBlob}`
        const digest = wslPersonalLinkProjectionDigest([{ environmentId: environment.environmentId, hostname, port, account: environment.account, hostKey, credentialDigest: environment.personalIdentity.credentialDigest, keyDigest: createHash('sha256').update(key).digest('hex'), knownHostDigest: createHash('sha256').update(knownHost).digest('hex') }])
        const management = createWslGuestPersonalManagement({ home, ssh: realpathSync('/usr/bin/ssh') }, { requireNativeFs: true })
        const signal = new AbortController().signal
        await expect(management.publishLink!([environment], { store, digest, targets: [{ environmentId: environment.environmentId, key: key.toString('base64'), knownHost }] }, signal)).resolves.toMatchObject({ store, digest })
        await expect(management.linkStatus!([environment], { store, digest, environmentIds: [environment.environmentId] }, signal)).resolves.toEqual({ linked: true })
        const bin = join(home, 'bin')
        mkdirSync(bin, { mode: 0o700 })
        writeFileSync(join(bin, 'ssh'), `#!/bin/sh
exec /usr/bin/ssh -F '${userConfigOf(home)}' "$@"
`, { mode: 0o700 })
        writeFileSync(join(bin, 'ssh-keygen'), `#!/bin/sh
exec /usr/bin/ssh-keygen "$@"
`, { mode: 0o700 })
        chmodSync(join(bin, 'ssh'), 0o700)
        chmodSync(join(bin, 'ssh-keygen'), 0o700)
        const proofManagement = createWslGuestPersonalManagement({ home, ssh: realpathSync(join(bin, 'ssh')) }, { requireNativeFs: true })
        const proofInput = { store, digest, environmentIds: [environment.environmentId], toolEnvironmentId: environment.environmentId }
        const proof = await proofManagement.linkStatus!([environment], proofInput, signal)
        expect(proof.linked).toBe(true)
        expect(proof.stamp).toMatch(/^[0-9a-f]{64}$/u)
        const effective = execFileSync('/usr/bin/ssh', ['-G', '-F', userConfigOf(home), environment.connection.host], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        expect(effective).toContain(`hostname ${hostname}\n`)
        expect(effective).toContain(`port ${port}\n`)
        const generation = readdirSync(rootOf(home)).find(name => name.startsWith('gen-'))!
        appendFileSync(join(rootOf(home), generation, `id-${environment.environmentId}`), 'stale-byte')
        await expect(proofManagement.linkStatus!([environment], proofInput, signal)).resolves.toEqual({ linked: false })
      } finally { key.fill(0) }
    })
  })

  it('projection digest is order-independent and excludes unrelated environment metadata', () => {
    const record = {
      environmentId: 'dev-box',
      hostname: 'build.internal',
      port: 22,
      account: 'deploy',
      hostKey: `SHA256:${'A'.repeat(43)}`,
      credentialDigest: 'c'.repeat(64),
      keyDigest: 'd'.repeat(64),
      knownHostDigest: 'e'.repeat(64),
    }
    const other = { ...record, environmentId: 'other-box', keyDigest: 'f'.repeat(64) }
    expect(wslPersonalLinkProjectionDigest([record, other])).toBe(wslPersonalLinkProjectionDigest([other, record]))
    expect(wslPersonalLinkProjectionDigest([record])).not.toBe(wslPersonalLinkProjectionDigest([{ ...record, keyDigest: '0'.repeat(64) }]))
  })
})
