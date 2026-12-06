/**
 * The Windows WSL direct-init slice, exercised without Windows: row merging,
 * the Settings projection, and the Host-side bootstrap orchestration. The
 * protected store and the packaged installer are injected, so every branch
 * here is platform-independent; the win32-only store and `wsl.exe` paths are
 * covered by the Windows matrix instead.
 */
import { describe, expect, it, vi } from 'vitest'
import { RemoteAdmissionError } from '../src/remote/contract.ts'
import { ManifestError } from '../src/remote/manifest.ts'
import { effectiveWslRuntimeRows } from '../src/remote/initiator/windows-selection.ts'
import { initializeWindowsWslBridge, windowsInitiatorView, type WindowsInitiatorSettingsSource } from '../src/remote/initiator/settings.ts'
import { WslDeploymentError, WslRuntimeError } from '../src/remote/initiator/wsl-deployment.ts'
import type { WindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'

const unset: WindowsInitiatorSelection = { schemaVersion: 1, revision: 0, selection: null }

function source(overrides: Partial<WindowsInitiatorSettingsSource> = {}, state: { initialized?: readonly string[] } = {}): WindowsInitiatorSettingsSource {
  return {
    platform: 'win32',
    remotePersonalPath: 'C:\\store\\personal.json',
    remoteInitiator: undefined,
    remoteStatus: { state: 'platform-deferred', code: 'windows-initiator-unset' },
    remoteWslRuntimeDistributions: [],
    get remoteWslBridgeDistributions() { return state.initialized ?? [] },
    loadWindowsInitiatorSelection: () => unset,
    windowsWslDistributions: async () => ['Ubuntu'],
    refreshRemotePersonal: async () => {},
    ...overrides,
  }
}

describe('effectiveWslRuntimeRows', () => {
  it('supplies the deployment paths and pin before any trusted row exists', () => {
    expect(effectiveWslRuntimeRows(undefined, {
      Ubuntu: { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64), node: '/opt/node/bin/node', ssh: '/opt/ssh/bin/ssh' },
    })).toEqual({
      Ubuntu: { node: '/opt/node/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64) } },
    })
  })

  it('lets a trusted row override the paths and keep the deployed pin when it declares none', () => {
    const merged = effectiveWslRuntimeRows(
      { Ubuntu: { node: '/usr/bin/node', ssh: '/usr/bin/ssh' } },
      { Ubuntu: { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64), node: '/opt/node/bin/node', ssh: '/opt/ssh/bin/ssh' } },
    )
    expect(merged.Ubuntu).toEqual({
      node: '/usr/bin/node', ssh: '/usr/bin/ssh', bridge: { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64) },
    })
  })

  it('lets a trusted row replace the deployed pin and adds rows the Host never deployed', () => {
    const merged = effectiveWslRuntimeRows(
      {
        Ubuntu: { node: '/usr/bin/node', ssh: '/usr/bin/ssh', bridge: { id: 'c'.repeat(32), treeSha256: 'd'.repeat(64) } },
        Debian: { node: '/opt/node', ssh: '/opt/ssh' },
      },
      { Ubuntu: { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64), node: '/opt/node/bin/node', ssh: '/opt/ssh/bin/ssh' } },
    )
    expect(merged.Ubuntu?.bridge).toEqual({ id: 'c'.repeat(32), treeSha256: 'd'.repeat(64) })
    expect(merged.Debian).toEqual({ node: '/opt/node', ssh: '/opt/ssh' })
  })

  it('returns an empty table for an empty Host', () => {
    expect(effectiveWslRuntimeRows(undefined, {})).toEqual({})
  })
})

describe('windowsInitiatorView', () => {
  it('offers installed and trusted distributions once each and keeps pins out of the projection', () => {
    const view = windowsInitiatorView(source({
      remoteWslRuntimeDistributions: ['Ubuntu', 'Debian 12'],
      remoteWslBridgeDistributions: ['Debian 12'],
    }), ['Ubuntu', 'AlmaLinux'])
    expect(view).toMatchObject({
      wslDistributions: ['Ubuntu', 'AlmaLinux', 'Debian 12'],
      initializedDistributions: ['Debian 12'],
      revision: 0,
      selection: null,
      effective: null,
    })
    expect(JSON.stringify(view)).not.toContain('treeSha256')
  })

  it('projects a stored selection and refuses to read a non-Windows host', () => {
    const selected: WindowsInitiatorSelection = { schemaVersion: 1, revision: 4, selection: { kind: 'wsl', distribution: 'Ubuntu' } }
    expect(windowsInitiatorView(source({ loadWindowsInitiatorSelection: () => selected }), ['Ubuntu']))
      .toMatchObject({ revision: 4, selection: { kind: 'wsl', distribution: 'Ubuntu' } })
    expect(windowsInitiatorView(source({ platform: 'darwin' }))).toBeUndefined()
  })

  it('reports an unreadable protected selection without inventing a choice', () => {
    const view = windowsInitiatorView(source({
      loadWindowsInitiatorSelection: () => { throw new ManifestError('invalid-manifest', 'damaged', { diagnostic: 'store-read-failed' }) },
    }))
    expect(view?.selection).toBeNull()
    expect(view?.selectionError).toMatchObject({ code: 'invalid-manifest', diagnostic: 'store-read-failed' })
  })
})

describe('initializeWindowsWslBridge', () => {
  const request = { distribution: 'Ubuntu', node: '/usr/bin/node', ssh: '/usr/bin/ssh', npm: '/usr/bin/npm' }

  it('deploys, records the receipt, refreshes, and projects the deployed distribution', async () => {
    const initialized: string[] = []
    const prepare = vi.fn(async () => ({ state: 'ready' as const, migrated: false }))
    const deploy = vi.fn(async () => ({ id: 'a'.repeat(32), treeSha256: 'b'.repeat(64) }))
    const save = vi.fn(async (_path: string, _distribution: string, _record: unknown) => { initialized.push('Ubuntu') })
    const refresh = vi.fn(async () => {})
    const base = source({ refreshRemotePersonal: refresh }, { get initialized() { return initialized } })
    const view = await initializeWindowsWslBridge(base, request, { prepare, deploy, saveDeployment: save })
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ personalPath: 'C:\\store\\personal.json' }))
    expect(deploy).toHaveBeenCalledWith({ distribution: 'Ubuntu', node: '/usr/bin/node', ssh: '/usr/bin/ssh', npmCli: '/usr/bin/npm' })
    expect(save).toHaveBeenCalledWith('C:\\store\\personal.json', 'Ubuntu', {
      id: 'a'.repeat(32), treeSha256: 'b'.repeat(64), node: '/usr/bin/node', ssh: '/usr/bin/ssh',
    })
    expect(refresh).toHaveBeenCalledOnce()
    expect(view).toMatchObject({ initializedDistributions: ['Ubuntu'] })
  })

  it('refuses a non-Windows host or a missing personal store before any deployment', async () => {
    const deploy = vi.fn()
    await expect(initializeWindowsWslBridge(source({ platform: 'darwin' }), request, { deploy }))
      .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    await expect(initializeWindowsWslBridge(source({ remotePersonalPath: undefined }), request, { deploy }))
      .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    expect(deploy).not.toHaveBeenCalled()
  })

  it('refuses a distribution outside the installed and trusted sets, and a system distribution', async () => {
    const deploy = vi.fn()
    await expect(initializeWindowsWslBridge(source(), { ...request, distribution: 'Debian' }, { deploy }))
      .rejects.toMatchObject({ code: 'wsl-distribution-untrusted' })
    await expect(initializeWindowsWslBridge(source({ windowsWslDistributions: async () => ['docker-desktop'] }), { ...request, distribution: 'docker-desktop' }, { deploy }))
      .rejects.toMatchObject({ code: 'wsl-distribution-untrusted' })
    expect(deploy).not.toHaveBeenCalled()
  })

  it('re-validates every runtime path Host-side', async () => {
    const deploy = vi.fn()
    for (const paths of [
      { node: 'node', ssh: '/usr/bin/ssh', npm: '/usr/bin/npm' },
      { node: '/usr/bin/node', ssh: '/usr/bin/ssh/', npm: '/usr/bin/npm' },
      { node: '/usr/bin/../node', ssh: '/usr/bin/ssh', npm: '/usr/bin/npm' },
      { node: '/usr/bin/node', ssh: '/usr/bin/ssh', npm: 'C:\\npm' },
    ]) {
      await expect(initializeWindowsWslBridge(source(), { distribution: 'Ubuntu', ...paths }, { deploy }))
        .rejects.toMatchObject({ code: 'wsl-deployment-invalid' })
    }
    expect(deploy).not.toHaveBeenCalled()
  })

  it('maps an installer or runtime refusal to its fixed code and writes nothing', async () => {
    const save = vi.fn(async () => {})
    await expect(initializeWindowsWslBridge(source(), request, {
      prepare: async () => ({ state: 'ready' as const, migrated: false }),
      deploy: async () => { throw new WslDeploymentError('wsl-install-failed', 'nope') },
      saveDeployment: save,
    })).rejects.toMatchObject({ code: 'wsl-install-failed' })
    await expect(initializeWindowsWslBridge(source(), request, {
      prepare: async () => ({ state: 'ready' as const, migrated: false }),
      deploy: async () => { throw new WslRuntimeError('wsl-runtime-incompatible', 'nope') },
      saveDeployment: save,
    })).rejects.toMatchObject({ code: 'wsl-runtime-incompatible' })
    await expect(initializeWindowsWslBridge(source(), request, {
      prepare: async () => ({ state: 'ready' as const, migrated: false }),
      deploy: async () => { throw new Error('unexpected') },
      saveDeployment: save,
    })).rejects.toMatchObject({ code: 'wsl-install-failed' })
    expect(save).not.toHaveBeenCalled()
  })

  it('stops at a refused personal-store preparation', async () => {
    const deploy = vi.fn()
    await expect(initializeWindowsWslBridge(source(), request, {
      prepare: async () => { throw new RemoteAdmissionError('migration-required', 'store moved') },
      deploy,
    })).rejects.toMatchObject({ code: 'migration-required' })
    expect(deploy).not.toHaveBeenCalled()
  })
})
