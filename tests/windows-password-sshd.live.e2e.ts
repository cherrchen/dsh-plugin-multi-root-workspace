/** W5 Windows B password bootstrap live evidence against one isolated loopback sshd fixture. */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { recordWindowsKnownHost } from '../src/remote/personal/windows-ssh-files.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { windowsOpenSshCommands } from '../src/remote/initiator/windows-openssh.ts'

vi.mock('../src/remote/personal/config.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/personal/config.ts')>()
  return { ...actual, savePersonalConfig: vi.fn(actual.savePersonalConfig) }
})
const realSave = (await vi.importActual<typeof import('../src/remote/personal/config.ts')>('../src/remote/personal/config.ts')).savePersonalConfig
const saveConfig = vi.mocked(savePersonalConfig)

const windowsAbsolute = (value: string): boolean => /^[A-Za-z]:[\\/]/u.test(value) && !value.includes(String.fromCharCode(0))
const fixtureSchema = z.object({
  adminConfig: z.string().refine(windowsAbsolute),
  container: z.string().regex(/^dsh-w5-password-[0-9a-f]{12}$/u),
  port: z.number().int().min(1024).max(65535),
  secretFile: z.string().refine(windowsAbsolute),
  publicKey: z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/u),
}).strict()
type PasswordFixture = z.infer<typeof fixtureSchema>

const B = { kind: 'windows-openssh' as const }
const ENVIRONMENT_ID = 'password-fixture'
const ASKPASS_SHA256 = '581492f3a40672767d545c3b688945f7945f52282cbb75019115d4e8cfb303d2'
const liveDescribe = describe.skipIf(process.platform !== 'win32' || process.env.DSH_TEST_PASSWORD_SSHD !== '1')

interface HostFixture {
  readonly registry: Record<string, unknown>
  readonly personalPath: string
  readonly credentialRoot: string
}

interface Snapshot {
  readonly attempts: number
  readonly keys: Buffer
}

interface AuthAudit {
  readonly accepted: number
  readonly failed: number
  readonly secretAbsent: boolean
}

liveDescribe('Windows password sshd live fixture', () => {
  let fixture: PasswordFixture
  let fixtureHostKey = ''
  let correctPassword = ''
  let askpassBefore = ''
  const dirs: string[] = []

  const askpassHash = (): string => createHash('sha256')
    .update(readFileSync(fileURLToPath(new URL('../runtime/windows-askpass/askpass.exe', import.meta.url))))
    .digest('hex')

  beforeAll(() => {
    const descriptorPath = process.env.DSH_TEST_PASSWORD_SSHD_FIXTURE
    if (descriptorPath === undefined) throw new Error('password fixture descriptor is absent')
    let descriptorText: string | undefined
    const descriptorFiles = openWindowsPersonalFiles(descriptorPath)
    try {
      if (descriptorFiles.fileState(descriptorPath) === undefined) throw new Error('password fixture descriptor is absent')
      descriptorText = descriptorFiles.readOptional(descriptorPath)
    } finally {
      descriptorFiles.close()
    }
    if (descriptorText === undefined) throw new Error('password fixture descriptor is absent')
    const parsed = fixtureSchema.safeParse(JSON.parse(descriptorText))
    if (!parsed.success) throw new Error('password fixture descriptor is invalid')
    fixture = parsed.data
    for (const path of [fixture.adminConfig, fixture.secretFile]) {
      const files = openWindowsPersonalFiles(path)
      try {
        if (files.fileState(path) === undefined) throw new Error('password fixture protected input is absent')
      } finally {
        files.close()
      }
    }
    const files = openWindowsPersonalFiles(fixture.secretFile)
    let bytes: Buffer | undefined
    try {
      bytes = files.readOptionalBytes(fixture.secretFile, 128)
      const hex = bytes !== undefined && bytes.length >= 64 && bytes.every(byte =>
        (byte >= 48 && byte <= 57) || (byte >= 97 && byte <= 102))
      if (!hex) throw new Error('password fixture secret shape is invalid')
      correctPassword = bytes.toString('ascii')
    } finally {
      bytes?.fill(0)
      files.close()
    }
    const encoded = fixture.publicKey.split(' ')[1]!
    fixtureHostKey = `SHA256:${createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64').replace(/=+$/u, '')}`
    askpassBefore = askpassHash()
    expect(askpassBefore).toBe(ASKPASS_SHA256)
  })

  beforeEach(() => {
    control('reset')
  })

  afterEach(() => {
    saveConfig.mockReset()
    saveConfig.mockImplementation(realSave)
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  afterAll(() => {
    expect(askpassHash()).toBe(askpassBefore)
  })

  function control(action: 'reset' | 'no-ack' | 'snapshot'): Buffer {
    const result = spawnSync(windowsOpenSshCommands().ssh, ['-F', fixture.adminConfig, '-T', 'w5-password-admin', 'docker exec ' + fixture.container + ' /usr/local/sbin/w5-control ' + action], { windowsHide: true, timeout: 15000, maxBuffer: 65536 })
    if (result.status !== 0) throw new Error('password fixture control failed')
    return result.stdout
  }

  function audit(): AuthAudit {
    const result = spawnSync(windowsOpenSshCommands().ssh, ['-F', fixture.adminConfig, '-T', 'w5-password-admin', 'docker logs ' + fixture.container + ' 2>&1'], { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 })
    if (result.status !== 0) throw new Error('password fixture control failed')
    const text = result.stdout.toString('utf8')
    const count = (needle: string): number => text.split(needle).length - 1
    return {
      accepted: count('Accepted password for pwtest'),
      failed: count('Failed password for pwtest'),
      secretAbsent: !text.includes(correctPassword),
    }
  }

  function snapshot(): Snapshot {
    const bytes = control('snapshot')
    const firstNewline = bytes.indexOf(10)
    expect(firstNewline).toBeGreaterThan(0)
    const countText = bytes.subarray(0, firstNewline).toString('ascii')
    expect(/^\d{1,3}$/u.test(countText)).toBe(true)
    const attempts = Number(countText)
    expect(attempts).toBeLessThanOrEqual(128)
    return { attempts, keys: Buffer.from(bytes.subarray(firstNewline + 1)) }
  }

  function baselineKeys(): Buffer {
    const before = snapshot()
    expect(before.attempts).toBe(0)
    const text = before.keys.toString('utf8')
    expect(text.startsWith('# foreign comment with trailing spaces  \n\n')).toBe(true)
    expect(text.includes('foreign-key')).toBe(true)
    expect(text.includes(' dsh-')).toBe(false)
    return before.keys
  }

  async function makeHost(options: { readonly password?: string; readonly mismatchedHostKey?: boolean } = {}): Promise<HostFixture> {
    const root = mkdtempSync(join(tmpdir(), 'mrw-passlive-'))
    dirs.push(root)
    const personalPath = join(root, 'private', 'remote-personal.json')
    const credentialRoot = join(root, 'credentials')
    const store = new WindowsCredentialStore(credentialRoot)
    const password = await store.savePassword('fixture password', options.password ?? correctPassword)
    let publicKey = fixture.publicKey
    let hostKey = fixtureHostKey
    if (options.mismatchedHostKey === true) {
      const encoded = fixture.publicKey.split(' ')[1]!
      const blob = Buffer.from(encoded, 'base64')
      blob[blob.length - 1] = blob[blob.length - 1]! ^ 1
      publicKey = `ssh-ed25519 ${blob.toString('base64')}`
      hostKey = `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/u, '')}`
    }
    const environment: PersonalEnvironment = {
      environmentId: ENVIRONMENT_ID,
      platform: 'linux',
      identityId: '11111111-2222-4333-8444-555555555555',
      endpoint: { hostname: '127.0.0.1', port: fixture.port, user: 'pwtest' },
      credential: { kind: 'managed', credentialId: password.id },
      hostKey,
      helper: null,
    }
    await savePersonalConfig(personalPath, { schemaVersion: 2, revision: 1, environments: [environment], bindings: [] }, 0)
    await saveWindowsInitiatorSelection(personalPath, 0, B)
    recordWindowsKnownHost(credentialRoot, '127.0.0.1', fixture.port, [`[127.0.0.1]:${fixture.port} ${publicKey}`])
    const registry = {
      remoteEnabled: true,
      remoteMode: 'personal',
      remotePersonalPath: personalPath,
      remoteCredentialRoot: credentialRoot,
      remoteInitiator: B,
      remoteStatus: { state: 'ready' },
      remoteWindowsOpenSshInitiatorRuntime: {},
      remoteWindowsPersonalManagementDigest: 'proof',
      refreshRemotePersonal: async () => {},
      onRemoteChange: () => () => {},
    }
    return { registry, personalPath, credentialRoot }
  }

  async function call(host: HostFixture, revision = 1): Promise<any> {
    return await handlePersonalEndpoint(undefined as never, host.registry as never, undefined, {
      endpoint: 'sshAccessKeyInstall', sessionId: 'password-live', revision, environmentId: ENVIRONMENT_ID,
    })
  }

  function accessKeys(host: HostFixture) {
    return new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list().filter(entry => entry.purpose === 'access-key')
  }

  function attachedId(host: HostFixture): string | undefined {
    const credential = loadPersonalConfig(host.personalPath).environments[0]!.credential
    return credential.kind === 'managed' ? credential.accessKeyId : undefined
  }

  function assertNoStages(host: HostFixture): void {
    expect(readdirSync(join(host.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-askpass-'))).toEqual([])
  }

  function failureProjection(error: unknown): { code?: string; message: string } {
    const value = error as { code?: unknown }
    return {
      code: typeof value.code === 'string' ? value.code : undefined,
      message: error instanceof Error ? error.message : String(error),
    }
  }

  function expectFailureCode(error: unknown, code: string): void {
    expect(failureProjection(error).code).toBe(code)
  }

  function assertNoSecretText(error: unknown, wrongPassword?: string): void {
    const serialized = JSON.stringify(failureProjection(error))
    expect(serialized.includes(correctPassword)).toBe(false)
    if (wrongPassword !== undefined) expect(serialized.includes(wrongPassword)).toBe(false)
  }

  function expectedAppend(before: Buffer, publicKey: string): Buffer {
    return Buffer.concat([before, Buffer.from(`${publicKey}\n`, 'utf8')])
  }

  it('installs the correct password access key once and repeats as durable no-op', async () => {
    const host = await makeHost()
    const beforeKeys = baselineKeys()
    const beforeAuth = audit()
    const answer = await call(host)
    expect(answer.revision).toBe(2)
    const id = attachedId(host)
    expect(id).toMatch(/^[0-9a-f]{12}$/u)
    const generated = accessKeys(host)
    expect(generated).toHaveLength(1)
    expect(generated[0]!.id).toBe(id)
    expect(generated[0]!.publicKey).toContain(` dsh-${id}`)
    const after = snapshot()
    expect(after.attempts).toBe(1)
    expect(after.keys.equals(expectedAppend(beforeKeys, generated[0]!.publicKey!))).toBe(true)
    expect(after.keys.toString('utf8').split(' dsh-')).toHaveLength(2)
    const afterAuth = audit()
    expect(afterAuth.accepted - beforeAuth.accepted).toBe(1)
    expect(afterAuth.failed - beforeAuth.failed).toBe(0)
    expect(afterAuth.secretAbsent).toBe(true)

    const repeat = await call(host, 2)
    expect(repeat.revision).toBe(2)
    expect(attachedId(host)).toBe(id)
    const repeated = snapshot()
    expect(repeated.attempts).toBe(1)
    expect(repeated.keys.equals(after.keys)).toBe(true)
    const repeatedAuth = audit()
    expect(repeatedAuth.accepted).toBe(afterAuth.accepted)
    expect(repeatedAuth.failed).toBe(afterAuth.failed)
    expect(JSON.stringify(answer).includes(correctPassword)).toBe(false)
    assertNoStages(host)
  })

  it('rejects a wrong password without a remote command, append, attach, or plaintext leak', async () => {
    const wrongPassword = randomBytes(32).toString('hex')
    const host = await makeHost({ password: wrongPassword })
    const beforeKeys = baselineKeys()
    const beforeAuth = audit()
    const failure = await call(host).catch(error => error)
    expectFailureCode(failure, 'access-key-reconcile-required')
    const after = snapshot()
    expect(after.attempts).toBe(0)
    expect(after.keys.equals(beforeKeys)).toBe(true)
    const afterAuth = audit()
    expect(afterAuth.accepted - beforeAuth.accepted).toBe(0)
    expect(afterAuth.failed - beforeAuth.failed).toBe(1)
    expect(afterAuth.secretAbsent).toBe(true)
    expect(loadPersonalConfig(host.personalPath)).toMatchObject({ revision: 1 })
    expect(attachedId(host)).toBeUndefined()
    expect(accessKeys(host)).toHaveLength(1)
    assertNoSecretText(failure, wrongPassword)
    assertNoStages(host)
  })

  it('rejects a wrong host key before password authentication or remote command execution', async () => {
    const host = await makeHost({ mismatchedHostKey: true })
    const beforeKeys = baselineKeys()
    const beforeAuth = audit()
    const failure = await call(host).catch(error => error)
    expectFailureCode(failure, 'access-key-reconcile-required')
    const after = snapshot()
    expect(after.attempts).toBe(0)
    expect(after.keys.equals(beforeKeys)).toBe(true)
    const afterAuth = audit()
    expect(afterAuth.accepted).toBe(beforeAuth.accepted)
    expect(afterAuth.failed).toBe(beforeAuth.failed)
    expect(afterAuth.secretAbsent).toBe(true)
    expect(loadPersonalConfig(host.personalPath)).toMatchObject({ revision: 1 })
    expect(attachedId(host)).toBeUndefined()
    expect(accessKeys(host)).toHaveLength(1)
    assertNoSecretText(failure)
    assertNoStages(host)
  })

  it('keeps an exactly appended key without replay or rollback when the install ACK is missing', async () => {
    const host = await makeHost()
    const beforeKeys = baselineKeys()
    const beforeAuth = audit()
    control('no-ack')
    const failure = await call(host).catch(error => error)
    expectFailureCode(failure, 'access-key-reconcile-required')
    const generated = accessKeys(host)
    expect(generated).toHaveLength(1)
    expect(String(failure.message)).toContain(`dsh-${generated[0]!.id}`)
    expect(loadPersonalConfig(host.personalPath)).toMatchObject({ revision: 1 })
    expect(attachedId(host)).toBeUndefined()
    const after = snapshot()
    expect(after.attempts).toBe(1)
    expect(after.keys.equals(expectedAppend(beforeKeys, generated[0]!.publicKey!))).toBe(true)
    const afterAuth = audit()
    expect(afterAuth.accepted - beforeAuth.accepted).toBe(1)
    expect(afterAuth.failed - beforeAuth.failed).toBe(0)
    expect(afterAuth.secretAbsent).toBe(true)
    assertNoSecretText(failure)
    assertNoStages(host)
  })

  it('rolls back the exact remote append after a deterministic prepublication failure', async () => {
    const host = await makeHost()
    const beforeKeys = baselineKeys()
    const beforeAuth = audit()
    saveConfig.mockImplementationOnce(async () => {
      throw new Error('fixture prepublication failure')
    })
    const failure = await call(host).catch(error => error)
    expectFailureCode(failure, 'personal-config-invalid')
    const after = snapshot()
    expect(after.attempts).toBe(2)
    expect(after.keys.equals(beforeKeys)).toBe(true)
    const afterAuth = audit()
    expect(afterAuth.accepted - beforeAuth.accepted).toBe(2)
    expect(afterAuth.failed - beforeAuth.failed).toBe(0)
    expect(afterAuth.secretAbsent).toBe(true)
    expect(loadPersonalConfig(host.personalPath)).toMatchObject({ revision: 1 })
    expect(attachedId(host)).toBeUndefined()
    expect(accessKeys(host)).toHaveLength(0)
    assertNoStages(host)
  })

  it('does not roll back after confirmed durable attach even when observation fails', async () => {
    const host = await makeHost()
    const beforeKeys = baselineKeys()
    const beforeAuth = audit()
    saveConfig.mockImplementationOnce(async (...args) => {
      await realSave(...args)
      throw new Error('fixture postpublication observation failure')
    })
    const failure = await call(host).catch(error => error)
    expectFailureCode(failure, 'personal-config-conflict')
    const stored = loadPersonalConfig(host.personalPath)
    expect(stored.revision).toBe(2)
    const id = attachedId(host)
    expect(id).toMatch(/^[0-9a-f]{12}$/u)
    const generated = accessKeys(host)
    expect(generated).toHaveLength(1)
    expect(generated[0]!.id).toBe(id)
    const after = snapshot()
    expect(after.attempts).toBe(1)
    expect(after.keys.equals(expectedAppend(beforeKeys, generated[0]!.publicKey!))).toBe(true)
    const afterAuth = audit()
    expect(afterAuth.accepted - beforeAuth.accepted).toBe(1)
    expect(afterAuth.failed - beforeAuth.failed).toBe(0)
    expect(afterAuth.secretAbsent).toBe(true)
    assertNoSecretText(failure)
    assertNoStages(host)
  })

  it('keeps the remote grant without replay or rollback when commit publication is unconfirmed', async () => {
    const host = await makeHost()
    const beforeKeys = baselineKeys()
    const beforeAuth = audit()
    saveConfig.mockImplementationOnce(async (_path, _next, _revision, beforeCommit) => {
      beforeCommit?.()
      throw new Error('fixture unconfirmed publication')
    })
    const failure = await call(host).catch(error => error)
    expectFailureCode(failure, 'access-key-reconcile-required')
    const generated = accessKeys(host)
    expect(generated).toHaveLength(1)
    expect(String(failure.message)).toContain(`dsh-${generated[0]!.id}`)
    expect(loadPersonalConfig(host.personalPath)).toMatchObject({ revision: 1 })
    expect(attachedId(host)).toBeUndefined()
    const after = snapshot()
    expect(after.attempts).toBe(1)
    expect(after.keys.equals(expectedAppend(beforeKeys, generated[0]!.publicKey!))).toBe(true)
    const afterAuth = audit()
    expect(afterAuth.accepted - beforeAuth.accepted).toBe(1)
    expect(afterAuth.failed - beforeAuth.failed).toBe(0)
    expect(afterAuth.secretAbsent).toBe(true)
    assertNoSecretText(failure)
    assertNoStages(host)
  })
})
