/** Windows protected credential store and managed SSH files: real NTFS plus
 * fixed System32 OpenSSH parsing evidence. All keys, passwords and targets are
 * synthetic temporary fixtures; no network and no operator SSH file is read. */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { windowsOpenSshCommands, windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'
import { unlockWindowsPrivateKey } from '../src/remote/initiator/windows-key-unlock.ts'
import type { PersonalConfig } from '../src/remote/personal/config.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { proveWindowsManagedSshFiles, readWindowsUserSshConfig, recordWindowsKnownHost, renderWindowsSshConfig, windowsSshConfigLinked, windowsSshConfigText } from '../src/remote/personal/windows-ssh-files.ts'
import { parseSshConfigAliases } from '../src/remote/personal/ssh-files.ts'
import { RegistryAuthorityLease } from '../src/registry-lease.ts'

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-wincred-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const keyMaterial = (char: string): string => Buffer.from(`fixture-${char}`).toString('base64').replace(/=+$/u, '')

const managedConfig = (hostname = 'fixture.internal', port = 2222): PersonalConfig => ({
  schemaVersion: 2,
  revision: 1,
  environments: [{
    environmentId: 'dev-box',
    platform: 'linux',
    endpoint: { hostname, port, user: 'builder' },
    credential: { kind: 'managed', credentialId: '0123456789ab' },
    hostKey: `SHA256:${'A'.repeat(43)}`,
    helper: null,
  }],
  bindings: [],
})

const expectCredentialCode = async (operation: () => unknown | Promise<unknown>, code: string): Promise<void> => {
  try {
    await operation()
  } catch (error) {
    expect(error).toMatchObject({ code })
    return
  }
  throw new Error(`expected credential error ${code}`)
}

describe.skipIf(process.platform !== 'win32')('Windows credential store', () => {
  it('stores, reads, lists and removes passwords without exposing secret paths or bytes in metadata', async () => {
    const root = tmp()
    const credentialRoot = join(root, 'credentials')
    const store = new WindowsCredentialStore(credentialRoot)
    expect(existsSync(join(credentialRoot, 'keys'))).toBe(true)
    expect(existsSync(join(credentialRoot, 'secrets'))).toBe(true)

    const victim = await store.savePassword('acl victim', 'victim-password')
    expect(victim).toMatchObject({ kind: 'password', label: 'acl victim' })
    expect(victim).not.toHaveProperty('secretFile')
    expect(store.list()).toEqual([victim])
    expect(readFileSync(join(credentialRoot, 'credentials.json'), 'utf8')).not.toContain('victim-password')

    const victimBytes = store.readPassword(victim.id)
    expect(victimBytes?.toString('utf8')).toBe('victim-password')
    victimBytes?.fill(0)
    expect(store.readPassword('../outside')).toBeUndefined()
    expect(store.readPassword('..\\outside')).toBeUndefined()

    execFileSync(join(windowsSystem32(), 'icacls.exe'), [join(credentialRoot, 'secrets', victim.id), '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    expect(() => store.readPassword(victim.id)).toThrowError(/credential store is not safely accessible|protected local NTFS|private file security/)
    await expectCredentialCode(() => store.remove(victim.id, () => false), 'credential-root-unsafe')
    expect(store.list().some(record => record.id === victim.id)).toBe(true)

    const saved = await store.savePassword('fixture password', 'synthetic-password')
    const bytes = store.readPassword(saved.id)
    expect(bytes?.toString('utf8')).toBe('synthetic-password')
    bytes?.fill(0)
    await expectCredentialCode(() => store.remove(saved.id, () => true), 'credential-in-use')
    await store.remove(saved.id, () => false)
    expect(store.readPassword(saved.id)).toBeUndefined()
    expect(store.list().some(record => record.id === saved.id)).toBe(false)
    expect(existsSync(join(credentialRoot, 'secrets', saved.id))).toBe(false)
  })

  it('generates and imports ed25519 keys through the protected native keygen flow', async (context) => {
    const { keygen } = windowsOpenSshCommands()
    if (!existsSync(keygen)) context.skip('Windows OpenSSH Client is not installed')
    const root = tmp()
    const credentialRoot = join(root, 'credentials')
    const store = new WindowsCredentialStore(credentialRoot)

    const generated = await store.generate('generated fixture')
    expect(generated.kind).toBe('key')
    expect(generated.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=* dsh-[0-9a-f]{12}$/u)
    expect(generated.publicKey?.endsWith(`dsh-${generated.id}`)).toBe(true)
    expect(generated.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/u)
    const finalKey = join(credentialRoot, 'keys', generated.id)
    expect(readFileSync(`${finalKey}.pub`, 'utf8').trim()).toBe(generated.publicKey)
    const derived = execFileSync(keygen, ['-y', '-f', finalKey], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }).trim()
    expect(derived.split(/\s+/u).slice(0, 2)).toEqual(generated.publicKey?.split(/\s+/u).slice(0, 2))
    const fingerprintOutput = execFileSync(keygen, ['-lf', `${finalKey}.pub`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }).trim()
    expect(fingerprintOutput.split(/\s+/u)[1]).toBe(generated.fingerprint)

    const privateBytes = store.readKey(generated.id)
    expect(privateBytes?.toString('utf8')).toContain('BEGIN OPENSSH PRIVATE KEY')
    const imported = await store.importKey('imported fixture', privateBytes!.toString('utf8'))
    privateBytes?.fill(0)
    expect(imported.fingerprint).toBe(generated.fingerprint)
    expect(imported.publicKey?.split(/\s+/u).slice(0, 2)).toEqual(generated.publicKey?.split(/\s+/u).slice(0, 2))
    expect(imported.publicKey?.includes('dsh-')).toBe(false)

    const metadataCount = store.list().length
    await expectCredentialCode(() => store.importKey('bad fixture', 'not a private key'), 'credential-import-failed')
    expect(store.list()).toHaveLength(metadataCount)
    expect(readdirSync(join(credentialRoot, 'keys')).filter(name => name.includes('.dsh-key-'))).toEqual([])

    const encryptedPath = join(root, 'encrypted-fixture')
    execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', 'synthetic-passphrase', '-f', encryptedPath], { stdio: 'ignore', timeout: 10000 })
    const encrypted = readFileSync(encryptedPath, 'utf8')
    await expectCredentialCode(() => store.importKey('encrypted fixture', encrypted, 'synthetic-passphrase'), 'credential-import-failed')
    expect(store.list()).toHaveLength(metadataCount)

    const finalPublic = `${finalKey}.pub`
    const publicFiles = openWindowsPersonalFiles(finalPublic)
    try {
      publicFiles.remove(finalPublic)
    } finally {
      publicFiles.close()
    }
    expect(existsSync(finalPublic)).toBe(false)
    await expect(store.remove(generated.id, () => false)).resolves.toBeUndefined()
    expect(existsSync(finalKey)).toBe(false)
    expect(store.list().some(record => record.id === generated.id)).toBe(false)
  })

  it('cleans both one-shot Askpass stages when authority is stale before spawning', async (context) => {
    const { keygen } = windowsOpenSshCommands()
    if (!existsSync(keygen)) context.skip('Windows OpenSSH Client is not installed')
    const root = tmp()
    const credentialRoot = join(root, 'credentials')
    new WindowsCredentialStore(credentialRoot).list()
    const encryptedPath = join(root, 'authority-encrypted-fixture')
    execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', 'authority-passphrase', '-f', encryptedPath], { stdio: 'ignore', timeout: 10000 })
    const encrypted = readFileSync(encryptedPath, 'utf8')
    const pending = join(credentialRoot, 'keys', `.dsh-key-${randomUUID()}`)
    const files = openWindowsPersonalFiles(pending)
    try {
      files.writeBytes(pending, Buffer.from(encrypted, 'utf8'), false, null)
    } finally {
      files.close()
    }

    await expectCredentialCode(() => unlockWindowsPrivateKey(credentialRoot, pending, 'authority-passphrase', () => {
      throw new Error('synthetic stale authority')
    }), 'credential-import-failed')
    expect(readdirSync(join(credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-askpass-'))).toEqual([])
    const proof = openWindowsPersonalFiles(pending)
    try {
      expect(proof.readOptionalBytes(pending)?.equals(Buffer.from(encrypted, 'utf8'))).toBe(true)
    } finally {
      proof.close()
    }
  })

  it('pins the packaged Askpass artifact and treats missing or tampered bytes as a fixed import failure', async () => {
    const artifactSuffix = join('runtime', 'windows-askpass', 'askpass.exe')
    const loadWithMock = async (tamper: 'missing' | 'bytes'): Promise<() => unknown> => {
      vi.resetModules()
      vi.doMock('node:fs', async importOriginal => {
        const actual = await importOriginal<typeof import('node:fs')>()
        let artifactDescriptor = -1
        return {
          ...actual,
          openSync: (path: Parameters<typeof actual.openSync>[0], flags: Parameters<typeof actual.openSync>[1], mode?: Parameters<typeof actual.openSync>[2]) => {
            const text = String(path)
            if (text.endsWith(artifactSuffix)) {
              if (tamper === 'missing') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
              artifactDescriptor = actual.openSync(path, flags, mode)
              return artifactDescriptor
            }
            return actual.openSync(path, flags, mode)
          },
          readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
            const count = actual.readSync(fd, buffer, offset, length, position)
            if (fd === artifactDescriptor && count > 0) buffer[offset] = (buffer[offset] ?? 0) ^ 1
            return count
          },
        }
      })
      try {
        const module = await import('../src/remote/initiator/windows-askpass-artifact.ts')
        return () => module.readWindowsAskpassArtifact()
      } finally {
        vi.doUnmock('node:fs')
        vi.resetModules()
      }
    }

    for (const tamper of ['missing', 'bytes'] as const) {
      const load = await loadWithMock(tamper)
      await expectCredentialCode(() => load(), 'credential-import-failed')
    }
  })

  it('re-proves mutation publication after material writes and cleans the orphan on conflict', async () => {
    const root = tmp()
    const credentialRoot = join(root, 'credentials')
    let proofs = 0
    const store = new WindowsCredentialStore(credentialRoot, undefined, undefined, true, () => {
      proofs += 1
      if (proofs === 2) throw new Error('synthetic generation shift')
    })
    await expectCredentialCode(() => store.savePassword('publication race', 'secret'), 'personal-config-conflict')
    expect(proofs).toBe(2)
    expect(store.list()).toEqual([])
    expect(readdirSync(join(credentialRoot, 'secrets'))).toEqual([])

    const established = new WindowsCredentialStore(credentialRoot)
    const saved = await established.savePassword('remove race', 'secret')
    let removeProofs = 0
    const shifting = new WindowsCredentialStore(credentialRoot, undefined, undefined, false, () => {
      removeProofs += 1
      throw new Error('synthetic generation shift')
    })
    await expectCredentialCode(() => shifting.remove(saved.id, () => false), 'personal-config-conflict')
    expect(removeProofs).toBe(1)
    expect(established.list().some(record => record.id === saved.id)).toBe(true)
    expect(existsSync(join(credentialRoot, 'secrets', saved.id))).toBe(true)
  })

  it('serializes writers through the credentials lease and refuses unsafe child directories', async () => {
    const root = tmp()
    const credentialRoot = join(root, 'credentials')
    const store = new WindowsCredentialStore(credentialRoot)
    const lease = await RegistryAuthorityLease.acquire(join(credentialRoot, 'credentials.json.lock'))
    try {
      const contender = new WindowsCredentialStore(credentialRoot)
      await expectCredentialCode(() => contender.savePassword('contended', 'secret'), 'credential-store-busy')
    } finally {
      await lease.release()
    }
    await expect(store.savePassword('after lease', 'secret')).resolves.toMatchObject({ kind: 'password' })

    const inheriting = join(root, 'inheriting')
    mkdirSync(join(inheriting, 'keys'), { recursive: true })
    expect(() => new WindowsCredentialStore(inheriting)).toThrowError(/credential store is not safely accessible|protected local NTFS/)

    const victim = join(root, 'victim')
    new WindowsCredentialStore(victim)
    rmSync(join(victim, 'keys'), { recursive: true, force: true })
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(victim, 'keys'), 'junction')
    expect(() => new WindowsCredentialStore(victim)).toThrowError(/credential store is not safely accessible|protected local NTFS/)
  })
})

describe.skipIf(process.platform !== 'win32')('Windows managed SSH files', () => {
  it('writes protected config and known_hosts that fixed System32 ssh -G can parse', (context) => {
    const { ssh } = windowsOpenSshCommands()
    if (!existsSync(ssh)) context.skip('Windows OpenSSH Client is not installed')
    const root = tmp()
    const credentialRoot = join(root, 'credential root')
    new WindowsCredentialStore(credentialRoot)
    const config = managedConfig()
    renderWindowsSshConfig(config, credentialRoot)

    const configPath = join(credentialRoot, 'ssh_config')
    const text = readFileSync(configPath, 'utf8')
    expect(text).toContain('Host dsh-dev-box')
    expect(text).toContain('HostName fixture.internal')
    expect(text).toContain('IdentityFile "')
    expect(text).toContain('/keys/0123456789ab')
    expect(text).toContain('credential root'.replaceAll('\\', '/'))
    expect(text).toBe(windowsSshConfigText(config, credentialRoot))
    expect(text).not.toContain('synthetic-password')
    expect(text).not.toContain('BEGIN OPENSSH PRIVATE KEY')

    const managedInclude = `Include "${configPath.replaceAll('\\', '/')}"`
    expect(windowsSshConfigLinked(credentialRoot, () => `${managedInclude}\nHost other\n`)).toBe(true)
    expect(windowsSshConfigLinked(credentialRoot, () => `Host other\n${managedInclude}\n`)).toBe(false)

    const resolved = execFileSync(ssh, ['-F', configPath, '-G', 'dsh-dev-box'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 })
    expect(resolved).toMatch(/^hostname fixture\.internal$/mu)
    expect(resolved).toMatch(/^user builder$/mu)
    expect(resolved).toMatch(/^port 2222$/mu)
    expect(resolved).toMatch(/^identityfile .+keys.+0123456789ab$/mu)
    expect(resolved).toMatch(/^userknownhostsfile .+known_hosts$/mu)
    expect(resolved).toMatch(/^stricthostkeychecking true$/mu)

    const first = `[fixture.internal]:2222 ssh-ed25519 ${keyMaterial('one')}`
    const adjacent = `other.example ssh-ed25519 ${keyMaterial('other')}`
    const replacement = `[fixture.internal]:2222 ssh-ed25519 ${keyMaterial('two')}`
    const uppercaseReplacement = `[FIXTURE.INTERNAL]:2222 ssh-ed25519 ${keyMaterial('upper')}`
    recordWindowsKnownHost(credentialRoot, 'fixture.internal', 2222, [first])
    recordWindowsKnownHost(credentialRoot, 'other.example', 22, [adjacent])
    recordWindowsKnownHost(credentialRoot, 'fixture.internal', 2222, [replacement])
    recordWindowsKnownHost(credentialRoot, 'FIXTURE.INTERNAL', 2222, [uppercaseReplacement])
    const hostsPath = join(credentialRoot, 'known_hosts')
    const hosts = readFileSync(hostsPath, 'utf8')
    expect(hosts).toContain(adjacent)
    expect(hosts).toContain(uppercaseReplacement)
    expect(hosts).not.toContain(first)
    expect(hosts).not.toContain(replacement)

    expect(() => recordWindowsKnownHost(credentialRoot, 'fixture.internal', 2222, [`[fixture.internal]:2222 ssh-ed25519 ${keyMaterial('bad')} extra`]))
      .toThrowError(/confirmed host key lines/)
    expect(readFileSync(hostsPath, 'utf8')).toBe(hosts)
    expect(() => recordWindowsKnownHost(credentialRoot, 'fixture.internal', 2222, [`[fixture.internal]:2222 ssh-ed25519 ${keyMaterial('bad')}\n`]))
      .toThrowError(/confirmed host key lines/)
    expect(readFileSync(hostsPath, 'utf8')).toBe(hosts)

    execFileSync(join(windowsSystem32(), 'icacls.exe'), [configPath, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    expect(() => renderWindowsSshConfig(config, credentialRoot)).toThrowError(/personal store|protected local NTFS|private file security/)
  })

  it('proves the current derived config, known_hosts and key presence without reading key bytes', () => {
    const root = tmp()
    const credentialRoot = join(root, 'credentials')
    new WindowsCredentialStore(credentialRoot)
    const config = managedConfig()
    renderWindowsSshConfig(config, credentialRoot)
    recordWindowsKnownHost(credentialRoot, 'fixture.internal', 2222, [`[fixture.internal]:2222 ssh-ed25519 ${keyMaterial('current')}`])
    const keyPath = join(credentialRoot, 'keys', '0123456789ab')
    const keys = openWindowsPersonalFiles(keyPath)
    try { keys.writeBytes(keyPath, Buffer.from('synthetic key bytes')) }
    finally { keys.close() }

    const proof = proveWindowsManagedSshFiles(config, config.environments[0]!, credentialRoot)
    expect(proof).toMatchObject({
      configFile: join(credentialRoot, 'ssh_config'),
      knownHostsFile: join(credentialRoot, 'known_hosts'),
    })
    expect(proveWindowsManagedSshFiles(config, config.environments[0]!, credentialRoot).stamp).toBe(proof.stamp)
    const stamp = JSON.parse(proof.stamp) as Record<string, Record<string, unknown>>
    expect(Object.keys(stamp)).toEqual(['config', 'knownHosts', 'key'])
    for (const state of Object.values(stamp)) {
      expect(Object.keys(state)).toEqual(['volumeSerial', 'fileIndex', 'lastWrite', 'change', 'size', 'links'])
      expect(Object.values(state).every(value => typeof value === 'string')).toBe(true)
    }

    const stale = { ...config, environments: [{ ...config.environments[0]!, endpoint: { ...config.environments[0]!.endpoint, hostname: 'stale.internal' } }] }
    expect(() => proveWindowsManagedSshFiles(stale, stale.environments[0]!, credentialRoot)).toThrowError(/managed SSH files could not be verified/)

    execFileSync(join(windowsSystem32(), 'icacls.exe'), [keyPath, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    expect(() => proveWindowsManagedSshFiles(config, config.environments[0]!, credentialRoot)).toThrowError(/managed SSH files could not be verified|SSH directory listing could not be completed/i)
  })

  it('reads only a pinned ordinary user config with a one MiB bound', () => {
    const root = tmp()
    const home = join(root, 'home')
    mkdirSync(join(home, '.ssh'), { recursive: true })
    const configPath = join(home, '.ssh', 'config')
    writeFileSync(configPath, 'Host literal *.wildcard !negated\n  HostName fixture.internal\n')
    expect(parseSshConfigAliases(readWindowsUserSshConfig(home))).toEqual(['literal'])

    writeFileSync(configPath, `#${'x'.repeat(1024 * 1024)}`)
    expect(readWindowsUserSshConfig(home)).toBe('')

    rmSync(join(home, '.ssh'), { recursive: true, force: true })
    mkdirSync(join(root, 'real-ssh'))
    symlinkSync(join(root, 'real-ssh'), join(home, '.ssh'), 'junction')
    expect(readWindowsUserSshConfig(home)).toBe('')
  })
})
