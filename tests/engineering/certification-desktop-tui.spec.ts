import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, release, type as osType } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HOST as DESKTOP_HOST,
  SUPPORTED_CASES as DESKTOP_CASES,
  desktopListeningPorts,
  evaluateNativeObservation,
  evaluateSingleInstance,
  inspectDesktopApp,
  parseCdpEndpoint,
  preflight as desktopPreflight,
  runCase as desktopRunCase,
  summarizeDriverChecks,
} from '../../scripts/lib/certification-drivers/desktop.mjs'
import {
  HOST as TUI_HOST,
  SUPPORTED_CASES as TUI_CASES,
  TUI_PACKAGE_NAME,
  TUI_SOURCE_MAPPING,
  TUI_SOURCE_PIN,
  TUI_VERSION,
  measureTuiBackend,
  classifyTuiTranscript,
  decodePtyBridgeLine,
  renderTerminalScreen,
  startPtySession,
  inspectTuiTarball,
  parsePtyBridgeLine,
  preflight as tuiPreflight,
  redactSensitive,
  runCase as tuiRunCase,
  stripAnsi,
  summarizeTuiChecks,
} from '../../scripts/lib/certification-drivers/tui.mjs'
import {
  TUI_NPM_INTEGRITY_SHA512,
  TUI_RELEASE_COMMIT,
  TUI_RELEASE_REF,
  verifyTuiProvenance,
} from '../../scripts/lib/tui-provenance.mjs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

const TARGET_VERSION = '0.2.2-rc.5'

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

function makeTuiTarball(root: string, options: { name?: string; version?: string; entry?: boolean } = {}): string {
  const file = join(root, 'dsh-tui.tgz')
  const files: Record<string, string> = {
    'package/package.json': JSON.stringify({
      name: options.name ?? TUI_PACKAGE_NAME,
      version: options.version ?? TUI_VERSION,
      bin: { 'dsh-tui': 'bin/dsh-tui.js' },
    }),
  }
  if (options.entry !== false) files['package/bin/dsh-tui.js'] = 'console.log("tui")\n'
  writeFileSync(file, makeTarGz(files))
  return file
}

function fileDigests(path: string): { sha256: string; integrity: string; bytes: number } {
  const bytes = readFileSync(path)
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    bytes: bytes.length,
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

function fakeDesktopApp(root: string, options: { platform?: string; version?: string; runtimeVersion?: string; includeRuntimeIdentity?: boolean } = {}): string {
  const platform = options.platform ?? process.platform
  const version = options.version ?? TARGET_VERSION
  const runtimeVersion = options.runtimeVersion ?? version
  const includeRuntimeIdentity = options.includeRuntimeIdentity !== false
  if (platform === 'darwin') {
    const app = join(root, 'Fake.app')
    mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
    mkdirSync(join(app, 'Contents/Resources/runtime/cli/bin'), { recursive: true })
    writeFileSync(join(app, 'Contents/Info.plist'), plistXml(version))
    writeFileSync(join(app, 'Contents/MacOS/Fake'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(app, 'Contents/MacOS/Fake'), 0o755)
    writeFileSync(join(app, 'Contents/Resources/runtime/cli/bin/dsh'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(app, 'Contents/Resources/runtime/cli/bin/dsh'), 0o755)
    if (includeRuntimeIdentity) {
      writeFileSync(join(app, 'Contents/Resources/runtime/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: runtimeVersion }))
    }
    return app
  }
  const app = join(root, 'FakeApp')
  mkdirSync(join(app, 'resources/runtime/cli/bin'), { recursive: true })
  const executable = join(app, platform === 'win32' ? 'dsh-electron.exe' : 'dsh-electron')
  writeFileSync(executable, '#!/bin/sh\nexit 0\n')
  chmodSync(executable, 0o755)
  writeFileSync(join(app, 'resources/runtime/cli/bin', platform === 'win32' ? 'dsh.cmd' : 'dsh'), '@echo off\n')
  if (includeRuntimeIdentity) {
    writeFileSync(join(app, 'resources/runtime/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: runtimeVersion }))
  }
  return app
}

function fakeToolDirectory(root: string): string {
  const dir = join(root, 'bin')
  mkdirSync(dir, { recursive: true })
  for (const tool of ['plutil', 'ps', 'lsof']) {
    const path = join(dir, tool)
    writeFileSync(path, '#!/bin/sh\nexit 0\n')
    chmodSync(path, 0o755)
  }
  return dir
}

function desktopTarget(platform = process.platform): Record<string, unknown> {
  return {
    id: `CT-desktop-${platform}-rc5`,
    host: 'desktop',
    platform,
    dshVersion: `dsh-${TARGET_VERSION}`,
    artifact: 'dsh-electron',
    modes: ['native', 'enhanced'],
    backends: platform === 'linux'
      ? ['bwrap', 'landlock', 'sqlite-wal', 'flock', 'unix-socket']
      : platform === 'win32'
        ? ['windows-acl', 'windows-job', 'sqlite-wal', 'named-pipe']
        : ['seatbelt', 'sqlite-wal', 'flock', 'unix-socket'],
  }
}

function tuiTarget(platform = process.platform): Record<string, unknown> {
  return {
    id: `CT-tui-${platform}-0202`,
    host: 'tui',
    platform,
    dshVersion: 'tui-0.20.2',
    artifact: 'tui-npm',
    modes: ['native', 'enhanced'],
    backends: ['seatbelt', 'sqlite-wal', 'flock', 'unix-socket'],
  }
}

function pluginArtifact(root: string): Record<string, unknown> {
  const tarball = join(root, 'plugin.tgz')
  writeFileSync(tarball, makeTarGz({ 'package/package.json': JSON.stringify({ name: '@dsh-electron/dsh-plugin-multi-root-workspace', version: '0.1.26' }) }))
  return {
    name: '@dsh-electron/dsh-plugin-multi-root-workspace',
    version: '0.1.26',
    tarball,
    tarballSha256: createHash('sha256').update(readFileSync(tarball)).digest('hex'),
    bytes: readFileSync(tarball).length,
  }
}

describe('Desktop certification driver', () => {
  it('publishes the desktop host, supported cases and exact artifact contract', () => {
    expect(DESKTOP_HOST).toBe('desktop')
    expect(DESKTOP_CASES).toEqual([
      'ACC-HOST-002', 'ACC-HOST-004', 'ACC-HOST-006', 'ACC-HOST-011', 'ACC-HOST-012', 'ACC-HOST-013',
      'ACC-HOST-014', 'ACC-HOST-015', 'ACC-HOST-018', 'ACC-HOST-024', 'ACC-HOST-025',
      'ACC-PLAT-001', 'ACC-PLAT-002', 'ACC-PLAT-003', 'ACC-PLAT-004', 'ACC-PLAT-005', 'ACC-PLAT-006',
      'ACC-PLAT-007', 'ACC-PLAT-008', 'ACC-PLAT-009', 'ACC-PLAT-010', 'ACC-PLAT-011', 'ACC-PLAT-012',
    ])
  })

  it('parses a real CDP endpoint and rejects non-endpoint text', () => {
    const parsed = parseCdpEndpoint('DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc\n')
    expect(parsed).toMatchObject({ host: '127.0.0.1', port: 9222, httpUrl: 'http://127.0.0.1:9222' })
    expect(parseCdpEndpoint('starting app...')).toBeNull()
    expect(parseCdpEndpoint('DevTools listening on ws://127.0.0.1:0/devtools/browser/x')).toBeNull()
  })

  it('evaluates single-instance process, port and profile zero-side-effect behavior', () => {
    expect(evaluateSingleInstance({
      firstAlive: true,
      secondExited: true,
      secondExitCode: 0,
      descendantsBefore: [10, 11],
      descendantsAfter: [10, 11],
      portsBefore: [9222],
      portsAfter: [9222],
      profileDigestBefore: 'aaa',
      profileDigestAfter: 'aaa',
    })).toMatchObject({ ok: true, zeroSideEffect: true })

    expect(evaluateSingleInstance({
      firstAlive: true,
      secondExited: false,
      descendantsBefore: [10],
      descendantsAfter: [10, 12],
      portsBefore: [9222],
      portsAfter: [9222, 9333],
      profileDigestBefore: 'aaa',
      profileDigestAfter: 'bbb',
    })).toMatchObject({ ok: false, zeroSideEffect: false })

    expect(evaluateSingleInstance({
      firstAlive: false,
      secondExited: true,
      descendantsBefore: [10],
      descendantsAfter: [10],
      portsBefore: [],
      portsAfter: [],
    }).ok).toBe(false)
  })

  it('attributes listening endpoints to the Desktop processes and detached launch groups', () => {
    const pids = new Set([86085])
    const groups = new Set([91111])
    const lines = ['p86085', 'g86085', 'n127.0.0.1:9222', 'p41', 'g91111', 'n[::1]:9333', 'p42', 'n*:1234']
    expect(desktopListeningPorts(lines.join('\n'), pids, groups)).toEqual([9222, 9333])
    expect(desktopListeningPorts('p86085\r\nn:9222\r\n', pids, groups)).toEqual([9222])
    expect(() => desktopListeningPorts('p86085\nn*:86085', pids, groups)).toThrow('Invalid Desktop TCP')
  })

  it('reads exact Darwin bundle and runtime identity from a fake bundle layout', async () => {
    const root = scratch('cert-desktop-layout-')
    const app = fakeDesktopApp(root, { platform: 'darwin', version: TARGET_VERSION })
    const bin = fakeToolDirectory(root)
    const plist = {
      CFBundleShortVersionString: TARGET_VERSION,
      CFBundleExecutable: 'Fake',
      CFBundleIdentifier: 'com.example.dsh-cert-fake',
    }
    const result = await inspectDesktopApp({
      appPath: app,
      platform: 'darwin',
      targetVersion: `dsh-${TARGET_VERSION}`,
      env: { PATH: bin },
      runPlutil: async (_plistPath, key) => ({ ok: true, output: plist[key as keyof typeof plist] }),
    })
    expect(result.ok).toBe(true)
    expect(result.details.appVersion).toBe(TARGET_VERSION)
    expect(result.details.executable).toBe(join(app, 'Contents/MacOS/Fake'))
    expect(result.details.cliPath).toBe(join(app, 'Contents/Resources/runtime/cli/bin/dsh'))
    expect(result.details.runtimeIdentityFiles.some(item => item.version === TARGET_VERSION)).toBe(true)
  })

  it.runIf(process.platform === 'darwin')('uses real plutil to read CFBundleShortVersionString from a fake bundle', async () => {
    const root = scratch('cert-desktop-plutil-')
    const app = fakeDesktopApp(root, { platform: 'darwin', version: TARGET_VERSION })
    const result = await inspectDesktopApp({
      appPath: app,
      platform: 'darwin',
      targetVersion: TARGET_VERSION,
      env: process.env,
    })
    expect(result.ok).toBe(true)
    expect(result.details.appVersion).toBe(TARGET_VERSION)
  })

  it('rejects wrong app/runtime versions and bundles without runtime identity files', async () => {
    const root = scratch('cert-desktop-version-')
    const app = fakeDesktopApp(root, { platform: 'linux', version: '0.9.9', runtimeVersion: '0.9.9' })
    const wrong = await inspectDesktopApp({
      appPath: app,
      platform: 'linux',
      targetVersion: TARGET_VERSION,
      env: { PATH: fakeToolDirectory(root) },
    })
    expect(wrong.ok).toBe(false)
    expect(wrong.reasons.join('\n')).toMatch(/declares 0\.9\.9, expected 0\.2\.2-rc\.5/u)

    const root2 = scratch('cert-desktop-noidentity-')
    const app2 = fakeDesktopApp(root2, { platform: 'linux', includeRuntimeIdentity: false })
    const missing = await inspectDesktopApp({
      appPath: app2,
      platform: 'linux',
      targetVersion: TARGET_VERSION,
      env: { PATH: fakeToolDirectory(root2) },
    })
    expect(missing.ok).toBe(false)
    expect(missing.reasons.join('\n')).toMatch(/cannot prove desktop runtime version/u)
  })

  it('blocks desktop preflight on missing app, wrong platform/artifact and wrong version', async () => {
    const root = scratch('cert-desktop-preflight-')
    const artifact = pluginArtifact(root)
    const missing = await desktopPreflight({
      target: desktopTarget(),
      mode: 'native',
      backend: (desktopTarget().backends as string[])[0],
      caseId: 'ACC-HOST-015',
      artifactName: artifact.name,
      artifact,
      env: { ...process.env, DSH_CERT_DESKTOP_APP: undefined },
    })
    expect(missing.ok).toBe(false)
    expect(missing.reasons.join('\n')).toMatch(/missing explicit desktop app path/u)
    expect(missing.reasons.join('\n')).not.toMatch(/not supported by the desktop driver/u)

    const otherPlatform = process.platform === 'darwin' ? 'linux' : 'darwin'
    const wrongPlatform = await desktopPreflight({
      target: desktopTarget(otherPlatform),
      mode: 'native',
      artifactName: artifact.name,
      artifact,
      env: { ...process.env, DSH_CERT_DESKTOP_APP: fakeDesktopApp(root, { platform: process.platform }) },
    })
    expect(wrongPlatform.ok).toBe(false)
    expect(wrongPlatform.reasons.join('\n')).toMatch(/does not match host/u)

    const wrongArtifact = await desktopPreflight({
      target: { ...desktopTarget(), artifact: 'dsh' },
      mode: 'native',
      artifactName: artifact.name,
      artifact,
      env: { ...process.env, DSH_CERT_DESKTOP_APP: fakeDesktopApp(root, { platform: process.platform }) },
    })
    expect(wrongArtifact.ok).toBe(false)
    expect(wrongArtifact.reasons.join('\n')).toMatch(/target artifact must be dsh-electron/u)

    if (process.platform !== 'win32') {
      const wrongVersionApp = fakeDesktopApp(root, { platform: process.platform, version: '0.9.9', runtimeVersion: '0.9.9' })
      const wrongVersion = await desktopPreflight({
        target: desktopTarget(),
        mode: 'native',
        artifactName: artifact.name,
        artifact,
        env: { ...process.env, DSH_CERT_DESKTOP_APP: wrongVersionApp },
      })
      expect(wrongVersion.ok).toBe(false)
      expect(wrongVersion.reasons.join('\n')).toMatch(/does not match target 0\.2\.2-rc\.5|expected 0\.2\.2-rc\.5/u)
    }
  })

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')('passes desktop preflight for a matching fake bundle layout without launching it', async () => {
    const root = scratch('cert-desktop-ok-')
    const artifact = pluginArtifact(root)
    const app = fakeDesktopApp(root, { platform: process.platform, version: TARGET_VERSION })
    const env = process.platform === 'linux'
      ? { ...process.env, PATH: fakeToolDirectory(root), DISPLAY: ':99', DSH_CERT_DESKTOP_APP: app }
      : { ...process.env, DSH_CERT_DESKTOP_APP: app }
    const result = await desktopPreflight({
      target: desktopTarget(),
      mode: 'native',
      backend: (desktopTarget().backends as string[])[0],
      artifactName: artifact.name,
      artifact,
      env,
    })
    expect(result.ok).toBe(true)
    expect(result.details.executable).toContain('Fake')
    expect(result.details.noSandbox).toBe(false)
    if (process.platform === 'linux') {
      expect(result.details.linux).toMatchObject({ launchMode: 'display', display: ':99' })
      expect(result.details.tools.lsof).not.toBeNull()
    }
  })

  it('does not invent native capabilities without real renderer or bridge evidence', () => {
    const absent = evaluateNativeObservation({ selectors: {}, buttons: [], textSample: '', bridge: {} })
    expect(absent).toMatchObject({
      panelObserved: false, directoryPicker: false, reveal: false, nativeSave: false, openInApp: false, mode: null,
    })
    const present = evaluateNativeObservation({
      selectors: { '.mrfw-trigger': true, '[data-multi-root-mode]': true },
      buttons: ['Choose folder', 'Reveal', 'Save as', 'Open in app'],
      textSample: 'Workspace Folders',
      bridge: { dshDesktop: ['chooseDirectory', 'reveal', 'nativeSave', 'openInApp'] },
      mode: 'native',
    })
    expect(present).toMatchObject({
      panelObserved: true, directoryPicker: true, reveal: true, nativeSave: true, openInApp: true, mode: 'native', bridgeExposed: true,
    })
  })

  it('never reports PASS without real allow/deny evidence and returns blocked when preflight fails', async () => {
    const root = scratch('cert-desktop-blocked-')
    const artifact = pluginArtifact(root)
    const allow = { id: 'a', kind: 'allow', assertion: 'x', expected: 'y', actual: 'y', result: 'pass' }
    const deny = { id: 'd', kind: 'deny', assertion: 'x', expected: 'y', actual: 'y', result: 'pass', denialCode: 'code', zeroSideEffect: true }
    expect(summarizeDriverChecks({ checks: [allow], observation: 'x' }).status).toBe('blocked')
    expect(summarizeDriverChecks({ checks: [allow, { ...deny, zeroSideEffect: false }], observation: 'x' }).status).toBe('blocked')
    expect(summarizeDriverChecks({ checks: [allow, deny], observation: 'x' }).status).toBe('pass')

    const result = await desktopRunCase({
      root,
      target: desktopTarget(),
      artifactName: artifact.name,
      artifact,
      version: TARGET_VERSION,
      mode: 'native',
      caseId: 'ACC-HOST-002',
      backend: (desktopTarget().backends as string[])[0],
      scratchRoot: join(root, 'scratch'),
      env: process.env,
      runtime: { ok: false, reasons: ['missing desktop app'] },
    })
    expect(result.status).toBe('blocked')
    expect(result.environment.osBuild).toBe(osType() + ' ' + release())
    expect(result.checks.every(check => check.result !== 'pass')).toBe(true)
  })
})

describe('TUI certification driver', () => {
  it('measures the installed backend from its declared CLI and rejects a sibling entry', () => {
    const root = join(scratch('tui-backend-'), 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(join(root, 'lib'), { recursive: true })
    const entry = join(root, 'lib', 'bin.js')
    const other = join(root, 'lib', 'other.js')
    writeFileSync(entry, '')
    writeFileSync(other, '')
    const manifest = (version: string) => writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh', version, bin: { dsh: 'lib/bin.js' },
    }))
    manifest('0.2.2-rc.5')
    expect(measureTuiBackend(entry)).toBe('0.2.2-rc.5')
    expect(() => measureTuiBackend(other)).toThrow()
    manifest(TUI_VERSION)
    expect(() => measureTuiBackend(entry)).toThrow()
  })

  it('publishes the TUI host, cases, exact package and source pin constants', () => {
    expect(TUI_HOST).toBe('tui')
    expect(TUI_CASES).toEqual([
      'ACC-HOST-003', 'ACC-HOST-004', 'ACC-HOST-006', 'ACC-HOST-007', 'ACC-HOST-008', 'ACC-HOST-009',
      'ACC-HOST-017', 'ACC-HOST-018', 'ACC-HOST-021', 'ACC-HOST-023', 'ACC-HOST-024',
      'ACC-PLAT-001', 'ACC-PLAT-002', 'ACC-PLAT-003', 'ACC-PLAT-004', 'ACC-PLAT-005', 'ACC-PLAT-006',
      'ACC-PLAT-007', 'ACC-PLAT-008', 'ACC-PLAT-009', 'ACC-PLAT-010', 'ACC-PLAT-011', 'ACC-PLAT-012',
    ])
    expect(TUI_PACKAGE_NAME).toBe('@deepseek-harness-tui/dsh-tui')
    expect(TUI_VERSION).toBe('0.20.2')
    expect(TUI_SOURCE_PIN).toBe('cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0')
    expect(TUI_SOURCE_MAPPING).toBe('SOURCE_MAPPING_UNVERIFIED')
  })

  it('verifies exact tarball identity, sha256, npm integrity and keeps source mapping unverified', async () => {
    const root = scratch('cert-tui-identity-')
    const file = makeTuiTarball(root)
    const digests = fileDigests(file)
    const result = await inspectTuiTarball(file, { requestedSourceMapping: 'verified' })
    expect(result.ok).toBe(true)
    expect(Object.keys(result.identity).sort()).toEqual(['integrity', 'name', 'source', 'sourcePin', 'tarballSha256', 'version'])
    expect(result.identity).toMatchObject({
      name: TUI_PACKAGE_NAME,
      version: TUI_VERSION,
      tarballSha256: digests.sha256,
      integrity: digests.integrity,
      sourcePin: TUI_SOURCE_PIN,
      source: 'SOURCE_MAPPING_UNVERIFIED',
    })
    expect(result.details.requestedSourceMappingIgnored).toBe(true)
    expect(result.details.bytes).toBe(digests.bytes)
    expect(result.details.hasEntry).toBe(true)
  })

  it('rejects wrong TUI package name/version, wrong hash/integrity and missing entry', async () => {
    const root = scratch('cert-tui-reject-')
    const wrongName = makeTuiTarball(scratch('cert-tui-name-'), { name: 'other-tui' })
    expect((await inspectTuiTarball(wrongName)).reasons.join('\n')).toMatch(/package name/u)

    const wrongVersion = makeTuiTarball(scratch('cert-tui-version-'), { version: '0.20.1' })
    expect((await inspectTuiTarball(wrongVersion)).reasons.join('\n')).toMatch(/package version/u)

    const file = makeTuiTarball(root)
    const wrongHash = await inspectTuiTarball(file, { expectedSha256: '0'.repeat(64) })
    expect(wrongHash.ok).toBe(false)
    expect(wrongHash.reasons.join('\n')).toMatch(/sha256/u)
    const wrongIntegrity = await inspectTuiTarball(file, { expectedIntegrity: 'sha512-wrong' })
    expect(wrongIntegrity.ok).toBe(false)
    expect(wrongIntegrity.reasons.join('\n')).toMatch(/integrity/u)

    const noEntry = makeTuiTarball(scratch('cert-tui-entry-'), { entry: false })
    const noEntryResult = await inspectTuiTarball(noEntry)
    expect(noEntryResult.ok).toBe(true)
    expect(noEntryResult.details.hasEntry).toBe(false)
  })

  it('blocks TUI preflight on missing tarball and missing python3 and ignores verified promotion', async () => {
    const root = scratch('cert-tui-preflight-')
    const artifact = pluginArtifact(root)
    const file = makeTuiTarball(root)
    const base = {
      root,
      target: tuiTarget(),
      artifactName: artifact.name,
      artifact,
      mode: 'native',
      backend: (tuiTarget().backends as string[])[0],
    }
    const missingTarball = await tuiPreflight({
      ...base,
      caseId: 'ACC-HOST-015',
      env: { ...process.env, DSH_CERT_TUI_TARBALL: undefined, DSH_CERT_TUI_PACKAGE: undefined },
    })
    expect(missingTarball.ok).toBe(false)
    expect(missingTarball.reasons.join('\n')).toMatch(/missing explicit TUI npm tarball/u)
    expect(missingTarball.reasons.join('\n')).not.toMatch(/not supported by the TUI driver/u)

    const missingPython = await tuiPreflight({
      ...base,
      env: { PATH: '', DSH_CERT_TUI_TARBALL: file },
    })
    expect(missingPython.ok).toBe(false)
    if (process.platform === 'win32') {
      expect(missingPython.details.python3).toBeNull()
      expect(missingPython.details.bridgePath).toBe(join(root, 'scripts/lib/tui-registry-soak/conpty.mjs'))
      expect(missingPython.reasons.join('\n')).toMatch(/PTY bridge is missing/u)
    } else expect(missingPython.reasons.join('\n')).toMatch(/python3 is missing/u)

    const promotion = await tuiPreflight({
      ...base,
      env: { ...process.env, DSH_CERT_TUI_TARBALL: file, DSH_CERT_TUI_SOURCE_MAPPING: 'verified' },
    })
    expect(promotion.details.sourceMapping).toBe('SOURCE_MAPPING_UNVERIFIED')
    expect(promotion.details.identity.source).toBe('SOURCE_MAPPING_UNVERIFIED')
    expect(promotion.details.ignoredSourcePromotion).toBe(true)
  })

  it('verifies exact TUI npm SLSA provenance and rejects mismatched or incomplete attestations', () => {
    const integrityBase64 = `sha512-${Buffer.from(TUI_NPM_INTEGRITY_SHA512, 'hex').toString('base64')}`
    const payload = {
      subject: [{ name: 'pkg:npm/%40deepseek-harness-tui/dsh-tui@0.20.2', digest: { sha512: TUI_NPM_INTEGRITY_SHA512 } }],
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: { ref: TUI_RELEASE_REF, repository: 'https://github.com/ccch1mneyyy/dsh-TUI' },
          },
          resolvedDependencies: [{
            uri: `git+https://github.com/ccch1mneyyy/dsh-TUI@${TUI_RELEASE_REF}`,
            digest: { gitCommit: TUI_RELEASE_COMMIT },
          }],
        },
      },
    }
    const audit = (overrides: Record<string, unknown> = {}) => ({
      verified: [{
        name: '@deepseek-harness-tui/dsh-tui',
        version: '0.20.2',
        registry: 'https://registry.npmjs.org/',
        attestationBundles: [{
          predicateType: 'https://slsa.dev/provenance/v1',
          bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(payload)).toString('base64') } },
        }],
      }],
      invalid: [],
      missing: [],
      ...overrides,
    })
    const verified = verifyTuiProvenance(audit(), { expectedIntegrity: integrityBase64 })
    expect(verified.ok).toBe(true)
    expect(verified.provenance).toMatchObject({
      sourceCommit: TUI_RELEASE_COMMIT,
      sourceRef: TUI_RELEASE_REF,
      repository: 'https://github.com/ccch1mneyyy/dsh-TUI',
    })
    expect(verified.provenance?.provenanceDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect(verifyTuiProvenance(audit(), { expectedIntegrity: `sha512-${Buffer.alloc(64).toString('base64')}` }).ok).toBe(false)
    expect(verifyTuiProvenance(audit({ invalid: [{ name: 'bad' }] })).ok).toBe(false)
    expect(verifyTuiProvenance(audit({ missing: [{ name: 'missing' }] })).ok).toBe(false)
    const wrongCommit = structuredClone(payload)
    wrongCommit.predicate.buildDefinition.resolvedDependencies[0]!.digest.gitCommit = '0'.repeat(40)
    const wrongAudit = audit()
    wrongAudit.verified[0]!.attestationBundles[0]!.bundle.dsseEnvelope.payload = Buffer.from(JSON.stringify(wrongCommit)).toString('base64')
    expect(verifyTuiProvenance(wrongAudit).ok).toBe(false)
  })

  it('keeps UTF-8 intact at every PTY bridge split and across cursor redraws', async () => {
    const { StringDecoder } = await import('node:string_decoder')
    const example = '\x1b[?1049h\x1b[32;7H❯\x1b[34;4H正在启动…\x1b[34;4H\x1b[K就緒 🐋\x1b[32;7H❯'
    const bytes = Buffer.from(example)
    const packet = (chunk: Buffer) => JSON.stringify({ data: chunk.toString('base64') })
    const screen = renderTerminalScreen(example)
    expect(screen).toContain('❯')
    expect(screen).toContain('就緒 🐋')
    for (let at = 1; at < bytes.length; at++) {
      const decoder = new StringDecoder('utf8')
      const a = decodePtyBridgeLine(packet(bytes.subarray(0, at)), decoder)
      const b = decodePtyBridgeLine(packet(bytes.subarray(at)), decoder)
      const text = String(a) + String(b) + decoder.end()
      expect(text).toBe(example)
      expect(renderTerminalScreen(text)).toBe(screen)
    }
    const one = new StringDecoder('utf8')
    const two = new StringDecoder('utf8')
    const prompt = Buffer.from('❯')
    expect(decodePtyBridgeLine(packet(prompt.subarray(0, 1)), one)).toBe('')
    expect(decodePtyBridgeLine(packet(Buffer.from('日本語')), two)).toBe('日本語')
    expect(two.end()).toBe('')
    expect(one.end()).toBe('�')
  })

  it('decodes one byte per PTY event and flushes an unfinished character only once on exit and close', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'tui-event-test-'))
    roots.push(cwd)
    const bridgePath = join(cwd, 'fixture.cjs')
    const display = '\x1b[?1049h\x1b[32;7H❯\x1b[34;4H日本語 🐋'
    const packets = Array.from(Buffer.from(display), byte => ({ data: Buffer.from([byte]).toString('base64') }))
    packets.push({ data: Buffer.from([0xe2]).toString('base64') })
    const lines = [...packets, { exitStatus: 0 }].map(row => JSON.stringify(row)).join('\n') + '\n'
    writeFileSync(bridgePath, 'process.stdout.write(' + JSON.stringify(lines) + ')')
    const session = startPtySession({ python3: process.execPath, cwd, bridgePath, entry: bridgePath, env: process.env })
    try {
      expect(await session.waitFor((item: { exited: boolean }) => item.exited, 5000)).toBe(true)
      expect(session.exitStatus).toBe(0)
      expect(session.transcript).toBe(display + '�')
      expect(session.screen()).toContain('❯')
      expect(session.screen()).toContain('日本語 🐋�')
      expect(session.events.at(-1)?.kind).toBe('pty-exit')
    } finally { await session.stop(500) }
  })

  it('parses PTY bridge lines, strips ANSI and classifies real TUI output', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m\r\nline')).toBe('red\nline')
    expect(parsePtyBridgeLine('{"pid":42}')).toEqual({ pid: 42 })
    expect(parsePtyBridgeLine('not json')).toBeNull()
    expect(decodePtyBridgeLine(`{"data":"${Buffer.from('hello').toString('base64')}"}`)).toBe('hello')
    expect(decodePtyBridgeLine('{"pid":1}')).toBeNull()

    const classification = classifyTuiTranscript(
      '\u001b[32m/workspace-folders help\u001b[0m\nSettings\n/workspace-folders add /tmp/primary /tmp/additional\ninvalid-arguments\n',
      { primaryPath: '/tmp/primary', additionalPath: '/tmp/additional' },
    )
    expect(classification).toMatchObject({
      hasWorkspaceFolders: true,
      hasPrimaryPath: true,
      hasAdditionalPath: true,
      hasHelp: true,
      hasSettings: true,
      hasError: true,
      hasPluginMarker: true,
      hasCrash: false,
    })
    const redacted = redactSensitive('Authorization: Bearer sk-abcdefghijklmnop token=secret')
    expect(redacted).not.toContain('sk-abcdefghijklmnop')
    expect(redacted).not.toContain('token=secret')
  })

  it('never promotes TUI source mapping or PASSes without allow/deny evidence', async () => {
    const allow = { id: 'a', kind: 'allow', assertion: 'x', expected: 'y', actual: 'y', result: 'pass' }
    const deny = { id: 'd', kind: 'deny', assertion: 'x', expected: 'y', actual: 'y', result: 'pass', denialCode: 'code', zeroSideEffect: true }
    expect(summarizeTuiChecks({ checks: [allow, deny], observation: 'x', sourceMapping: 'verified' } as never).sourceMapping)
      .toBe('SOURCE_MAPPING_UNVERIFIED')
    expect(summarizeTuiChecks({ checks: [allow], observation: 'x' }).status).toBe('blocked')
    expect(summarizeTuiChecks({ checks: [allow, { ...deny, zeroSideEffect: false }], observation: 'x' }).status).toBe('blocked')
    expect(summarizeTuiChecks({ checks: [allow, deny], observation: 'x' }).status).toBe('pass')

    const root = scratch('cert-tui-blocked-')
    const artifact = pluginArtifact(root)
    const result = await tuiRunCase({
      root,
      target: tuiTarget(),
      artifactName: artifact.name,
      artifact,
      version: TUI_VERSION,
      mode: 'native',
      caseId: 'ACC-HOST-017',
      backend: (tuiTarget().backends as string[])[0],
      scratchRoot: join(root, 'scratch'),
      env: process.env,
      runtime: { ok: false, reasons: ['missing TUI tarball'] },
    })
    expect(result.status).toBe('blocked')
    expect(result.environment.osBuild).toBe(osType() + ' ' + release())
    expect(result.sourceMapping).toBe('SOURCE_MAPPING_UNVERIFIED')
    expect(result.checks.every(check => check.result !== 'pass')).toBe(true)
  })
})
