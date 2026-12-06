/**
 * The Windows effective-initiator resolution: protected sidecar reads, the
 * exact WSL distribution probe, fixed refusal codes, and the post-probe
 * revalidation that never publishes a superseded selection. Load and probe
 * are injected — no real store, no subprocess, no platform dependency.
 */
import { describe, expect, it, vi } from 'vitest'
import { resolveWindowsInitiator } from '../src/remote/initiator/windows-selection.ts'
import { WslRuntimeError } from '../src/remote/initiator/wsl-runtime.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import { ManifestError } from '../src/remote/manifest.ts'
import type { WindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'

const PATH = 'C:\\Users\\t\\ssh\\remote-personal.json'
const record = (selection: WindowsInitiatorSelection['selection'], revision = 1): WindowsInitiatorSelection =>
  ({ schemaVersion: 1, revision, selection })
const B = { kind: 'windows-openssh' as const }
const UBUNTU = { kind: 'wsl' as const, distribution: 'Ubuntu 24.04' }

const wslIdentity = (distribution: string, user = 'ci'): Extract<WindowsInitiatorIdentity, { kind: 'wsl' }> =>
  ({ kind: 'wsl', distribution, user })
const failingProbe = vi.fn(async (): Promise<never> => { throw new Error('the WSL probe must not run') })

describe('resolveWindowsInitiator', () => {
  it('refuses an absent, blank, or non-string personal path without touching the store', async () => {
    const load = vi.fn(() => record(null))
    for (const path of [undefined, '', '   ', 42, null, {}]) {
      await expect(resolveWindowsInitiator(path as string, undefined, undefined, { load, probe: failingProbe }))
        .resolves.toEqual({
          state: 'refused', code: 'manifest-untrusted',
          reason: 'the Windows SSH initiator requires a protected personal store',
          diagnostic: 'store-invalid-path',
        })
    }
    expect(load).not.toHaveBeenCalled()
  })

  it('resolves a missing sidecar and an explicit null as unset without any preflight', async () => {
    const observe = vi.fn()
    for (const revision of [0, 3]) {
      const requested = record(null, revision)
      await expect(resolveWindowsInitiator(PATH, undefined, observe, { load: () => requested, probe: failingProbe }))
        .resolves.toEqual({ state: 'unset' })
      expect(observe).toHaveBeenLastCalledWith(requested)
    }
    expect(failingProbe).not.toHaveBeenCalled()
  })

  it('resolves the native OpenSSH choice without spawning or probing a runtime', async () => {
    const probe = vi.fn(async (): Promise<never> => { throw new Error('the WSL probe must not run') })
    const requested = record(B, 2)
    const result = await resolveWindowsInitiator(PATH, undefined, undefined, { load: () => requested, probe })
    expect(result).toEqual({ state: 'effective', revision: 2, identity: { kind: 'windows-openssh' } })
    expect(result.state === 'effective' && Object.isFrozen(result.identity)).toBe(true)
    expect(probe).not.toHaveBeenCalled()
  })

  it('maps protected-read failures to fixed refusals without raw error text', async () => {
    for (const [error, code] of [
      [new ManifestError('invalid-manifest', 'SECRET detail'), 'invalid-manifest'],
      [new ManifestError('manifest-untrusted', 'SECRET acl'), 'manifest-untrusted'],
      [new ManifestError('personal-config-conflict', 'SECRET busy'), 'personal-config-conflict'],
      [new ManifestError('manifest-unreadable', 'SECRET too big'), 'manifest-unreadable'],
      [new ManifestError('unexpected-code', 'SECRET'), 'manifest-unreadable'],
      [new TypeError('SECRET native'), 'manifest-unreadable'],
    ] as const) {
      const load = (): WindowsInitiatorSelection => { throw error }
      const result = await resolveWindowsInitiator(PATH, undefined, undefined, { load, probe: failingProbe })
      expect(result).toMatchObject({ state: 'refused', code })
      expect(result.state === 'refused' && result.reason).not.toContain('SECRET')
    }
  })

  it('probes only the exact selected distribution through the trusted runtime override', async () => {
    const probe = vi.fn(async () => ({ identity: wslIdentity('Ubuntu 24.04', 'guest') }))
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh' } }
    const result = await resolveWindowsInitiator(PATH, paths, undefined, { load: () => record(UBUNTU, 4), probe })
    expect(probe).toHaveBeenCalledExactlyOnceWith({ node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', distribution: 'Ubuntu 24.04' })
    expect(result).toEqual({ state: 'effective', revision: 4, identity: { kind: 'wsl', distribution: 'Ubuntu 24.04', user: 'guest' } })
    expect(result.state === 'effective' && Object.isFrozen(result.identity)).toBe(true)
  })

  it('uses fixed /usr/bin paths and never reads a prototype member as an override', async () => {
    const probe = vi.fn(async () => ({ identity: wslIdentity('toString') }))
    const result = await resolveWindowsInitiator(PATH, {}, undefined, {
      load: () => record({ kind: 'wsl', distribution: 'toString' }, 1), probe,
    })
    expect(probe).toHaveBeenCalledExactlyOnceWith({ node: '/usr/bin/node', ssh: '/usr/bin/ssh', distribution: 'toString' })
    expect(result.state).toBe('effective')
  })

  it('refuses a malformed trusted runtime row before any probe', async () => {
    const probe = vi.fn(async () => ({ identity: wslIdentity('Ubuntu 24.04') }))
    for (const row of [null, 'not-an-object', 5, []]) {
      const result = await resolveWindowsInitiator(PATH, row as never, undefined,
        { load: () => record(UBUNTU, 1), probe })
      expect(result).toMatchObject({ state: 'refused', code: 'wsl-runtime-invalid' })
    }
    expect(probe).not.toHaveBeenCalled()
  })

  it('fails closed on a malformed runtime override before any probe', async () => {
    const probe = vi.fn(async () => ({ identity: wslIdentity('Ubuntu 24.04') }))
    for (const override of [
      { node: 5, ssh: '/usr/bin/ssh' },
      { node: '/usr/bin/node' },
      { ssh: '/usr/bin/ssh' },
      'not-an-object',
      null,
    ] as const) {
      const result = await resolveWindowsInitiator(PATH, { 'Ubuntu 24.04': override as never }, undefined,
        { load: () => record(UBUNTU, 1), probe })
      expect(result).toMatchObject({ state: 'refused', code: 'wsl-runtime-invalid' })
    }
    expect(probe).not.toHaveBeenCalled()
  })

  it('sanitizes probe failures to fixed codes and keeps unknown errors free of raw text', async () => {
    for (const [error, code] of [
      [new WslRuntimeError('wsl-probe-unavailable', 'SECRET'), 'wsl-probe-unavailable'],
      [new WslRuntimeError('wsl-distribution-unavailable', 'SECRET'), 'wsl-distribution-unavailable'],
      [new WslRuntimeError('wsl-runtime-probe-failed', 'SECRET'), 'wsl-runtime-probe-failed'],
      [new WslRuntimeError('wsl-runtime-invalid', 'SECRET'), 'wsl-runtime-invalid'],
      [new WslRuntimeError('wsl-runtime-incompatible', 'SECRET'), 'wsl-runtime-incompatible'],
      [new Error('SECRET stderr and C:\\raw\\paths'), 'wsl-runtime-probe-failed'],
    ] as const) {
      const result = await resolveWindowsInitiator(PATH, undefined, undefined, {
        load: () => record(UBUNTU, 1),
        probe: async (): Promise<never> => { throw error },
      })
      expect(result).toMatchObject({ state: 'refused', code })
      expect(result.state === 'refused' && result.reason).not.toContain('SECRET')
    }
  })

  it('refuses a probe identity that is not the selected distribution', async () => {
    for (const identity of [
      { kind: 'windows-openssh' },
      { kind: 'wsl', distribution: 'Debian 13', user: 'ci' },
      { kind: 'wsl', distribution: 'Ubuntu 24.04', user: 'bad\tuser' },
    ] as const) {
      const result = await resolveWindowsInitiator(PATH, undefined, undefined, {
        load: () => record(UBUNTU, 1),
        probe: async () => ({ identity: identity as never }),
      })
      expect(result).toMatchObject({ state: 'refused', code: 'wsl-runtime-invalid' })
    }
  })

  it('revalidates the sidecar after the probe and refuses a superseded selection', async () => {
    const reads = [record(UBUNTU, 1), record({ kind: 'wsl', distribution: 'Debian 13' }, 2)]
    const probe = vi.fn(async () => ({ identity: wslIdentity('Ubuntu 24.04') }))
    const result = await resolveWindowsInitiator(PATH, undefined, undefined, { load: () => reads.shift()!, probe })
    expect(result).toMatchObject({ state: 'refused', code: 'personal-config-conflict' })
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('treats a same-choice CAS rewrite pending the probe as a conflict (ABA)', async () => {
    // Ubuntu rev1 -> unset rev2 -> Ubuntu rev3: same bytes, a different generation.
    const reads = [record(UBUNTU, 1), record(UBUNTU, 3)]
    const probe = vi.fn(async () => ({ identity: wslIdentity('Ubuntu 24.04') }))
    const result = await resolveWindowsInitiator(PATH, undefined, undefined, { load: () => reads.shift()!, probe })
    expect(result).toMatchObject({ state: 'refused', code: 'personal-config-conflict' })
  })

  it('revalidates after a refused probe too: a changed record conflicts, an unsafe re-read wins', async () => {
    const probe = vi.fn(async (): Promise<never> => { throw new WslRuntimeError('wsl-runtime-incompatible', 'old kernel') })
    // An unchanged record keeps the probe refusal itself.
    await expect(resolveWindowsInitiator(PATH, undefined, undefined, { load: () => record(UBUNTU, 1), probe }))
      .resolves.toMatchObject({ state: 'refused', code: 'wsl-runtime-incompatible' })
    // A changed record during the rejected probe refuses the conflict instead.
    const changed = [record(UBUNTU, 1), record(null, 2)]
    await expect(resolveWindowsInitiator(PATH, undefined, undefined, { load: () => changed.shift()!, probe }))
      .resolves.toMatchObject({ state: 'refused', code: 'personal-config-conflict' })
    // An unsafe re-read overrides everything with its own refusal.
    let calls = 0
    const unsafe = (): WindowsInitiatorSelection => {
      calls += 1
      if (calls === 1) return record(UBUNTU, 1)
      throw new ManifestError('manifest-untrusted', 'the store ACL was widened')
    }
    await expect(resolveWindowsInitiator(PATH, undefined, undefined, { load: unsafe, probe }))
      .resolves.toMatchObject({ state: 'refused', code: 'manifest-untrusted' })
  })

  it('observes the requested record once after the first successful read and never on failure', async () => {
    const observe = vi.fn()
    const requested = record(UBUNTU, 1)
    const probe = vi.fn(async () => ({ identity: wslIdentity('Ubuntu 24.04') }))
    await resolveWindowsInitiator(PATH, undefined, observe, { load: () => requested, probe })
    expect(observe).toHaveBeenCalledExactlyOnceWith(requested)
    observe.mockClear()
    await resolveWindowsInitiator(PATH, undefined, observe, {
      load: (): WindowsInitiatorSelection => { throw new ManifestError('manifest-untrusted', 'x') }, probe,
    })
    expect(observe).not.toHaveBeenCalled()
  })
})
