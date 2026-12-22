/**
 * Focused production wiring checks for the root SSH profile and remote tools
 * row: exact SSH allowlist/suffix and absent-SSH fail-closed decisions run
 * through the accepted package remote seam without altering the local verdict.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_REQUIRED_SSH_PACKAGES,
  evaluateSshCompatibility,
  isSshReleaseSupported,
  isSshSupportSuffix,
} from '@dsh-plugin-multi-root-workspace/features/remote'
import { captureSshProfile, inspectSshProfile } from '../src/compat/ssh-profile.ts'
import { SSH_PEER_PACKAGES, SUPPORTED_DSH_RELEASES, SUPPORTED_SSH_RELEASES, type CompatReport } from '../src/compat/dsh-version.ts'
import * as RemoteTools from '../src/remote/tools.ts'
import { provideReadySshProfile, provideSshProfile } from './support/ssh-profile.ts'

const seam = vi.hoisted(() => ({
  compatibility: vi.fn(),
  release: vi.fn(),
  suffix: vi.fn(),
}))

vi.mock('@dsh-plugin-multi-root-workspace/features/remote', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/features/src/remote.ts')>()
  return {
    ...actual,
    evaluateSshCompatibility: (...args: Parameters<typeof actual.evaluateSshCompatibility>) => {
      seam.compatibility(...args)
      return actual.evaluateSshCompatibility(...args)
    },
    isSshReleaseSupported: (...args: Parameters<typeof actual.isSshReleaseSupported>) => {
      seam.release(...args)
      return actual.isSshReleaseSupported(...args)
    },
    isSshSupportSuffix: (...args: Parameters<typeof actual.isSshSupportSuffix>) => {
      seam.suffix(...args)
      return actual.isSshSupportSuffix(...args)
    },
  }
})

const EXACT_RELEASE = '0.2.2-rc.5'
const PREFIX_RELEASE = EXACT_RELEASE.slice(0, -1)
const ADJACENT_RELEASE = `${EXACT_RELEASE}-next`
const HOST_PLATFORMS = ['linux', 'darwin', 'win32'] as const

const temps: string[] = []
const contexts: Context[] = []

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()!.fiber.dispose()
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'mrw-prod-ssh-'))
  temps.push(dir)
  return dir
}

function host(release: string, verdict: CompatReport['verdict'] = 'supported'): Context {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('multiRootCompat', {
    report: { verdict, release, packages: [], message: verdict },
  } as never)
  return ctx
}

function sshCompatibility(overrides: Record<string, unknown> = {}) {
  return evaluateSshCompatibility({
    sshRelease: EXACT_RELEASE,
    supportedSshReleases: SUPPORTED_SSH_RELEASES,
    supportedDshReleases: SUPPORTED_DSH_RELEASES,
    packages: DEFAULT_REQUIRED_SSH_PACKAGES,
    requiredSshPackages: DEFAULT_REQUIRED_SSH_PACKAGES,
    platform: process.platform,
    supportedPlatforms: HOST_PLATFORMS,
    ...overrides,
  })
}

function mountRegistry(configureRemote: ReturnType<typeof vi.fn>) {
  return {
    remoteEnabled: false,
    remoteMode: undefined,
    remoteManifest: undefined,
    remoteManifestDigest: undefined,
    remoteCredentialRoot: undefined,
    remoteStatus: { state: 'disabled' },
    remoteInitiator: undefined,
    remoteWslInitiatorRuntime: undefined,
    remoteWindowsOpenSshInitiatorRuntime: undefined,
    configureRemote,
    onRemoteChange: () => () => {},
    setRemoteEndpointVerifier: vi.fn(() => () => {}),
    setRemoteFilesService: vi.fn(() => () => {}),
  }
}

async function mountRow(ctx: Context, configureRemote: ReturnType<typeof vi.fn>, registerTool: ReturnType<typeof vi.fn>): Promise<void> {
  ctx.provide('multiRootProviders', {} as never)
  ctx.provide('multiRootRegistry', mountRegistry(configureRemote) as never)
  ctx.provide('tools', { register: registerTool } as never)
  ctx.provide('sandboxPolicy', {} as never)
  ctx.provide('permissionPresets', {} as never)
  ctx.provide('sandbox', {} as never)
  ctx.provide('subprocess', {} as never)
  ctx.provide('sessions', {} as never)
  await ctx.plugin(RemoteTools as never, { enabled: true, mode: 'personal' })
}

describe('production SSH compatibility seam', () => {
  it('uses exact release membership and the allowlist suffix rule', () => {
    expect([...SSH_PEER_PACKAGES]).toEqual([...DEFAULT_REQUIRED_SSH_PACKAGES])
    expect(isSshReleaseSupported(EXACT_RELEASE, SUPPORTED_SSH_RELEASES)).toBe(true)
    expect(isSshReleaseSupported(PREFIX_RELEASE, SUPPORTED_SSH_RELEASES)).toBe(false)
    expect(isSshReleaseSupported(ADJACENT_RELEASE, SUPPORTED_SSH_RELEASES)).toBe(false)
    expect(isSshSupportSuffix(SUPPORTED_SSH_RELEASES, SUPPORTED_DSH_RELEASES).ok).toBe(true)
    expect(isSshSupportSuffix(SUPPORTED_SSH_RELEASES.slice(0, 1), SUPPORTED_DSH_RELEASES).ok).toBe(false)

    expect(sshCompatibility().ok).toBe(true)
    expect(sshCompatibility({ sshRelease: PREFIX_RELEASE })).toMatchObject({ ok: false, releaseSupported: false })
    expect(sshCompatibility({ packages: DEFAULT_REQUIRED_SSH_PACKAGES.slice(1) }))
      .toMatchObject({ ok: false, packagesPresent: false, missingReasons: ['missing-package'] })
    expect(sshCompatibility({ supportedSshReleases: SUPPORTED_SSH_RELEASES.slice(0, 1) }))
      .toMatchObject({ ok: false, suffixOk: false })
  })

  it('routes root SSH profile classification through the package seam and rejects adjacent/prefix releases', async () => {
    const ready = host(EXACT_RELEASE)
    provideReadySshProfile(ready, tmp(), EXACT_RELEASE)
    const state = inspectSshProfile(ready)
    expect(state).toMatchObject({ view: { code: 'ready' }, gate: { status: 'eligible', release: EXACT_RELEASE } })
    expect(seam.compatibility).toHaveBeenCalled()

    for (const release of [PREFIX_RELEASE, ADJACENT_RELEASE]) {
      vi.clearAllMocks()
      const ctx = host(release)
      provideReadySshProfile(ctx, tmp(), release)
      const report = ctx.get('multiRootCompat')?.report as CompatReport
      const incompatible = inspectSshProfile(ctx)
      expect(incompatible.gate).toBeUndefined()
      expect(incompatible.view.code).toBe('ssh-host-unsupported')
      expect(seam.compatibility).toHaveBeenCalled()
      expect(seam.release).toHaveBeenCalledWith(release, SUPPORTED_SSH_RELEASES)
      expect(seam.suffix).toHaveBeenCalledWith(SUPPORTED_SSH_RELEASES, SUPPORTED_DSH_RELEASES)
      // SSH absence never rewrites the local compatibility verdict.
      expect(report).toMatchObject({ verdict: 'supported', release })
    }
  })

  it('reports absent SSH packages without altering the local verdict', () => {
    const ctx = host(EXACT_RELEASE)
    provideSshProfile(ctx, tmp(), 'missing-packages')
    captureSshProfile(ctx)
    const report = ctx.get('multiRootCompat')?.report as CompatReport
    const state = inspectSshProfile(ctx)
    expect(state.gate).toBeUndefined()
    expect(state.view.code).toMatch(/^ssh-deps-(?:missing|private)$/)
    expect(state.view.code).not.toBe('ready')
    expect(seam.compatibility).toHaveBeenCalled()
    expect(seam.compatibility.mock.calls.at(-1)?.[0]).toMatchObject({
      sshRelease: EXACT_RELEASE,
      requiredSshPackages: DEFAULT_REQUIRED_SSH_PACKAGES,
    })
    expect(report).toMatchObject({ verdict: 'supported', release: EXACT_RELEASE })
  })

  it.each([
    {
      label: 'missing packages',
      release: EXACT_RELEASE,
      prepare: (ctx: Context) => { provideSshProfile(ctx, tmp(), 'row-missing') },
    },
    {
      label: 'prefix release',
      release: PREFIX_RELEASE,
      prepare: (ctx: Context) => { provideReadySshProfile(ctx, tmp(), PREFIX_RELEASE) },
    },
    {
      label: 'adjacent release',
      release: ADJACENT_RELEASE,
      prepare: (ctx: Context) => { provideReadySshProfile(ctx, tmp(), ADJACENT_RELEASE) },
    },
  ])('fails closed on $label: the remote row disables instead of mounting tools', async ({ release, prepare }) => {
    const ctx = host(release)
    prepare(ctx)
    const configureRemote = vi.fn(async () => undefined)
    const registerTool = vi.fn(() => () => {})
    await mountRow(ctx, configureRemote, registerTool)
    await vi.waitFor(() => expect(configureRemote).toHaveBeenCalled())
    expect(configureRemote).toHaveBeenCalledWith({ enabled: false, mode: 'personal' })
    expect(configureRemote).not.toHaveBeenCalledWith({ enabled: true, mode: 'personal' })
    expect(registerTool).not.toHaveBeenCalled()
    expect(seam.compatibility).toHaveBeenCalled()
    expect(ctx.get('multiRootCompat')?.report as CompatReport).toMatchObject({ verdict: 'supported', release })
  })

  it('enables the remote row only when the package SSH compatibility seam accepts the profile', async () => {
    const ctx = host(EXACT_RELEASE)
    provideReadySshProfile(ctx, tmp(), EXACT_RELEASE)
    const configureRemote = vi.fn(async () => undefined)
    const registerTool = vi.fn(() => () => {})
    await mountRow(ctx, configureRemote, registerTool)
    await vi.waitFor(() => expect(configureRemote).toHaveBeenCalled())
    expect(configureRemote).toHaveBeenCalledWith({ enabled: true, mode: 'personal' })
    expect(seam.compatibility).toHaveBeenCalled()
    expect(seam.compatibility.mock.calls.at(-1)?.[0]).toMatchObject({
      sshRelease: EXACT_RELEASE,
      packages: [...DEFAULT_REQUIRED_SSH_PACKAGES],
    })
  })
})
