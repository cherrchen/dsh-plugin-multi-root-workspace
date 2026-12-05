/** W5 3C local Windows management transactions: protected CAS, selection lock and revision semantics on synthetic NTFS fixtures. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { renderWindowsSshConfig } from '../src/remote/personal/windows-ssh-files.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { withWindowsManagementLock } from '../src/remote/personal/windows-management-lock.ts'
import { captureWindowsPersonalWrite, commitWindowsPersonalConfig, editWindowsBinding } from '../src/remote/personal/windows-management-config.ts'
import { selectWindowsInitiator } from '../src/remote/initiator/settings.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winmanage-')); dirs.push(dir); return dir }
let fixture: FixtureWorkspace

afterEach(() => {
  fixture.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sshEnvironment = (overrides: Partial<PersonalEnvironment> = {}): PersonalEnvironment => ({
  environmentId: 'dev-box', platform: 'linux',
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential: { kind: 'ssh-config', alias: 'devbox' },
  hostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', helper: null,
  ...overrides,
})
const config = (environments: PersonalEnvironment[], bindings: PersonalConfig['bindings'], revision = 1): PersonalConfig => ({
  schemaVersion: 2, revision, environments, bindings,
})

const personal = async (initial: PersonalConfig): Promise<{ personalPath: string; credentialRoot: string }> => {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'cred')
  await savePersonalConfig(personalPath, initial, 0)
  return { personalPath, credentialRoot }
}

const registryFor = (host: { personalPath: string; credentialRoot: string }, refresh?: () => Promise<void>) => ({
  remoteEnabled: true,
  remoteMode: 'personal',
  remotePersonalPath: host.personalPath,
  remoteCredentialRoot: host.credentialRoot,
  remoteInitiator: undefined,
  remoteWslRuntimeDistributions: [],
  remoteWindowsOpenSshInitiatorRuntime: undefined,
  remoteWslInitiatorRuntime: undefined,
  refreshRemotePersonal: vi.fn(refresh ?? (async () => {})),
})

const call = async (registry: unknown, primary: string | undefined, request: object): Promise<never> =>
  await handlePersonalEndpoint(undefined as never, registry as never, primary, { sessionId: 's', ...request } as never) as never

describe.skipIf(process.platform !== 'win32')('Windows SSH local management transactions', () => {
  it('saves, reuses, edits and removes bindings without requiring any initiator runtime or SSH', async () => {
    fixture = createFixtureWorkspace('windows-management-binding')
    const host = await personal(config([sshEnvironment()], []))
    const registry = registryFor(host)
    const draft = { environmentId: 'dev-box', path: '/srv/app', actions: ['read'] }

    const created = await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 1, binding: draft })
    expect(created).toMatchObject({ revision: 2, bindings: [{ environmentId: 'dev-box', rootId: 'app', path: '/srv/app', actions: ['read'] }] })
    const first = loadPersonalConfig(host.personalPath)
    expect(first.revision).toBe(2)
    expect(first.bindings[0]?.bindingId).toMatch(/^[0-9a-f-]{36}$/u)

    const duplicate = await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 2, binding: draft })
    expect(duplicate).toMatchObject({ revision: 2 })
    expect(loadPersonalConfig(host.personalPath)).toEqual(first)

    const edited = await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 2, binding: { ...draft, rootId: 'app', actions: ['read', 'write'] } })
    expect(edited).toMatchObject({ revision: 3, bindings: [{ rootId: 'app', actions: ['read', 'write'] }] })
    const changed = loadPersonalConfig(host.personalPath)
    expect(changed.bindings[0]?.rootId).toBe('app')
    expect(changed.bindings[0]?.bindingId).not.toBe(first.bindings[0]?.bindingId)

    const removed = await call(registry, fixture.workspace, { endpoint: 'sshBindingRemove', revision: 3, environmentId: 'dev-box', rootId: 'app' })
    expect(removed).toMatchObject({ revision: 4, bindings: [] })
    expect(loadPersonalConfig(host.personalPath).bindings).toEqual([])
  })

  it('round-trips Files stable-path binding flags as a protected edit, no-op, and removal', async () => {
    fixture = createFixtureWorkspace('windows-management-files-flags')
    const host = await personal(config([sshEnvironment()], []))
    const registry = registryFor(host)
    const draft = { environmentId: 'dev-box', path: '/srv/app', actions: ['read'] }

    await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 1, binding: draft })
    const created = loadPersonalConfig(host.personalPath)
    const enabledDraft = {
      ...draft, rootId: 'app',
      directoryListing: 'stable-path', filePreview: 'stable-path', fileSearch: 'stable-path', fileDownload: 'stable-path',
    }
    const enabled = await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 2, binding: enabledDraft })
    expect(enabled).toMatchObject({
      revision: 3,
      bindings: [{
        rootId: 'app', directoryListing: 'stable-path', filePreview: 'stable-path', fileSearch: 'stable-path', fileDownload: 'stable-path',
      }],
    })
    const afterEnable = loadPersonalConfig(host.personalPath)
    expect(afterEnable.bindings[0]?.bindingId).not.toBe(created.bindings[0]?.bindingId)

    const repeated = await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 3, binding: enabledDraft })
    expect(repeated).toMatchObject({ revision: 3 })
    expect(loadPersonalConfig(host.personalPath)).toEqual(afterEnable)

    const disabled = await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 3, binding: { ...draft, rootId: 'app' } })
    expect(disabled).toMatchObject({ revision: 4 })
    const afterDisable = loadPersonalConfig(host.personalPath)
    expect(afterDisable.bindings[0]).toMatchObject({ rootId: 'app', path: '/srv/app', actions: ['read'] })
    expect(afterDisable.bindings[0]?.directoryListing).toBeUndefined()
    expect(afterDisable.bindings[0]?.filePreview).toBeUndefined()
    expect(afterDisable.bindings[0]?.fileSearch).toBeUndefined()
    expect(afterDisable.bindings[0]?.fileDownload).toBeUndefined()
  })

  it('reuses the same-path root id rather than allocating a different one', async () => {
    fixture = createFixtureWorkspace('windows-management-rootid')
    const host = await personal(config([sshEnvironment()], []))
    const registry = registryFor(host)
    await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 1, binding: { environmentId: 'dev-box', path: '/srv/first', actions: ['read'] } })
    await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 2, binding: { environmentId: 'dev-box', path: '/srv/second', actions: ['read'] } })
    const before = loadPersonalConfig(host.personalPath)
    expect(before.bindings.map(binding => binding.rootId)).toEqual(['first', 'second'])
    await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 3, binding: { environmentId: 'dev-box', path: '/srv/second', actions: ['read', 'exec'] } })
    const after = loadPersonalConfig(host.personalPath)
    expect(after.bindings.find(binding => binding.path === '/srv/second')?.rootId).toBe('second')
    expect(after.bindings.find(binding => binding.path === '/srv/first')?.rootId).toBe('first')
  })

  it('rejects an invalid binding path before mutation and refuses stale or unknown explicit roots', async () => {
    fixture = createFixtureWorkspace('windows-management-invalid')
    const host = await personal(config([sshEnvironment()], []))
    const registry = registryFor(host)
    await expect(call(registry, fixture.workspace, {
      endpoint: 'sshBindingSave', revision: 1,
      binding: { environmentId: 'dev-box', path: 'relative/path', actions: ['read'] },
    })).rejects.toMatchObject({ code: 'workspace-invalid' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)

    await expect(call(registry, fixture.workspace, {
      endpoint: 'sshBindingSave', revision: 1,
      binding: { environmentId: 'dev-box', rootId: 'missing', path: '/srv/app', actions: ['read'] },
    })).rejects.toMatchObject({ code: 'personal-config-conflict' })
    await expect(call(registry, fixture.workspace, {
      endpoint: 'sshBindingSave', revision: 0,
      binding: { environmentId: 'dev-box', path: '/srv/app', actions: ['read'] },
    })).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
  })

  it('blocks environment removal while any primary references it, then removes it after unbinding', async () => {
    fixture = createFixtureWorkspace('windows-management-env')
    const environment = sshEnvironment()
    const binding = { primary: fixture.workspace, environmentId: 'dev-box', rootId: 'app', path: '/srv/app', actions: ['read' as const] }
    const host = await personal(config([environment], [binding]))
    const registry = registryFor(host)

    await expect(call(registry, undefined, { endpoint: 'sshEnvironmentRemove', revision: 1, environmentId: 'dev-box' }))
      .rejects.toMatchObject({ code: 'environment-in-use' })
    expect(loadPersonalConfig(host.personalPath).environments).toHaveLength(1)

    await call(registry, fixture.workspace, { endpoint: 'sshBindingRemove', revision: 1, environmentId: 'dev-box', rootId: 'app' })
    const removed = await call(registry, undefined, { endpoint: 'sshEnvironmentRemove', revision: 2, environmentId: 'dev-box' })
    expect(removed).toMatchObject({ revision: 3, environments: [] })
    expect(loadPersonalConfig(host.personalPath).environments).toEqual([])
  })

  it('cleans only the removed managed environment access key and derived config on a best-effort basis', async () => {
    fixture = createFixtureWorkspace('windows-management-managed')
    const originalId = 'aaaaaaaaaaaa'
    const accessKeyId = 'bbbbbbbbbbbb'
    const managed = sshEnvironment({
      environmentId: 'managed-box',
      credential: { kind: 'managed', credentialId: originalId, accessKeyId },
    })
    const host = await personal(config([managed], []))
    const store = new WindowsCredentialStore(host.credentialRoot)
    const metadataPath = win32.join(host.credentialRoot, 'credentials.json')
    const metadata = openWindowsPersonalFiles(metadataPath)
    try {
      metadata.write(metadataPath, [
        { id: originalId, label: 'original', kind: 'key', createdAt: new Date(0).toISOString() },
        { id: accessKeyId, label: 'access', kind: 'key', createdAt: new Date(0).toISOString(), purpose: 'access-key', environmentId: 'managed-box' },
      ])
    } finally { metadata.close() }
    const keyOriginal = win32.join(host.credentialRoot, 'keys', originalId)
    const keyAccess = win32.join(host.credentialRoot, 'keys', accessKeyId)
    const keys = openWindowsPersonalFiles(keyOriginal)
    try {
      keys.writeBytes(keyOriginal, Buffer.from('original-key'), false)
      keys.writeBytes(keyAccess, Buffer.from('access-key'), false)
    } finally { keys.close() }
    renderWindowsSshConfig(loadPersonalConfig(host.personalPath), host.credentialRoot)
    expect(store.list().map(({ id }) => id)).toEqual([originalId, accessKeyId])

    const registry = registryFor(host)
    const answer = await call(registry, undefined, { endpoint: 'sshEnvironmentRemove', revision: 1, environmentId: 'managed-box' })
    expect(answer).toMatchObject({ revision: 2, environments: [] })
    expect(loadPersonalConfig(host.personalPath).environments).toEqual([])
    expect(store.list().map(({ id }) => id)).toEqual([originalId])
    const keyFiles = openWindowsPersonalFiles(keyOriginal)
    try {
      expect(keyFiles.fileState(keyOriginal)).toBeDefined()
      expect(keyFiles.fileState(keyAccess)).toBeUndefined()
    } finally { keyFiles.close() }
    const sshConfigPath = win32.join(host.credentialRoot, 'ssh_config')
    const derived = openWindowsPersonalFiles(sshConfigPath)
    try {
      expect(derived.readOptional(sshConfigPath)).not.toContain('Host dsh-managed-box')
    } finally { derived.close() }
  })

  it('keeps competing binding removal out of the store while the management lock is held', async () => {
    fixture = createFixtureWorkspace('windows-management-unbind-lock')
    const binding = { primary: fixture.workspace, environmentId: 'dev-box', rootId: 'app', path: '/srv/app', actions: ['read' as const] }
    const host = await personal(config([sshEnvironment()], [binding]))
    const registry = registryFor(host)
    await withWindowsManagementLock(host.personalPath, false, async () => {
      await expect(call(registry, fixture.workspace, { endpoint: 'sshBindingRemove', revision: 1, environmentId: 'dev-box', rootId: 'app' }))
        .rejects.toMatchObject({ code: 'personal-config-conflict' })
    })
    expect(loadPersonalConfig(host.personalPath).bindings).toHaveLength(1)
  })

  it('requires a live workspace primary and refuses new nonlocal transfer pairings', async () => {
    fixture = createFixtureWorkspace('windows-management-transfer')
    const host = await personal(config([sshEnvironment(), sshEnvironment({ environmentId: 'peer-box' })], []))
    const registry = registryFor(host)
    const draft = {
      environmentId: 'dev-box', path: '/srv/app', actions: ['read' as const],
      transfers: [{ direction: 'import' as const, peer: { environmentId: 'peer-box', rootId: 'peer' } }],
    }
    await expect(call(registry, undefined, { endpoint: 'sshBindingSave', revision: 1, binding: draft }))
      .rejects.toMatchObject({ code: 'panel/bad-request' })
    await expect(call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 1, binding: draft }))
      .rejects.toMatchObject({ code: 'personal-config-invalid' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)

    const localDraft = { ...draft, transfers: [{ direction: 'export' as const, peer: { environmentId: 'local' as const, rootId: 'workspace' } }] }
    await call(registry, fixture.workspace, { endpoint: 'sshBindingSave', revision: 1, binding: localDraft })
    expect(loadPersonalConfig(host.personalPath).bindings[0]).toMatchObject({ rootId: 'app', path: '/srv/app' })
  })

  it('serializes settings selection behind the management lock and detects a sidecar ABA before commit', async () => {
    fixture = createFixtureWorkspace('windows-management-lock')
    const host = await personal(config([sshEnvironment()], []))
    const source = {
      remotePersonalPath: host.personalPath,
      remoteInitiator: undefined,
      remoteStatus: { state: 'platform-deferred' },
      remoteWslRuntimeDistributions: [],
      refreshRemotePersonal: vi.fn(async () => {}),
    }
    await withWindowsManagementLock(host.personalPath, false, async () => {
      await expect(selectWindowsInitiator(source, { revision: 0, choice: { kind: 'windows-openssh' } }))
        .rejects.toMatchObject({ code: 'personal-config-conflict' })
    })

    const registry = registryFor(host)
    const authority = captureWindowsPersonalWrite(registry as never, { personalPath: host.personalPath, credentialRoot: host.credentialRoot })
    await saveWindowsInitiatorSelection(host.personalPath, 0, { kind: 'windows-openssh' })
    await saveWindowsInitiatorSelection(host.personalPath, 1, null)
    const request = {
      endpoint: 'sshBindingSave' as const,
      binding: { environmentId: 'dev-box', path: '/srv/app', actions: ['read' as const] },
    }
    await expect(commitWindowsPersonalConfig(authority, 1, current => editWindowsBinding(current, fixture.workspace, { ...request, revision: 1, sessionId: 's' })))
      .rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
  })

  it('refreshes the personal projection after releasing the management lock', async () => {
    fixture = createFixtureWorkspace('windows-management-refresh')
    const host = await personal(config([sshEnvironment()], []))
    let refreshAcquired = false
    const registry = registryFor(host, async () => {
      await withWindowsManagementLock(host.personalPath, false, async () => { refreshAcquired = true })
    })
    await call(registry, fixture.workspace, {
      endpoint: 'sshBindingSave', revision: 1,
      binding: { environmentId: 'dev-box', path: '/srv/app', actions: ['read'] },
    })
    expect(registry.refreshRemotePersonal).toHaveBeenCalledTimes(1)
    expect(refreshAcquired).toBe(true)
  })
})
