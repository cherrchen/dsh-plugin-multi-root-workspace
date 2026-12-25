import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter, once } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CASE_PLATFORMS,
  CASE_VERSIONS,
  DESKTOP_ALPHA4_VERSION,
  DESKTOP_RC5_VERSION,
  SUPPORTED_CASES,
  casePlatforms,
  caseVersions,
  desktopAppArgs,
  evaluateLinuxDesktopPreflight,
  evaluateNativeObservation,
  evaluatePanelBehaviour,
  evaluatePlatformProbe,
  event,
  inspectDesktopApp,
  normalizeTargetVersion,
  preflight as desktopPreflight,
  probePlatformForCase,
  probeRendererEnhancedPrompt,
  resolveDesktopLaunch,
  runCase as desktopRunCase,
  sandboxDisabledByOptIn,
  stageArtifactTarball,
  summarizeDriverChecks,
  validateDesktopRuntime,
} from '../../scripts/lib/certification-drivers/desktop.mjs'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import {
  DESKTOP_ARTIFACTS as PROVISIONED_DESKTOP_ARTIFACTS,
  DESKTOP_VERSION as PROVISION_DESKTOP_VERSION,
  UPSTREAM_SUPPORTED_TARGETS,
  defaultDownload,
  discoverProvisionedAppRoot,
  installDesktop,
  parseProvisionArgs,
  resolveArtifact,
  sha256File,
} from '../../scripts/ci/provision-desktop.mjs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

const REQUIRED_DESKTOP_CASES = [
  'ACC-HOST-002', 'ACC-HOST-004', 'ACC-HOST-006', 'ACC-HOST-011', 'ACC-HOST-012', 'ACC-HOST-013',
  'ACC-HOST-014', 'ACC-HOST-015', 'ACC-HOST-018', 'ACC-HOST-024', 'ACC-HOST-025',
  'ACC-PLAT-001', 'ACC-PLAT-002', 'ACC-PLAT-003', 'ACC-PLAT-004', 'ACC-PLAT-005', 'ACC-PLAT-006',
  'ACC-PLAT-007', 'ACC-PLAT-008', 'ACC-PLAT-009', 'ACC-PLAT-010', 'ACC-PLAT-011', 'ACC-PLAT-012',
] as const

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name.slice(0, 100), 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = '0'.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function makeTarGz(files: Record<string, string | Buffer>): Buffer {
  const chunks: Buffer[] = []
  for (const [name, value] of Object.entries(files)) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value)
    chunks.push(tarHeader(name, data.length), data)
    const padding = (512 - (data.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

function pluginArtifact(root: string, options: { sha256?: string; bytes?: number } = {}): Record<string, unknown> {
  const tarball = join(root, 'plugin.tgz')
  writeFileSync(tarball, makeTarGz({
    'package/package.json': JSON.stringify({
      name: '@dsh-electron/dsh-plugin-multi-root-workspace',
      version: '0.1.26',
    }),
  }))
  const bytes = readFileSync(tarball)
  return {
    name: '@dsh-electron/dsh-plugin-multi-root-workspace',
    version: '0.1.26',
    tarball,
    tarballSha256: options.sha256 ?? createHash('sha256').update(bytes).digest('hex'),
    bytes: options.bytes ?? bytes.length,
  }
}

function plistXml(version: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleExecutable</key><string>Fake</string>
<key>CFBundleIdentifier</key><string>com.example.dsh-cert-fake</string>
</dict></plist>
`
}

function fakeDesktopApp(root: string, options: { platform?: string; version?: string } = {}): string {
  const platform = options.platform ?? process.platform
  const version = options.version ?? DESKTOP_RC5_VERSION
  if (platform === 'darwin') {
    const app = join(root, 'Fake.app')
    mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
    mkdirSync(join(app, 'Contents/Resources/runtime/cli/bin'), { recursive: true })
    writeFileSync(join(app, 'Contents/Info.plist'), plistXml(version))
    writeFileSync(join(app, 'Contents/MacOS/Fake'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(app, 'Contents/MacOS/Fake'), 0o755)
    writeFileSync(join(app, 'Contents/Resources/runtime/cli/bin/dsh'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(app, 'Contents/Resources/runtime/cli/bin/dsh'), 0o755)
    writeFileSync(
      join(app, 'Contents/Resources/runtime/cli/package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version }),
    )
    return app
  }
  const app = join(root, 'FakeApp')
  mkdirSync(join(app, 'resources/runtime/cli/bin'), { recursive: true })
  const executable = join(app, platform === 'win32' ? 'dsh-electron.exe' : 'dsh-electron')
  writeFileSync(executable, '#!/bin/sh\nexit 0\n')
  chmodSync(executable, 0o755)
  writeFileSync(join(app, 'resources/runtime/cli/bin', platform === 'win32' ? 'dsh.cmd' : 'dsh'), '@echo off\n')
  writeFileSync(
    join(app, 'resources/runtime/cli/package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version }),
  )
  return app
}

function provisioningToolDirectory(root: string): string {
  const dir = join(root, 'provision-tools')
  mkdirSync(dir, { recursive: true })
  for (const tool of ['plutil', 'ps', 'lsof', 'powershell.exe', 'taskkill.EXE']) {
    writeFileSync(join(dir, tool), '#!/bin/sh\nexit 0\n')
  }
  return dir
}

function fakeWindowsProvisionedApp(
  root: string,
  options: { nested?: boolean; executable?: string; version?: string } = {},
): { installRoot: string; appRoot: string; executable: string; cliPath: string } {
  const version = options.version ?? DESKTOP_RC5_VERSION
  const installRoot = join(root, 'desktop-install')
  const appRoot = options.nested === false ? installRoot : join(installRoot, 'DeepSeek Harness')
  mkdirSync(join(appRoot, 'resources/runtime/cli/bin'), { recursive: true })
  const executable = join(appRoot, options.executable ?? 'DeepSeek Harness.exe')
  writeFileSync(executable, '')
  const cliPath = join(appRoot, 'resources/runtime/cli/bin/dsh.cmd')
  writeFileSync(cliPath, '@echo off\n')
  writeFileSync(
    join(appRoot, 'resources/runtime/cli/package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version }),
  )
  return { installRoot, appRoot, executable, cliPath }
}

function desktopTarget(platform = process.platform, version = DESKTOP_RC5_VERSION): Record<string, unknown> {
  return {
    id: `CT-desktop-${platform}-${version === DESKTOP_ALPHA4_VERSION ? 'alpha4' : 'rc5'}`,
    host: 'desktop',
    platform,
    dshVersion: `dsh-${version}`,
    artifact: 'dsh-electron',
    modes: ['native', 'enhanced'],
    backends: platform === 'linux'
      ? ['bwrap', 'landlock', 'sqlite-wal', 'flock', 'unix-socket']
      : platform === 'win32'
        ? ['windows-acl', 'windows-job', 'sqlite-wal', 'named-pipe']
        : ['seatbelt', 'sqlite-wal', 'flock', 'unix-socket'],
  }
}

describe('Desktop required case coverage', () => {
  it('declares all 23 required Desktop case IDs with exact platform and version axes', () => {
    expect(SUPPORTED_CASES).toEqual(REQUIRED_DESKTOP_CASES)
    const expectedPlatforms: Record<string, string[]> = {
      'ACC-HOST-002': ['darwin', 'linux', 'win32'],
      'ACC-HOST-004': ['darwin'],
      'ACC-HOST-006': ['darwin'],
      'ACC-HOST-011': ['darwin'],
      'ACC-HOST-012': ['linux'],
      'ACC-HOST-013': ['win32'],
      'ACC-HOST-014': ['darwin', 'linux', 'win32'],
      'ACC-HOST-015': ['darwin', 'linux', 'win32'],
      'ACC-HOST-018': ['darwin'],
      'ACC-HOST-024': ['darwin'],
      'ACC-HOST-025': ['darwin', 'win32'],
      'ACC-PLAT-001': ['linux'],
      'ACC-PLAT-002': ['linux'],
      'ACC-PLAT-003': ['linux'],
      'ACC-PLAT-004': ['win32'],
      'ACC-PLAT-005': ['win32'],
      'ACC-PLAT-006': ['win32'],
      'ACC-PLAT-007': ['win32'],
      'ACC-PLAT-008': ['linux'],
      'ACC-PLAT-009': ['darwin'],
      'ACC-PLAT-010': ['darwin'],
      'ACC-PLAT-011': ['linux'],
      'ACC-PLAT-012': ['win32'],
    }
    for (const caseId of REQUIRED_DESKTOP_CASES) {
      expect(casePlatforms(caseId)).toEqual(expectedPlatforms[caseId])
      expect(CASE_PLATFORMS[caseId]).toEqual(expectedPlatforms[caseId])
    }
    expect(CASE_VERSIONS['ACC-HOST-025']).toEqual([DESKTOP_ALPHA4_VERSION])
    expect(caseVersions('ACC-HOST-025')).toEqual([DESKTOP_ALPHA4_VERSION])
    for (const caseId of REQUIRED_DESKTOP_CASES.filter(value => value !== 'ACC-HOST-025')) {
      expect(caseVersions(caseId)).toEqual([DESKTOP_RC5_VERSION])
    }
  })

  it('covers every Desktop case and exact platform/version slot from buildCertificationRequirements', () => {
    const built = buildCertificationRequirements(process.cwd())
    expect(built.errors).toEqual([])
    const desktopTargets = new Map(
      built.targets.filter((target: { host?: string }) => target.host === 'desktop')
        .map((target: { id: string }) => [target.id, target]),
    )
    const desktopRows = built.requirements.filter((requirement: { targetId?: string; caseId?: string }) =>
      typeof requirement.caseId === 'string' && desktopTargets.has(requirement.targetId))
    expect([...new Set(desktopRows.map((requirement: { caseId: string }) => requirement.caseId))].sort())
      .toEqual([...REQUIRED_DESKTOP_CASES].sort())
    for (const caseId of REQUIRED_DESKTOP_CASES) {
      expect(SUPPORTED_CASES).toContain(caseId)
    }
    for (const row of desktopRows) {
      const target = desktopTargets.get(row.targetId) as { platform: string; dshVersion: string }
      expect(casePlatforms(row.caseId)).toContain(target.platform)
      expect(caseVersions(row.caseId)).toContain(normalizeTargetVersion(row.version))
      expect(caseVersions(row.caseId)).toContain(normalizeTargetVersion(target.dshVersion))
    }
  })

  it('accepts every required Desktop case in runCase (never unsupported) and blocks missing real prerequisites', async () => {
    const root = scratch('cert-desktop-cases-')
    const artifact = pluginArtifact(root)
    for (const caseId of REQUIRED_DESKTOP_CASES) {
      const version = caseVersions(caseId)?.[0] ?? DESKTOP_RC5_VERSION
      const target = desktopTarget(process.platform, version)
      const result = await desktopRunCase({
        root,
        target,
        artifactName: artifact.name,
        artifact,
        version,
        mode: 'native',
        caseId,
        backend: (target.backends as string[])[0],
        scratchRoot: join(root, `scratch-${caseId}`),
        env: process.env,
        runtime: { ok: false, reasons: ['missing real desktop app'] },
      })
      expect(result.status).toBe('blocked')
      expect(result.checks.some(item => item.result === 'pass')).toBe(false)
      expect(result.observation).not.toMatch(/unsupported desktop case/u)
      const platforms = casePlatforms(caseId) ?? []
      if (!platforms.includes(process.platform)) {
        expect(result.observation).toMatch(new RegExp(`requires ${platforms.join('/')}`, 'u'))
      } else {
        expect(result.observation).toMatch(/missing explicit desktop app path|missing real desktop app/u)
      }
    }
  })

  it('blocks an explicitly unsupported case and mismatched platform/version axes', async () => {
    const root = scratch('cert-desktop-reject-')
    const artifact = pluginArtifact(root)
    const base = {
      root,
      target: desktopTarget(),
      artifactName: artifact.name,
      artifact,
      version: DESKTOP_RC5_VERSION,
      mode: 'native',
      backend: (desktopTarget().backends as string[])[0],
      scratchRoot: join(root, 'scratch'),
      env: process.env,
      runtime: { ok: false, reasons: ['missing real desktop app'] },
    }
    const unsupported = await desktopRunCase({ ...base, caseId: 'ACC-HOST-001' })
    expect(unsupported.status).toBe('blocked')
    expect(unsupported.observation).toMatch(/unsupported desktop case ACC-HOST-001/u)

    const wrongPlatformCase = process.platform === 'linux' ? 'ACC-HOST-013' : 'ACC-HOST-012'
    const platformMismatch = await desktopRunCase({ ...base, caseId: wrongPlatformCase })
    expect(platformMismatch.status).toBe('blocked')
    expect(platformMismatch.observation).toMatch(/requires/u)

    const alphaTarget = desktopTarget(process.platform, DESKTOP_ALPHA4_VERSION)
    const rc5Lane = await desktopRunCase({
      ...base,
      target: alphaTarget,
      version: DESKTOP_ALPHA4_VERSION,
      caseId: 'ACC-HOST-002',
    })
    expect(rc5Lane.status).toBe('blocked')
    expect(rc5Lane.observation).toMatch(/exact version 0\.2\.2-rc\.5/u)

    const rc5TargetForAlpha = await desktopRunCase({
      ...base,
      caseId: 'ACC-HOST-025',
    })
    expect(rc5TargetForAlpha.status).toBe('blocked')
    expect(rc5TargetForAlpha.observation).toMatch(/exact version 0\.2\.3-alpha\.4/u)

    if (process.platform === 'darwin' || process.platform === 'win32') {
      const contextMismatch = await desktopRunCase({
        ...base,
        target: alphaTarget,
        version: DESKTOP_RC5_VERSION,
        caseId: 'ACC-HOST-025',
      })
      expect(contextMismatch.status).toBe('blocked')
      expect(contextMismatch.observation).toMatch(/context version .* differs from target exact version 0\.2\.3-alpha\.4/u)
    }
  })

  it('does not let a selected case drop required deny proofs to force PASS', async () => {
    const root = scratch('cert-desktop-required-checks-')
    const artifact = pluginArtifact(root)
    const result = await desktopRunCase({
      root,
      target: desktopTarget(),
      artifactName: artifact.name,
      artifact,
      version: DESKTOP_RC5_VERSION,
      mode: 'native',
      caseId: 'ACC-HOST-004',
      backend: (desktopTarget().backends as string[])[0],
      scratchRoot: join(root, 'scratch'),
      env: process.env,
      runtime: { ok: false, reasons: ['missing real desktop app'] },
    })
    expect(result.status).toBe('blocked')
    expect(result.checks.some(item => item.id === 'desktop-panel-wire-denial' && item.result === 'pass')).toBe(false)
  })
})

describe('Desktop helpers and preflight negative paths', () => {
  it('stages the packed artifact with exact sha256 and rejects mismatched digest or bytes', async () => {
    const root = scratch('cert-desktop-stage-')
    const artifact = pluginArtifact(root)
    const valid = await stageArtifactTarball(artifact, root)
    expect(valid.ok).toBe(true)
    expect(valid.details.sha256).toBe(artifact.tarballSha256)
    expect(valid.details.bytes).toBe(artifact.bytes)
    expect(existsSync(valid.details.path)).toBe(true)
    expect(readFileSync(valid.details.path).equals(readFileSync(artifact.tarball as string))).toBe(true)
    rmSync(valid.details.ownsStagingRoot ? valid.details.stagingRoot : valid.details.path, { recursive: true, force: true })

    const wrongSha = await stageArtifactTarball({ ...artifact, tarballSha256: '0'.repeat(64) }, root)
    expect(wrongSha.ok).toBe(false)
    expect(wrongSha.reasons.join('\n')).toMatch(/sha256/u)
    expect(wrongSha.details.staged === undefined || !existsSync(wrongSha.details.staged)).toBe(true)

    const wrongBytes = await stageArtifactTarball({ ...artifact, bytes: Number(artifact.bytes) + 1 }, root)
    expect(wrongBytes.ok).toBe(false)
    expect(wrongBytes.reasons.join('\n')).toMatch(/byte size/u)
  })

  it('validates desktop runtime identity strictly and rejects missing or wrong version proofs', () => {
    const root = scratch('cert-desktop-runtime-')
    const app = fakeDesktopApp(root, { platform: process.platform, version: DESKTOP_ALPHA4_VERSION })
    const executable = process.platform === 'darwin'
      ? join(app, 'Contents/MacOS/Fake')
      : join(app, process.platform === 'win32' ? 'dsh-electron.exe' : 'dsh-electron')
    const cliPath = process.platform === 'darwin'
      ? join(app, 'Contents/Resources/runtime/cli/bin/dsh')
      : join(app, 'resources/runtime/cli/bin', process.platform === 'win32' ? 'dsh.cmd' : 'dsh')
    const good = {
      ok: true,
      platform: process.platform,
      hostArtifact: 'dsh-electron',
      executable,
      cliPath,
      appVersion: DESKTOP_ALPHA4_VERSION,
      runtimeIdentityFiles: [{ file: 'runtime/package.json', name: '@deepseek-ai/dsh', version: DESKTOP_ALPHA4_VERSION }],
    }
    expect(validateDesktopRuntime(good, {
      platform: process.platform,
      targetVersion: DESKTOP_ALPHA4_VERSION,
      strictVersion: true,
    })).toMatchObject({ ok: true })

    const wrongVersion = validateDesktopRuntime({ ...good, appVersion: DESKTOP_RC5_VERSION }, {
      platform: process.platform,
      targetVersion: DESKTOP_ALPHA4_VERSION,
      strictVersion: true,
    })
    expect(wrongVersion.ok).toBe(false)
    expect(wrongVersion.reasons.join('\n')).toMatch(/app version/u)

    const noProof = validateDesktopRuntime({
      ok: true, platform: process.platform, hostArtifact: 'dsh-electron', executable, cliPath,
      targetVersion: DESKTOP_ALPHA4_VERSION,
    }, { platform: process.platform, targetVersion: DESKTOP_ALPHA4_VERSION, strictVersion: true })
    expect(noProof.ok).toBe(false)
    expect(noProof.reasons.join('\n')).toMatch(/no exact/u)

    const missingExecutable = validateDesktopRuntime({ ...good, executable: join(root, 'missing') }, {
      platform: process.platform,
      targetVersion: DESKTOP_ALPHA4_VERSION,
      strictVersion: true,
    })
    expect(missingExecutable.ok).toBe(false)
    expect(missingExecutable.reasons.join('\n')).toMatch(/executable/u)

    const wrongPlatform = validateDesktopRuntime({ ...good, platform: 'other' }, {
      platform: process.platform,
      targetVersion: DESKTOP_ALPHA4_VERSION,
      strictVersion: true,
    })
    expect(wrongPlatform.ok).toBe(false)
    expect(wrongPlatform.reasons.join('\n')).toMatch(/platform/u)
  })

  it('evaluates platform probes fail-closed and keeps unavailable prerequisites as not-run', () => {
    expect(evaluatePlatformProbe(undefined)).toMatchObject({ ok: false, status: 'not-run', allow: false, deny: false })
    expect(evaluatePlatformProbe({
      unavailable: true,
      reason: 'sandbox-exec is missing on this Darwin host',
      allow: false,
      deny: false,
      zeroSideEffect: true,
      denialCode: null,
    })).toMatchObject({ ok: false, status: 'not-run', reasons: ['sandbox-exec is missing on this Darwin host'] })
    expect(evaluatePlatformProbe({
      allow: true,
      deny: true,
      zeroSideEffect: true,
      denialCode: 'desktop-seatbelt-write-denied',
      details: { backend: 'seatbelt' },
    })).toMatchObject({
      ok: true,
      status: 'pass',
      allow: true,
      deny: true,
      zeroSideEffect: true,
      denialCode: 'desktop-seatbelt-write-denied',
    })
    expect(evaluatePlatformProbe({
      allow: true,
      deny: true,
      zeroSideEffect: false,
      denialCode: 'desktop-seatbelt-write-denied',
    }).status).toBe('fail')
    expect(evaluatePlatformProbe({
      allow: true,
      deny: true,
      zeroSideEffect: true,
      denialCode: null,
    }).status).toBe('fail')
    expect(evaluatePlatformProbe({
      allow: false,
      deny: true,
      zeroSideEffect: true,
      denialCode: 'desktop-seatbelt-write-denied',
    }).status).toBe('fail')
  })

  it('keeps unknown platform/backend probes not-run and removes their scratch directory', async () => {
    const root = scratch('cert-desktop-probe-')
    const result = await probePlatformForCase({
      platform: process.platform,
      backend: 'no-such-backend',
      caseId: undefined,
      scratchRoot: root,
      env: process.env,
    })
    const evaluation = evaluatePlatformProbe(result)
    expect(evaluation.status).toBe('not-run')
    expect(evaluation.ok).toBe(false)
    expect(evaluation.reasons.join('\n')).toMatch(/no real platform probe/u)
    expect(readdirSync(root)).toEqual([])

    const otherPlatform = process.platform === 'darwin' ? 'linux' : 'darwin'
    const crossPlatform = await probePlatformForCase({
      platform: otherPlatform,
      backend: 'seatbelt',
      caseId: 'ACC-PLAT-009',
      scratchRoot: root,
      env: process.env,
    })
    const crossEvaluation = evaluatePlatformProbe(crossPlatform)
    expect(crossEvaluation.status).toBe('not-run')
    expect(crossEvaluation.reasons.join('\n')).toMatch(/cannot run on host/u)
    expect(readdirSync(root)).toEqual([])
  })

  it('evaluates real panel observation shapes without inventing evidence', () => {
    const absent = evaluatePanelBehaviour(undefined)
    expect(absent).toMatchObject({
      available: false,
      responseShapeOk: false,
      forgedDenied: false,
      applicationViewOk: false,
      noSessionSafe: false,
    })
    const envelope = {
      okEnvelope: true,
      rpcIdMatch: true,
      resultOk: false,
      detailsIsObject: true,
      code: 'invalid-arguments',
    }
    const good = evaluatePanelBehaviour({
      liveSessionId: 'live-session',
      probes: {
        forgedAuthority: envelope,
        emptySession: envelope,
        unknownSession: { ...envelope, code: 'session-not-found' },
        liveList: {
          status: 200, rootsView: true,
          okEnvelope: true, rpcIdMatch: true, resultOk: true, detailsIsObject: false,
          valueKeys: ['count', 'limit', 'primaryRoot', 'roots'],
        },
      },
      globals: { directoryPickerBackend: 'native' },
      bootHasPlugin: true,
      dialogOpened: true,
      dialog: { dialogPresent: true, rootListPresent: false, noteText: 'No active session', rowCount: 0 },
    })
    expect(good).toMatchObject({
      available: true,
      responseShapeOk: true,
      forgedDenied: true,
      emptyDenied: true,
      unknownDenied: true,
      unknownCode: 'session-not-found',
      bootHasPlugin: true,
      noSessionSafe: true,
      liveViewOk: true,
      applicationViewOk: true,
      directoryPickerBackend: 'native',
    })
    const liveList = { okEnvelope: true, rpcIdMatch: true, status: 200, rootsView: true, resultOk: true, valueKeys: ['primaryRoot', 'roots'] }
    expect(evaluatePanelBehaviour({ probes: { liveList } }).liveViewOk).toBe(false)
    for (const bad of [{ rpcIdMatch: false }, { status: 405 }, { rootsView: false }]) {
      expect(evaluatePanelBehaviour({ liveSessionId: 'live', probes: { liveList: { ...liveList, ...bad } } }).liveViewOk).toBe(false)
    }
    const acceptedForgery = evaluatePanelBehaviour({
      probes: {
        forgedAuthority: { ...envelope, resultOk: true, code: null, valueKeys: ['primaryRoot', 'roots'] },
        emptySession: envelope,
        unknownSession: { ...envelope, code: 'session-not-found' },
      },
      globals: { directoryPickerBackend: 'browse' },
      bootHasPlugin: false,
      dialogOpened: true,
      dialog: { dialogPresent: true, rootListPresent: true, noteText: '', rowCount: 2 },
    })
    expect(acceptedForgery.forgedDenied).toBe(false)
    expect(acceptedForgery.applicationViewOk).toBe(false)
    expect(acceptedForgery.noSessionSafe).toBe(false)
  })

  it('blocks preflight on wrong case platform, wrong version lane and missing alpha4 app', async () => {
    const root = scratch('cert-desktop-preflight-cases-')
    const artifact = pluginArtifact(root)
    const wrongPlatformCase = process.platform === 'linux' ? 'ACC-HOST-013' : 'ACC-HOST-012'
    const platformBlocked = await desktopPreflight({
      target: desktopTarget(),
      mode: 'native',
      backend: (desktopTarget().backends as string[])[0],
      caseId: wrongPlatformCase,
      artifactName: artifact.name,
      artifact,
      env: { ...process.env, DSH_CERT_DESKTOP_APP: undefined },
    })
    expect(platformBlocked.ok).toBe(false)
    expect(platformBlocked.reasons.join('\n')).toMatch(/runs only on/u)

    const rc5ForAlpha = await desktopPreflight({
      target: desktopTarget(),
      mode: 'native',
      backend: (desktopTarget().backends as string[])[0],
      caseId: 'ACC-HOST-025',
      artifactName: artifact.name,
      artifact,
      env: { ...process.env, DSH_CERT_DESKTOP_APP: undefined },
    })
    expect(rc5ForAlpha.ok).toBe(false)
    expect(rc5ForAlpha.reasons.join('\n')).toMatch(/runs only on exact version 0\.2\.3-alpha\.4/u)

    const alpha4App = fakeDesktopApp(root, { platform: process.platform, version: DESKTOP_ALPHA4_VERSION })
    const alphaTarget = desktopTarget(process.platform, DESKTOP_ALPHA4_VERSION)
    const alphaPreflight = await desktopPreflight({
      target: alphaTarget,
      mode: 'native',
      backend: (alphaTarget.backends as string[])[0],
      caseId: 'ACC-HOST-025',
      artifactName: artifact.name,
      artifact,
      env: { ...process.env, DSH_CERT_DESKTOP_APP: alpha4App },
    })
    if (process.platform === 'darwin' || process.platform === 'win32') {
      expect(alphaPreflight.ok).toBe(true)
      expect(alphaPreflight.details.appPath).toBe(alpha4App)
    } else {
      expect(alphaPreflight.ok).toBe(false)
      expect(alphaPreflight.reasons.join('\n')).toMatch(/runs only on darwin\/win32/u)
    }

    const wrongVersionApp = fakeDesktopApp(root, { platform: process.platform, version: DESKTOP_RC5_VERSION })
    const alphaWithRc5App = await desktopPreflight({
      target: alphaTarget,
      mode: 'native',
      backend: (alphaTarget.backends as string[])[0],
      caseId: 'ACC-HOST-025',
      artifactName: artifact.name,
      artifact,
      env: { ...process.env, DSH_CERT_DESKTOP_APP: wrongVersionApp },
    })
    if (process.platform === 'darwin' || process.platform === 'win32') {
      expect(alphaWithRc5App.ok).toBe(false)
      expect(alphaWithRc5App.reasons.join('\n')).toMatch(/does not match target 0\.2\.3-alpha\.4|expected 0\.2\.3-alpha\.4/u)
    } else {
      expect(alphaWithRc5App.ok).toBe(false)
    }
  })

  it('inspectDesktopApp enforces the exact alpha4 app/runtime version and rejects rc5 inference', async () => {
    const root = scratch('cert-desktop-inspect-alpha4-')
    const app = fakeDesktopApp(root, { platform: 'darwin', version: DESKTOP_ALPHA4_VERSION })
    const toolDir = join(root, 'fake-tools')
    mkdirSync(toolDir, { recursive: true })
    writeFileSync(join(toolDir, 'plutil'), '#!/bin/sh\nexit 0\n')
    writeFileSync(join(toolDir, 'ps'), '#!/bin/sh\nexit 0\n')
    const env = { ...process.env, PATH: toolDir }
    const plist = {
      CFBundleShortVersionString: DESKTOP_ALPHA4_VERSION,
      CFBundleExecutable: 'Fake',
      CFBundleIdentifier: 'com.example.dsh-cert-fake',
    }
    const accepted = await inspectDesktopApp({
      appPath: app,
      platform: 'darwin',
      targetVersion: DESKTOP_ALPHA4_VERSION,
      env,
      runPlutil: async (_plistPath: string, key: string) => ({ ok: true, output: plist[key as keyof typeof plist] }),
    })
    expect(accepted.ok).toBe(true)
    expect(accepted.details.appVersion).toBe(DESKTOP_ALPHA4_VERSION)
    expect(accepted.details.runtimeIdentityFiles.every(item => item.version === DESKTOP_ALPHA4_VERSION)).toBe(true)

    const rejected = await inspectDesktopApp({
      appPath: app,
      platform: 'darwin',
      targetVersion: DESKTOP_RC5_VERSION,
      env,
      runPlutil: async (_plistPath: string, key: string) => ({ ok: true, output: plist[key as keyof typeof plist] }),
    })
    expect(rejected.ok).toBe(false)
    expect(rejected.reasons.join('\n')).toMatch(/does not match target 0\.2\.2-rc\.5/u)
  })

  it('propagates redacted driver events through blocked and passing summaries', () => {
    const allow = { id: 'a', kind: 'allow', assertion: 'x', expected: 'y', actual: 'y', result: 'pass' }
    const deny = {
      id: 'd', kind: 'deny', assertion: 'x', expected: 'y', actual: 'y', result: 'pass',
      denialCode: 'code', zeroSideEffect: true,
    }
    const events = [event('desktop-driver', 'probe', 'secret output stays redacted', 'observed', 'pass', 'Bearer abcdef.ghi-jkl')]
    expect(events[0].output).toBe('[REDACTED]')
    const blocked = summarizeDriverChecks({ checks: [allow, deny], observation: 'x', events, baseStatus: 'blocked' })
    expect(blocked.status).toBe('blocked')
    expect(blocked.checks.every(item => item.result === 'not-run')).toBe(true)
    expect(blocked.events).toEqual(events)
    const missingProof = summarizeDriverChecks({ checks: [allow], observation: 'x', events })
    expect(missingProof.status).toBe('blocked')
    expect(missingProof.events).toEqual(events)
    const passed = summarizeDriverChecks({ checks: [allow, deny], observation: 'x', events })
    expect(passed.status).toBe('pass')
    expect(passed.checks.map(item => item.result)).toEqual(['pass', 'pass'])
    expect(passed.events).toEqual(events)
  })

  it('includes observed events on a preflight-blocked run result', async () => {
    const root = scratch('cert-desktop-events-')
    const artifact = pluginArtifact(root)
    const result = await desktopRunCase({
      root,
      target: desktopTarget(),
      artifactName: artifact.name,
      artifact,
      version: DESKTOP_RC5_VERSION,
      mode: 'native',
      caseId: 'ACC-HOST-001',
      backend: (desktopTarget().backends as string[])[0],
      scratchRoot: join(root, 'scratch'),
      env: process.env,
      runtime: { ok: false, reasons: ['missing real desktop app'] },
    })
    expect(result.status).toBe('blocked')
    expect(Array.isArray(result.events)).toBe(true)
    expect(result.events.some((item: { kind?: string }) => item.kind === 'preflight')).toBe(true)
  })

  it('recognizes the real Desktop preload directory-picker bridge without inventing one', () => {
    const real = evaluateNativeObservation({
      selectors: { '.mrfw-trigger': true },
      buttons: [],
      bridge: { __DSH_DIRECTORY_PICKER__: ['pick'], dshDesktop: ['protocolVersion', 'fileActions'] },
    })
    expect(real).toMatchObject({
      panelObserved: true,
      directoryPicker: true,
      bridgeExposed: true,
      pickerBridgeGlobals: ['__DSH_DIRECTORY_PICKER__'],
    })
    const nestedSave = evaluateNativeObservation({
      selectors: { '.mrfw-trigger': true },
      buttons: [],
      bridge: { dshDesktop: ['protocolVersion', 'fileActions', 'fileActions.save', 'fileActions.readClipboardImage'] },
    })
    expect(nestedSave).toMatchObject({ nativeSave: true, bridgeExposed: true })
    const unrelated = evaluateNativeObservation({
      selectors: { '.mrfw-trigger': true },
      buttons: [],
      bridge: { somethingElse: ['pick'] },
    })
    expect(unrelated.directoryPicker).toBe(false)
    const emptyPicker = evaluateNativeObservation({
      selectors: { '.mrfw-trigger': true },
      buttons: [],
      bridge: { __DSH_DIRECTORY_PICKER__: [] },
    })
    expect(emptyPicker.directoryPicker).toBe(false)
  })
})

describe('Desktop installer download handoff', () => {
  function transfer(output: Writable) {
    const response = Object.assign(new PassThrough(), { statusCode: 200, headers: {} })
    const pending = defaultDownload({
      url: 'https://example.test/setup.exe', destination: 'isolated', plan: { bytes: 3 },
    }, {
      get(_url: URL, _options: unknown, receive: (stream: PassThrough) => void) {
        receive(response)
        return new EventEmitter()
      },
      open: () => output,
    })
    return { response, pending }
  }

  it('does not publish an executable until its write handle closes', async () => {
    const close = Promise.withResolvers<void>()
    const output = new Writable({
      write(_chunk, _encoding, next) { next() },
      destroy(error, next) { void close.promise.then(() => next(error)) },
    })
    const finished = once(output, 'finish')
    const { response, pending } = transfer(output)
    let published = false
    const result = pending.then(value => { published = true; return value })
    response.end('abc')
    await finished
    await new Promise(resolve => setImmediate(resolve))
    try {
      expect(output.closed).toBe(false)
      expect(published).toBe(false)
    } finally {
      close.resolve()
    }
    await expect(result).resolves.toEqual({ bytes: 3, sha256: createHash('sha256').update('abc').digest('hex') })
    expect(output.closed).toBe(true)
  })

  it('rejects premature close even after receiving the requested byte count', async () => {
    const output = new Writable({ write(_chunk, _encoding, next) { next() } })
    const { response, pending } = transfer(output)
    response.write('abc')
    output.destroy()
    await expect(pending).rejects.toThrow('closed before transfer completed')
    expect(response.destroyed).toBe(true)
  })

  it('rejects errors reported while closing a finished download', async () => {
    const output = new Writable({
      write(_chunk, _encoding, next) { next() },
      destroy(_error, next) { next(new Error('close failed')) },
    })
    const { response, pending } = transfer(output)
    response.end('abc')
    await expect(pending).rejects.toThrow('close failed')
  })
})

describe('Desktop provisioning helper and launch readiness', () => {
  it('parses provisioning flags, env fallbacks and rejects invalid options', () => {
    const root = scratch('cert-desktop-provision-parse-')
    const dest = join(root, 'dest')
    const sha = 'A'.repeat(64)
    const parsed = parseProvisionArgs([
      '--platform', 'win32',
      '--arch=x64',
      '--dest', dest,
      '--sha256', sha,
      '--url', 'https://example.test/setup.exe',
      '--mode', 'extract',
      '--check-only',
      '--env-file', join(root, 'env'),
      '--json',
    ], {})
    expect(parsed).toMatchObject({
      platform: 'win32',
      arch: 'x64',
      dest,
      sha256: sha,
      url: 'https://example.test/setup.exe',
      mode: 'extract',
      checkOnly: true,
      envFile: join(root, 'env'),
      json: true,
      help: false,
    })
    expect(parseProvisionArgs(['--help'], {})).toMatchObject({ help: true })
    expect(parseProvisionArgs(['--check-only'], {
      DSH_CERT_DESKTOP_DEST: dest,
      DSH_CERT_DESKTOP_SHA256: 'b'.repeat(64),
      DSH_CERT_DESKTOP_ARCHIVE: join(root, 'local.zip'),
      DSH_CERT_DESKTOP_PLATFORM: 'darwin',
      DSH_CERT_DESKTOP_ARCH: 'arm64',
    })).toMatchObject({
      platform: 'darwin',
      arch: 'arm64',
      dest,
      sha256: 'b'.repeat(64),
      archive: join(root, 'local.zip'),
      checkOnly: true,
    })
    expect(() => parseProvisionArgs(['--unknown'], {})).toThrow(/unknown option/u)
    expect(() => parseProvisionArgs(['--dest'], {})).toThrow(/missing value for --dest/u)
    expect(() => parseProvisionArgs(['--url', 'https://example.test/a.zip', '--archive', join(root, 'a.zip')], {})).toThrow(/mutually exclusive/u)
    expect(() => parseProvisionArgs(['--mode', 'other'], {})).toThrow(/unsupported --mode/u)
  })

  it('resolves official rc.5 URLs, paths and rejects Linux or unverified inputs', () => {
    const root = scratch('cert-desktop-provision-resolve-')
    const sha = 'a'.repeat(64)
    const darwinDest = join(root, 'darwin')
    const darwin = resolveArtifact({ platform: 'darwin', arch: 'arm64', dest: darwinDest, sha256: sha })
    expect(darwin.ok).toBe(true)
    expect(PROVISION_DESKTOP_VERSION).toBe(DESKTOP_RC5_VERSION)
    expect(UPSTREAM_SUPPORTED_TARGETS).toEqual(['darwin-arm64', 'darwin-x64', 'win32-x64'])
    expect(darwin.plan).toMatchObject({
      targetKey: 'darwin-arm64',
      kind: 'zip',
      mode: 'extract',
      url: PROVISIONED_DESKTOP_ARTIFACTS['darwin-arm64'].url,
      bytes: 362851939,
      expectedSha256: sha,
      archiveName: 'deepseek-harness-0.2.2-rc.5-mac-arm64.zip',
      archivePath: join(darwinDest, 'deepseek-harness-0.2.2-rc.5-mac-arm64.zip'),
      appRoot: join(darwinDest, 'app'),
      envName: 'DSH_CERT_DESKTOP_APP_DARWIN',
    })
    const winDest = join(root, 'win')
    const win = resolveArtifact({ platform: 'win32', arch: 'x64', dest: winDest, sha256: sha })
    expect(win.ok).toBe(true)
    expect(win.plan).toMatchObject({
      targetKey: 'win32-x64',
      kind: 'nsis',
      mode: 'install',
      url: PROVISIONED_DESKTOP_ARTIFACTS['win32-x64'].url,
      archiveName: 'deepseek-harness-0.2.2-rc.5-win-x64.exe',
      archivePath: join(winDest, 'deepseek-harness-0.2.2-rc.5-win-x64.exe'),
      appRoot: join(winDest, 'app'),
      envName: 'DSH_CERT_DESKTOP_APP_WIN32',
    })
    const extractMode = resolveArtifact({ platform: 'win32', arch: 'x64', dest: winDest, sha256: sha, mode: 'extract' })
    expect(extractMode.ok).toBe(true)
    expect(extractMode.plan.mode).toBe('extract')
    const overridden = resolveArtifact({
      platform: 'darwin',
      arch: 'x64',
      dest: join(root, 'mac-x64'),
      sha256: sha,
      url: 'https://example.test/mac-x64.zip',
    })
    expect(overridden.ok).toBe(true)
    expect(overridden.plan).toMatchObject({
      targetKey: 'darwin-x64',
      url: 'https://example.test/mac-x64.zip',
      archiveName: 'mac-x64.zip',
      bytes: undefined,
    })
    const noUrl = resolveArtifact({ platform: 'darwin', arch: 'x64', sha256: sha })
    expect(noUrl.ok).toBe(false)
    expect(noUrl.reasons.join('\n')).toMatch(/no verified official .* artifact URL/u)
    const localArchive = join(root, 'local.zip')
    writeFileSync(localArchive, 'local')
    const local = resolveArtifact({ platform: 'darwin', arch: 'arm64', dest: join(root, 'local'), archive: localArchive, sha256: sha })
    expect(local.ok).toBe(true)
    expect(local.plan).toMatchObject({
      archiveProvided: true,
      archivePath: localArchive,
      archiveName: 'local.zip',
      url: null,
      bytes: undefined,
    })
    const linux = resolveArtifact({ platform: 'linux', arch: 'x64', dest: join(root, 'linux'), sha256: sha })
    expect(linux.ok).toBe(false)
    expect(linux.code).toBe('ERR_UNSUPPORTED_PLATFORM')
    expect(linux.reasons.join('\n')).toMatch(/unsupported platform linux/u)
    expect(linux.reasons.join('\n')).toMatch(/mac-arm64, mac-x64 and win-x64/u)
    expect(linux.reasons.join('\n')).toMatch(/no official Linux artifact/u)
    const wrongArch = resolveArtifact({ platform: 'win32', arch: 'arm64', sha256: sha })
    expect(wrongArch.ok).toBe(false)
    expect(wrongArch.reasons.join('\n')).toMatch(/win32-arm64/u)
    const badSha = resolveArtifact({ platform: 'win32', arch: 'x64', sha256: 'not-a-digest' })
    expect(badSha.ok).toBe(false)
    expect(badSha.reasons.join('\n')).toMatch(/SHA-256/u)
    const insecure = resolveArtifact({ platform: 'win32', arch: 'x64', sha256: sha, url: 'http://example.test/setup.exe' })
    expect(insecure.ok).toBe(false)
    expect(insecure.reasons.join('\n')).toMatch(/must use https/u)
  })

  it('downloads, verifies and unpacks a macOS artifact without network access', async () => {
    const root = scratch('cert-desktop-provision-mac-')
    const bytes = Buffer.from('fake-mac-desktop-archive')
    const expected = createHash('sha256').update(bytes).digest('hex')
    const dest = join(root, 'provision')
    const calls: { download?: string; extract?: string; destination?: string } = {}
    const result = await installDesktop({
      platform: 'darwin',
      arch: 'arm64',
      dest,
      url: 'https://example.test/desktop-mac.zip',
      sha256: expected,
    }, {
      download: async ({ url, destination }: { url: string; destination: string }) => {
        calls.download = url
        writeFileSync(destination, bytes)
      },
      extract: async ({ archive, destination }: { archive: string; destination: string }) => {
        calls.extract = archive
        calls.destination = destination
        const app = join(destination, 'DeepSeek Harness.app')
        mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
        writeFileSync(join(app, 'Contents/Info.plist'), plistXml(DESKTOP_RC5_VERSION))
      },
    })
    expect(result.ok).toBe(true)
    expect(result.status).toBe('installed')
    expect(calls.download).toBe('https://example.test/desktop-mac.zip')
    expect(calls.extract).toBe(join(dest, 'desktop-mac.zip'))
    expect(calls.destination).toBe(join(dest, 'app'))
    expect(result.archive).toMatchObject({
      path: join(dest, 'desktop-mac.zip'),
      sha256: expected,
      bytes: bytes.length,
      reused: false,
    })
    expect(result.appRoot).toBe(join(dest, 'app', 'DeepSeek Harness.app'))
    expect(result.envName).toBe('DSH_CERT_DESKTOP_APP_DARWIN')
    expect(result.env).toEqual({ DSH_CERT_DESKTOP_APP_DARWIN: result.appRoot })
    expect(await sha256File(result.archive.path)).toMatchObject({ sha256: expected, bytes: bytes.length })

    const reusedCalls: string[] = []
    const reused = await installDesktop({
      platform: 'darwin',
      arch: 'arm64',
      dest,
      url: 'https://example.test/desktop-mac.zip',
      sha256: expected,
    }, {
      download: async () => { reusedCalls.push('download') },
      extract: async ({ destination }: { destination: string }) => {
        reusedCalls.push('extract')
        mkdirSync(join(destination, 'Reused.app'), { recursive: true })
      },
    })
    expect(reused.ok).toBe(true)
    expect(reused.archive.reused).toBe(true)
    expect(reusedCalls).toEqual(['extract'])
  })

  it('supports check-only, local archives, Windows install discovery and fails closed', async () => {
    const root = scratch('cert-desktop-provision-fail-')
    const bytes = Buffer.from('fake-nsis-installer')
    const sha = createHash('sha256').update(bytes).digest('hex')
    const dest = join(root, 'check')
    let calls = 0
    const checkOnly = await installDesktop({
      platform: 'win32',
      arch: 'x64',
      dest,
      url: 'https://example.test/setup.exe',
      sha256: sha,
      checkOnly: true,
    }, {
      download: async () => { calls += 1 },
      extract: async () => { calls += 1 },
      install: async () => { calls += 1 },
    })
    expect(checkOnly).toMatchObject({ ok: true, status: 'check-only', envName: 'DSH_CERT_DESKTOP_APP_WIN32' })
    expect(calls).toBe(0)
    const pinned = await installDesktop({
      platform: 'win32',
      arch: 'x64',
      dest,
      url: 'https://example.test/setup.exe',
      checkOnly: true,
    })
    expect(pinned.ok).toBe(true)
    expect(pinned.plan.expectedSha256).toBe('6482e4cab56c389c9dfa643a8e1dbc8c051d8e73944c6fca4a649234de4a5a2d')
    expect(calls).toBe(0)

    const badDest = join(root, 'bad-sha')
    let extractCalls = 0
    const bad = await installDesktop({
      platform: 'darwin',
      arch: 'arm64',
      dest: badDest,
      url: 'https://example.test/desktop-mac.zip',
      sha256: '0'.repeat(64),
    }, {
      download: async ({ destination }: { destination: string }) => { writeFileSync(destination, bytes) },
      extract: async () => { extractCalls += 1 },
    })
    expect(bad.ok).toBe(false)
    expect(bad.phase).toBe('verify')
    expect(bad.reasons.join('\n')).toMatch(/sha256/u)
    expect(extractCalls).toBe(0)
    expect(existsSync(join(badDest, 'app'))).toBe(false)
    expect(existsSync(join(badDest, 'desktop-mac.zip.part'))).toBe(false)

    const winDest = join(root, 'win')
    const win = await installDesktop({
      platform: 'win32',
      arch: 'x64',
      dest: winDest,
      url: 'https://example.test/setup.exe',
      sha256: sha,
    }, {
      download: async ({ destination }: { destination: string }) => { writeFileSync(destination, bytes) },
      install: async ({ destination }: { destination: string }) => {
        const nested = join(destination, 'DeepSeek Harness')
        mkdirSync(join(nested, 'resources/runtime/cli/bin'), { recursive: true })
        writeFileSync(join(nested, 'DeepSeek Harness.exe'), '')
        writeFileSync(join(nested, 'resources/runtime/cli/bin/dsh.cmd'), '@echo off\n')
        writeFileSync(
          join(nested, 'resources/runtime/cli/package.json'),
          JSON.stringify({ name: '@deepseek-ai/dsh', version: DESKTOP_RC5_VERSION }),
        )
      },
    })
    expect(win.ok).toBe(true)
    expect(win.appRoot).toBe(join(winDest, 'app', 'DeepSeek Harness'))
    expect(win.envName).toBe('DSH_CERT_DESKTOP_APP_WIN32')
    expect(win.envValue).toBe(win.appRoot)

    const localRoot = scratch('cert-desktop-provision-local-')
    const localArchive = join(localRoot, 'provided.zip')
    writeFileSync(localArchive, bytes)
    let downloadCalls = 0
    const local = await installDesktop({
      platform: 'darwin',
      arch: 'arm64',
      dest: join(localRoot, 'dest'),
      archive: localArchive,
      sha256: sha,
    }, {
      download: async () => { downloadCalls += 1 },
      extract: async ({ destination }: { destination: string }) => {
        mkdirSync(join(destination, 'Local.app'), { recursive: true })
      },
    })
    expect(local.ok).toBe(true)
    expect(downloadCalls).toBe(0)
    expect(local.archive.path).toBe(localArchive)

    const failDest = join(root, 'extract-fail')
    const failed = await installDesktop({
      platform: 'darwin',
      arch: 'arm64',
      dest: failDest,
      url: 'https://example.test/desktop-mac.zip',
      sha256: sha,
    }, {
      download: async ({ destination }: { destination: string }) => { writeFileSync(destination, bytes) },
      extract: async () => { throw new Error('boom') },
    })
    expect(failed.ok).toBe(false)
    expect(failed.phase).toBe('extract')
    expect(failed.reasons.join('\n')).toMatch(/extraction failed: boom/u)

    const emptyDest = join(root, 'empty-extract')
    const missingApp = await installDesktop({
      platform: 'darwin',
      arch: 'arm64',
      dest: emptyDest,
      url: 'https://example.test/desktop-mac.zip',
      sha256: sha,
    }, {
      download: async ({ destination }: { destination: string }) => { writeFileSync(destination, bytes) },
      extract: async () => {},
      maxWaitMs: 0,
    })
    expect(missingApp.ok).toBe(false)
    expect(missingApp.phase).toBe('discover')
    expect(missingApp.reasons.join('\n')).toMatch(/no macOS \.app bundle/u)
    expect(discoverProvisionedAppRoot(join(emptyDest, 'app'), 'darwin').ok).toBe(false)
  })

  it('discovers provisioned macOS and Windows app layouts while keeping version checks strict', async () => {
    const root = scratch('cert-desktop-provision-discovery-')
    const macRoot = join(root, 'mac-unpack')
    mkdirSync(macRoot, { recursive: true })
    const macApp = fakeDesktopApp(macRoot, { platform: 'darwin', version: DESKTOP_RC5_VERSION })
    const toolDir = provisioningToolDirectory(root)
    const plist = {
      CFBundleShortVersionString: DESKTOP_RC5_VERSION,
      CFBundleExecutable: 'Fake',
      CFBundleIdentifier: 'com.example.dsh-cert-fake',
    }
    const runPlutil = async (_plistPath: string, key: string) => ({ ok: true, output: plist[key as keyof typeof plist] })
    const fromMacParent = await inspectDesktopApp({
      appPath: macRoot,
      platform: 'darwin',
      targetVersion: DESKTOP_RC5_VERSION,
      env: { PATH: toolDir },
      runPlutil,
    })
    expect(fromMacParent.ok).toBe(true)
    expect(fromMacParent.details.appPath).toBe(macRoot)
    expect(fromMacParent.details.appRoot).toBe(macApp)
    expect(fromMacParent.details.appVersion).toBe(DESKTOP_RC5_VERSION)
    expect(fromMacParent.details.executable).toBe(join(macApp, 'Contents/MacOS/Fake'))
    expect(fromMacParent.details.cliPath).toBe(join(macApp, 'Contents/Resources/runtime/cli/bin/dsh'))

    const fromMacExecutable = await inspectDesktopApp({
      appPath: join(macApp, 'Contents/MacOS/Fake'),
      platform: 'darwin',
      targetVersion: DESKTOP_RC5_VERSION,
      env: { PATH: toolDir },
      runPlutil,
    })
    expect(fromMacExecutable.ok).toBe(true)
    expect(fromMacExecutable.details.appRoot).toBe(macApp)
    expect(fromMacExecutable.details.appVersion).toBe(DESKTOP_RC5_VERSION)

    const wrongMacRoot = scratch('cert-desktop-provision-discovery-wrong-')
    const wrongMacApp = fakeDesktopApp(wrongMacRoot, { platform: 'darwin', version: '0.9.9' })
    const wrongFromExecutable = await inspectDesktopApp({
      appPath: join(wrongMacApp, 'Contents/MacOS/Fake'),
      platform: 'darwin',
      targetVersion: DESKTOP_RC5_VERSION,
      env: { PATH: toolDir },
      runPlutil: async (_plistPath: string, key: string) => {
        if (key === 'CFBundleShortVersionString') return { ok: true, output: '0.9.9' }
        return runPlutil(_plistPath, key)
      },
    })
    expect(wrongFromExecutable.ok).toBe(false)
    expect(wrongFromExecutable.reasons.join('\n')).toMatch(/does not match target 0\.2\.2-rc\.5/u)

    const winFixture = fakeWindowsProvisionedApp(root, { nested: true })
    const winEnv = { PATH: toolDir, PATHEXT: '.EXE;.CMD;.BAT;.COM' }
    const fromWinInstallRoot = await inspectDesktopApp({
      appPath: winFixture.installRoot,
      platform: 'win32',
      targetVersion: DESKTOP_RC5_VERSION,
      env: winEnv,
    })
    expect(fromWinInstallRoot.ok).toBe(true)
    expect(fromWinInstallRoot.details.appPath).toBe(winFixture.installRoot)
    expect(fromWinInstallRoot.details.appRoot).toBe(winFixture.appRoot)
    expect(fromWinInstallRoot.details.executable).toBe(winFixture.executable)
    expect(fromWinInstallRoot.details.cliPath).toBe(winFixture.cliPath)
    const fromWinExecutable = await inspectDesktopApp({
      appPath: winFixture.executable,
      platform: 'win32',
      targetVersion: DESKTOP_RC5_VERSION,
      env: winEnv,
    })
    expect(fromWinExecutable.ok).toBe(true)
    expect(fromWinExecutable.details.executable).toBe(winFixture.executable)
    expect(fromWinExecutable.details.cliPath).toBe(winFixture.cliPath)
    const legacyRoot = scratch('cert-desktop-provision-discovery-win-legacy-')
    const legacyFixture = fakeWindowsProvisionedApp(legacyRoot, { nested: false, executable: 'dsh-electron.exe' })
    const legacy = await inspectDesktopApp({
      appPath: legacyFixture.appRoot,
      platform: 'win32',
      targetVersion: DESKTOP_RC5_VERSION,
      env: winEnv,
    })
    expect(legacy.ok).toBe(true)
    expect(legacy.details.executable).toBe(legacyFixture.executable)
  })

  it('resolves Linux headless launch preflight and keeps --no-sandbox opt-in only', () => {
    const root = scratch('cert-desktop-linux-hooks-')
    const bin = join(root, 'bin')
    mkdirSync(bin, { recursive: true })
    for (const tool of ['lsof', 'xvfb-run']) {
      const path = join(bin, tool)
      writeFileSync(path, '#!/bin/sh\nexit 0\n')
      chmodSync(path, 0o755)
    }
    const display = resolveDesktopLaunch({
      executable: '/opt/dsh/desktop',
      args: ['--remote-debugging-port=9222'],
      env: { PATH: bin, DISPLAY: ':99' },
      platform: 'linux',
    })
    expect(display).toMatchObject({
      ok: true,
      command: '/opt/dsh/desktop',
      args: ['--remote-debugging-port=9222'],
      linux: { mode: 'display', display: ':99', xvfbRun: null },
    })
    const headless = resolveDesktopLaunch({
      executable: '/opt/dsh/desktop',
      args: ['--remote-debugging-port=9222'],
      env: { PATH: bin },
      platform: 'linux',
    })
    expect(headless.ok).toBe(true)
    expect(headless.command).toBe(join(bin, 'xvfb-run'))
    expect(headless.args).toEqual(['-a', '/opt/dsh/desktop', '--remote-debugging-port=9222'])
    expect(headless.linux).toMatchObject({ mode: 'xvfb-run', display: null, xvfbRun: join(bin, 'xvfb-run') })

    const bareBin = join(root, 'bare-bin')
    mkdirSync(bareBin, { recursive: true })
    const missing = resolveDesktopLaunch({
      executable: '/opt/dsh/desktop',
      env: { PATH: bareBin, DISPLAY: '   ' },
      platform: 'linux',
    })
    expect(missing.ok).toBe(false)
    expect(missing.reasons.join('\n')).toMatch(/DISPLAY or xvfb-run/u)

    const preflight = evaluateLinuxDesktopPreflight({ env: { PATH: bin } })
    expect(preflight.ok).toBe(true)
    expect(preflight.details).toMatchObject({
      platform: 'linux',
      lsof: join(bin, 'lsof'),
      xvfbRun: join(bin, 'xvfb-run'),
      launchMode: 'xvfb-run',
    })
    const noLsof = evaluateLinuxDesktopPreflight({ env: { PATH: bareBin, DISPLAY: ':99' } })
    expect(noLsof.ok).toBe(false)
    expect(noLsof.reasons.join('\n')).toMatch(/lsof is missing/u)
    const onlyLsof = join(root, 'only-lsof')
    mkdirSync(onlyLsof, { recursive: true })
    writeFileSync(join(onlyLsof, 'lsof'), '')
    const noDisplay = evaluateLinuxDesktopPreflight({ env: { PATH: onlyLsof } })
    expect(noDisplay.ok).toBe(false)
    expect(noDisplay.reasons.join('\n')).toMatch(/DISPLAY or xvfb-run/u)

    const userDataDir = join(root, 'user-data')
    const defaultArgs = desktopAppArgs({ port: 9222, userDataDir, env: {} })
    expect(defaultArgs).toEqual([
      '--remote-debugging-port=9222',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
    ])
    expect(defaultArgs).not.toContain('--no-sandbox')
    const optInArgs = desktopAppArgs({ port: 9222, userDataDir, env: { DSH_CERT_DESKTOP_NO_SANDBOX: '1' } })
    expect(optInArgs.filter(arg => arg === '--no-sandbox')).toHaveLength(1)
    expect(desktopAppArgs({ port: 9222, userDataDir, env: { DSH_CERT_DESKTOP_NO_SANDBOX: 'true' } })).not.toContain('--no-sandbox')
    expect(sandboxDisabledByOptIn({ DSH_CERT_DESKTOP_NO_SANDBOX: '1' })).toBe(true)
    expect(sandboxDisabledByOptIn({})).toBe(false)
  })
})

describe('Desktop Desired Mode probe', () => {
  async function probe(labels: string[], stale = false, disabled = false, rollback = false) {
    let elapsed = 0
    let clicks = 0
    let changes = 0
    const visible = () => [{}]
    const button = (name: string) => ({
      textContent: name, getAttribute: () => null, getClientRects: visible, click: () => { clicks++ },
    })
    class Field {
      value = 'native'
      isConnected = true
      getClientRects = visible
      dispatchEvent() { changes++ }
    }
    const field = new Field()
    const prompt = { textContent: labels[2] + ' Enhanced', getClientRects: visible, querySelector: () => ({ textContent: labels[2], getAttribute: () => null }), querySelectorAll: () => [] }
    const document = {
      querySelector: (selector: string) => selector.includes('select') && clicks === 2 && !disabled && elapsed > 1800 ? field : null,
      querySelectorAll: (selector: string) => {
        if (selector === '[role="dialog"]') return stale || (changes && elapsed > 3200) ? [prompt] : []
        if (clicks === 0) return [button(labels[0]!)]
        return elapsed > 1000 ? [button(labels[1]!)] : []
      },
    }
    const result = await probeRendererEnhancedPrompt({
      evaluate: (expression: string) => runInNewContext(expression, {
        document, HTMLSelectElement: Field, Event,
        performance: { now: () => elapsed },
        setTimeout: (resolve: () => void, ms: number) => { elapsed += ms; if (rollback && changes && ms === 200) field.value = 'native'; resolve() },
      }),
    })
    return { result, clicks, changes, elapsed }
  }

  it.each([
    ['Plugins', 'View Multi-root workspace', 'Restart required'],
    ['插件', '查看 多根工作区', '需要重启'],
  ])('waits for a late %s card and prompts exactly once', async (...labels) => {
    const observed = await probe(labels)
    expect(observed).toMatchObject({ result: { observed: true, before: 'native', after: 'enhanced' }, clicks: 2, changes: 1 })
    expect(observed.elapsed).toBeLessThan(5000)
  })

  it('rejects an old prompt, a disabled field and an unrelated plugin', async () => {
    const labels = ['Plugins', 'View Multi-root workspace', 'Restart required']
    expect((await probe(labels, false, false, true)).result.observed).toBe(false)
    expect((await probe([...labels.slice(0, 2), 'DSH Host restart required'])).result.observed).toBe(false)
    for (const test of [probe(labels, true), probe(labels, false, true), probe(['Plugins', 'View Multi-root workspace copy'])]) {
      expect(await test).toMatchObject({ result: { observed: false }, changes: 0 })
    }
  })
})
