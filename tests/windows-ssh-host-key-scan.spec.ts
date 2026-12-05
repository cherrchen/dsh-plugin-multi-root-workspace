/** Windows sshHostKeyScan scan seam, token custody, fixed validation and generation drift tests. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { savePersonalConfig, type PersonalConfig } from '../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { scanWindowsOpenSshHostKeys } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { WindowsScanTokens } from '../src/remote/personal/windows-management-environments.ts'

vi.mock('../src/remote/initiator/windows-openssh-runtime.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/initiator/windows-openssh-runtime.ts')>()
  return { ...actual, scanWindowsOpenSshHostKeys: vi.fn() }
})

const scan = vi.mocked(scanWindowsOpenSshHostKeys)
const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winscan-')); dirs.push(dir); return dir }
const B = { kind: 'windows-openssh' as const }
const FP = `SHA256:${'A'.repeat(43)}`
const KEY_LINE = `build.internal ssh-ed25519 ${'A'.repeat(64)}`
const scannedKey = { type: 'ssh-ed25519', fingerprint: FP, line: KEY_LINE }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  scan.mockReset()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const personal = async (): Promise<{ personalPath: string; credentialRoot: string }> => {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'cred')
  const config: PersonalConfig = { schemaVersion: 2, revision: 1, environments: [], bindings: [] }
  await savePersonalConfig(personalPath, config, 0)
  await saveWindowsInitiatorSelection(personalPath, 0, B)
  return { personalPath, credentialRoot }
}

const wiredRegistry = (host: { personalPath: string; credentialRoot: string }) => {
  const registry = {
    remoteEnabled: true,
    remoteMode: 'personal',
    remotePersonalPath: host.personalPath,
    remoteCredentialRoot: host.credentialRoot,
    remoteInitiator: B,
    windowsScanTokens: new WindowsScanTokens(),
    remoteStatus: { state: 'ready' },
    remoteWslRuntimeDistributions: [],
    remoteWindowsOpenSshInitiatorRuntime: {},
    remoteWslInitiatorRuntime: undefined,
    remoteWindowsPersonalManagementDigest: 'management-proof',
    refreshRemotePersonal: vi.fn(async () => {}),
    onRemoteChange: vi.fn(() => () => {}),
  }
  return registry
}

const callScan = async (registry: unknown, request: object): Promise<never> =>
  await handlePersonalEndpoint(undefined as never, registry as never, undefined, { endpoint: 'sshHostKeyScan', sessionId: 's', ...request } as never) as never

describe.skipIf(process.platform !== 'win32')('Windows SSH host-key scan', () => {
  it('scans a direct B target without writes and returns no known_hosts line', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    scan.mockResolvedValue([scannedKey])
    const answer = await callScan(registry, { hostname: 'build.internal', port: 22 })
    expect(scan).toHaveBeenCalledWith('build.internal', 22, expect.any(AbortSignal))
    expect(answer).toMatchObject({ keys: [{ type: 'ssh-ed25519', fingerprint: FP }] })
    expect((answer as { token: string }).token).toMatch(/^[0-9a-f]{32}$/u)
    expect(JSON.stringify(answer)).not.toContain(KEY_LINE)
  })

  it.each([
    ['-bad', 22],
    ['white space.example', 22],
    ['control\u0001.example', 22],
    [`${'a'.repeat(254)}`, 22],
    ['build.internal', 0],
    ['build.internal', 65536],
  ])('refuses invalid scan target %# before backend I/O', async (hostname, port) => {
    const host = await personal()
    const registry = wiredRegistry(host)
    registry.remoteWindowsOpenSshInitiatorRuntime = undefined as never
    await expect(callScan(registry, { hostname, port })).rejects.toMatchObject({ code: 'host-key-scan-failed' })
    expect(scan).not.toHaveBeenCalled()
  })

  it('does not mint a token when the wired generation changes before the scan returns', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    scan.mockImplementation(async () => {
      registry.remoteWindowsPersonalManagementDigest = 'changed'
      return [scannedKey]
    })
    await expect(callScan(registry, { hostname: 'build.internal', port: 22 })).rejects.toMatchObject({ code: 'personal-config-conflict' })
  })

  it('uses the wired C scan surface and fixed unavailable when that surface is absent', async () => {
    const host = await personal()
    const registry = wiredRegistry(host) as ReturnType<typeof wiredRegistry> & { remoteInitiator: object; remoteWslInitiatorRuntime: unknown; remoteWindowsOpenSshInitiatorRuntime: unknown }
    registry.remoteInitiator = { kind: 'wsl', distribution: 'Debian', user: 'alice' }
    registry.remoteWindowsOpenSshInitiatorRuntime = undefined
    registry.remoteWslInitiatorRuntime = { personalManagement: undefined }
    await expect(callScan(registry, { hostname: 'build.internal', port: 22 })).rejects.toMatchObject({ code: 'remote-personal-unavailable' })

    const scanHostKeys = vi.fn(async () => [scannedKey])
    registry.remoteWslInitiatorRuntime = { personalManagement: { scanHostKeys } }
    const answer = await callScan(registry, { hostname: 'build.internal', port: 22 })
    expect(scanHostKeys).toHaveBeenCalledWith('build.internal', 22, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(answer).toMatchObject({ keys: [{ fingerprint: FP }] })
    expect(scan).not.toHaveBeenCalled()
  })

  it('alias scan returns endpoint metadata and stores only the known-hosts fact', async () => {
    const host = await personal()
    const registry = wiredRegistry(host) as ReturnType<typeof wiredRegistry> & { remoteInitiator: object; remoteWslInitiatorRuntime: unknown; remoteWindowsOpenSshInitiatorRuntime: unknown }
    registry.remoteInitiator = { kind: 'wsl', distribution: 'Debian', user: 'alice' }
    registry.remoteWindowsOpenSshInitiatorRuntime = undefined
    const resolveIdentity = vi.fn(async () => ({ endpoint: { hostname: 'alias.internal', port: 2222, user: 'deploy' }, fingerprint: FP }))
    registry.remoteWslInitiatorRuntime = { personalManagement: { resolveIdentity } }
    const answer = await callScan(registry, { alias: 'prod', port: 22 })
    expect(resolveIdentity).toHaveBeenCalledWith('prod', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(answer).toMatchObject({
      endpoint: { hostname: 'alias.internal', port: 2222, user: 'deploy' },
      keys: [{ type: 'known-hosts', fingerprint: FP }],
    })
    expect(JSON.stringify(answer)).not.toContain('line')
  })
})

describe.skipIf(process.platform !== 'win32')('Windows SSH host-key scan tokens', () => {
  const factsFor = (host: { personalPath: string; credentialRoot: string }, initiator: object = B) => ({
    initiator,
    selectionRevision: 1,
    paths: { personalPath: host.personalPath, credentialRoot: host.credentialRoot },
  })

  it('consumes a matching token once and mismatch does not consume it', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    const facts = factsFor(host)
    const tokens = registry.windowsScanTokens
    const token = tokens.remember({ ...facts, hostname: 'build.internal', port: 22, keys: [scannedKey] })
    await expect(async () => tokens.consume(token, facts, { hostname: 'build.internal', port: 22, fingerprint: `SHA256:${'B'.repeat(43)}` }))
      .rejects.toMatchObject({ code: 'host-key-mismatch' })
    expect(tokens.consume(token, facts, { hostname: 'build.internal', port: 22, fingerprint: FP })).toEqual([KEY_LINE])
    expect(() => tokens.consume(token, facts, { hostname: 'build.internal', port: 22, fingerprint: FP })).toThrow()
  })

  it('expires tokens and bounds outstanding scans', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const host = await personal()
    const registry = wiredRegistry(host)
    const facts = factsFor(host)
    const tokens = registry.windowsScanTokens
    const token = tokens.remember({ ...facts, hostname: 'build.internal', port: 22, keys: [scannedKey] })
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    expect(() => tokens.consume(token, facts, { hostname: 'build.internal', port: 22, fingerprint: FP })).toThrow()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    for (let index = 0; index < 64; index += 1) tokens.remember({ ...facts, hostname: `h${index}.example`, port: 22, keys: [scannedKey] })
    expect(() => tokens.remember({ ...facts, hostname: 'overflow.example', port: 22, keys: [scannedKey] })).toThrow()
  })

  it('deletes and refuses a token when initiator, paths, or selection revision shifted', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    const facts = factsFor(host)
    const tokens = registry.windowsScanTokens
    const token = tokens.remember({ ...facts, hostname: 'build.internal', port: 22, keys: [scannedKey] })
    expect(() => tokens.consume(token, { ...facts, selectionRevision: 2 }, { hostname: 'build.internal', port: 22, fingerprint: FP }))
      .toThrowError(expect.objectContaining({ code: 'personal-config-conflict' }))
    expect(() => tokens.consume(token, facts, { hostname: 'build.internal', port: 22, fingerprint: FP })).toThrow()
  })
})
