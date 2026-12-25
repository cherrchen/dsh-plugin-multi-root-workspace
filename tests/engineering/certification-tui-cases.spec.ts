import { createHash } from 'node:crypto'
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import {
  CASE_PLATFORM,
  SUPPORTED_CASES as TUI_CASES,
  TUI_LOCALES,
  TUI_PACKAGE_NAME,
  TUI_SOURCE_MAPPING,
  TUI_SOURCE_PIN,
  TUI_VERSION,
  buildWindowsPlatform007Checks,
  classifyTuiTranscript,
  evaluateCommandResponse,
  evaluateLocaleFallback,
  evaluateLocaleObservation,
  evaluateLocaleSurfaceProbe,
  evaluateRestrictedPeerObservation,
  preflight as tuiPreflight,
  probePlatformCase,
  renderTerminalScreen,
  resolveWindowsConpty,
  runCase as tuiRunCase,
  stageArtifactCopy,
} from '../../scripts/lib/certification-drivers/tui.mjs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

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

function makeTuiTarball(root: string, options: { version?: string } = {}): string {
  const file = join(root, 'dsh-tui.tgz')
  writeFileSync(file, makeTarGz({
    'package/package.json': JSON.stringify({
      name: TUI_PACKAGE_NAME,
      version: options.version ?? TUI_VERSION,
      bin: { 'dsh-tui': 'bin/dsh-tui.js' },
    }),
    'package/bin/dsh-tui.js': 'console.log("tui")\n',
  }))
  return file
}

function tuiTarget(platform = process.platform): Record<string, unknown> {
  return {
    id: `CT-tui-${platform}-0202`,
    host: 'tui',
    platform,
    dshVersion: 'tui-0.20.2',
    artifact: 'tui-npm',
    modes: ['native', 'enhanced'],
    backends: platform === 'linux'
      ? ['bwrap', 'landlock', 'sqlite-wal', 'flock', 'unix-socket']
      : platform === 'win32'
        ? ['windows-acl', 'windows-job', 'sqlite-wal', 'named-pipe']
        : ['seatbelt', 'sqlite-wal', 'flock', 'unix-socket'],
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

function fakeBin(root: string, names: string[]): string {
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  for (const name of names) {
    const path = join(bin, name)
    writeFileSync(path, '#!/bin/sh\nexit 0\n')
    chmodSync(path, 0o755)
  }
  return bin
}

function validIdentity(sha = 'a'.repeat(64)): Record<string, unknown> {
  return {
    name: TUI_PACKAGE_NAME,
    version: TUI_VERSION,
    tarballSha256: sha,
    integrity: `sha512-${createHash('sha512').update('x').digest('base64')}`,
    sourcePin: TUI_SOURCE_PIN,
    source: TUI_SOURCE_MAPPING,
  }
}

describe('TUI required case coverage and helpers', () => {
  it('supports every certification case required for TUI targets', () => {
    const built = buildCertificationRequirements(process.cwd())
    expect(built.errors).toEqual([])
    const tuiTargets = new Set(built.targets.filter((target: { host: string }) => target.host === 'tui').map((target: { id: string }) => target.id))
    expect(tuiTargets.size).toBe(3)
    const required = [...new Set(built.requirements
      .filter((slot: { targetId: string; caseId?: string }) => tuiTargets.has(slot.targetId) && typeof slot.caseId === 'string')
      .map((slot: { caseId: string }) => slot.caseId))].sort()
    expect(required).toHaveLength(23)
    expect(TUI_CASES).toEqual(required)
    expect(TUI_CASES).toContain('ACC-HOST-004')
    expect(TUI_CASES).toContain('ACC-HOST-006')
    expect(TUI_CASES).toContain('ACC-HOST-021')
    expect(TUI_CASES).toContain('ACC-HOST-024')
    for (const id of required) expect(TUI_CASES).toContain(id)
    expect(CASE_PLATFORM).toMatchObject({
      'ACC-HOST-004': 'darwin',
      'ACC-HOST-006': 'darwin',
      'ACC-HOST-018': 'darwin',
      'ACC-HOST-024': 'darwin',
      'ACC-PLAT-001': 'linux',
      'ACC-PLAT-002': 'linux',
      'ACC-PLAT-003': 'linux',
      'ACC-PLAT-004': 'win32',
      'ACC-PLAT-005': 'win32',
      'ACC-PLAT-006': 'win32',
      'ACC-PLAT-007': 'win32',
      'ACC-PLAT-008': 'linux',
      'ACC-PLAT-009': 'darwin',
      'ACC-PLAT-010': 'darwin',
      'ACC-PLAT-011': 'linux',
      'ACC-PLAT-012': 'win32',
    })
    expect(TUI_LOCALES).toHaveLength(8)
  })

  it('evaluates command response shapes and fixed error codes', () => {
    expect(evaluateCommandResponse('/tmp/a\n/tmp/b')).toMatchObject({
      isError: false,
      responseLineCount: 2,
      shapeOk: true,
    })
    expect(evaluateCommandResponse('error invalid-arguments: bad path')).toMatchObject({
      isError: true,
      errorCode: 'invalid-arguments',
      shapeOk: true,
    })
    expect(evaluateCommandResponse('error invalid-arguments: a\nerror confirmation-required: b')).toMatchObject({
      isError: false,
      shapeOk: false,
    })
    expect(evaluateCommandResponse('/workspace-folders: invalid-ref: unknown\n/workspace-folders: invalid-ref: unknown')).toMatchObject({
      isError: true,
      errorCode: 'invalid-ref',
      shapeOk: true,
    })
    expect(classifyTuiTranscript('No additional roots. Add one with /workspace-folders add <absolute path>.').hasError).toBe(false)
    expect(evaluateCommandResponse('uncaught exception in panel')).toMatchObject({ shapeOk: false })
    expect(evaluateCommandResponse('error invalid-arguments: a\nerror confirmation-required: b', { latest: true })).toMatchObject({
      isError: true,
      errorCode: 'confirmation-required',
      shapeOk: true,
    })
    const classification = classifyTuiTranscript('error invalid-arguments: mystery\nworkspace-folders help')
    expect(classification.errorCodes).toEqual(['invalid-arguments'])
    expect(classification.hasRawLocaleKey).toBe(false)
  })

  it('requires localized non-English copy and diagnoses locale fallback failures', () => {
    const baseline = 'Settings\nworkspace-folders\nDesktop'
    const en = evaluateLocaleObservation({
      locale: 'en', text: baseline, primaryPath: '/tmp/primary', additionalPath: '/tmp/extra',
    })
    expect(en).toMatchObject({ copyObserved: true, localized: true })

    const same = evaluateLocaleObservation({
      locale: 'ja', text: baseline, baselineText: baseline, primaryPath: '/tmp/primary', additionalPath: '/tmp/extra',
    })
    expect(same.copyObserved).toBe(true)
    expect(same.differentiated).toBe(false)
    expect(same.localized).toBe(false)

    const translated = evaluateLocaleObservation({
      locale: 'ja', text: '設定\nworkspace-folders', baselineText: baseline, primaryPath: '/tmp/primary', additionalPath: '/tmp/extra',
    })
    expect(translated).toMatchObject({ copyObserved: true, differentiated: true, localized: true })

    const rawKey = evaluateLocaleObservation({
      locale: 'ja', text: 'multiRootWorkspace.title\nSettings', baselineText: baseline,
    })
    expect(rawKey.copyObserved).toBe(false)
    expect(rawKey.localized).toBe(false)

    const undefinedCopy = evaluateLocaleObservation({
      locale: 'en', text: 'Settings\nundefined',
    })
    expect(undefinedCopy.copyObserved).toBe(false)

    expect(evaluateLocaleFallback({
      text: 'Settings\nUnknown language "xx-certification" · /lang to view all (en / zh)',
    })).toMatchObject({
      unknown: true, recovery: true, hasReadyClaim: false, diagnostic: true, safe: true, ok: true,
    })
    expect(evaluateLocaleFallback({
      text: '设置\n未知语言「xx-certification」· /lang 查看全部（en / zh）',
    })).toMatchObject({
      unknown: true, recovery: true, diagnostic: true, ok: true,
    })
    expect(evaluateLocaleFallback({ text: 'Settings\nFollow backend (default)' })).toMatchObject({
      unknown: false, recovery: false, diagnostic: false, ok: false,
    })
    expect(evaluateLocaleFallback({
      text: 'Unknown language "xx-certification" without a recovery command',
    })).toMatchObject({
      unknown: true, recovery: false, diagnostic: false, ok: false,
    })
    expect(evaluateLocaleFallback({
      text: 'Unknown language "xx-certification" · /lang to view all\nReady',
    })).toMatchObject({
      unknown: true, recovery: true, hasReadyClaim: true, ok: false,
    })
    expect(evaluateLocaleFallback({ text: 'multiRootWorkspace.title' })).toMatchObject({
      safe: false, ok: false,
    })
    expect(evaluateLocaleFallback({ text: 'uncaught panic' })).toMatchObject({
      safe: false, ok: false,
    })
  })

  it('classifies raw TUI dictionary keys separately from ordinary hyphenated copy', () => {
    expect(classifyTuiTranscript('settings-title\nPlugin settings').hasRawLocaleKey).toBe(true)
    expect(classifyTuiTranscript('Unknown ... lang-unknown').hasRawLocaleKey).toBe(true)
    expect(classifyTuiTranscript('multiRootWorkspace.title').hasRawLocaleKey).toBe(true)
    expect(classifyTuiTranscript('Multi-root Workspace - Native\n/workspace-folders isolate-profiles').hasRawLocaleKey).toBe(false)
  })

  it('evaluates localized TUI surfaces and safe fallback for unsupported locales', () => {
    const primary = '/tmp/primary'
    const additional = '/tmp/extra'
    const english = {
      list: `Workspace root (primary; access follows the current sandbox mode): ${primary}\nNo additional roots. Add one with /workspace-folders add <absolute path>.\nWritable additional roots under the current mode: 0 of 0.`,
      status: 'Model   deepseek\nStatus   idle\nSession   s-1\nDirectory   /tmp/primary',
      settings: 'Plugin settings\nMulti-root Workspace - Native (restart required for mode changes)\nAdditional-root Skills',
      error: 'Unknown language "no-such-cert-locale" · /lang to view all (en / zh)',
      confirm: '/workspace-folders: confirmation-required: confirm requires a trusted local Host confirmation for "forged-plan-without-interaction"',
      diagnostic: `/workspace-folders isolate-profiles — pnpm import isolation for the DSH home\nDSH home: /tmp/home\n  dsh-tui: packageImportMethod: copy — isolated on the next install\nHome scan: scanned 10 dirs/4 files, 0 multi-link files, 0 uninspectable\nThis was a read-only check; run /workspace-folders isolate-profiles --apply to write packageImportMethod: copy into every fixable profile.`,
    }
    const chinese = {
      ...english,
      status: '模型   deepseek\n状态   空闲\n会话   s-1\n目录   /tmp/primary',
      settings: '插件设置\n多根工作区 - Native（模式变更需要重启）\n附加根 Skills',
      error: '未知语言「no-such-cert-locale」· /lang 查看全部（en / zh）',
    }
    const en = evaluateLocaleSurfaceProbe({ locale: 'en', outputs: english, primaryPath: primary, additionalPath: additional })
    expect(en).toMatchObject({ supported: true, localized: true, fallback: 'en', leaked: false, ok: true })
    expect(en.commandEnglish).toBe(true)
    const zh = evaluateLocaleSurfaceProbe({ locale: 'zh', outputs: chinese, primaryPath: primary, additionalPath: additional })
    expect(zh).toMatchObject({ supported: true, localized: true, fallback: 'zh', leaked: false, ok: true })
    const jaEn = evaluateLocaleSurfaceProbe({ locale: 'ja', outputs: english, primaryPath: primary, additionalPath: additional })
    expect(jaEn).toMatchObject({ supported: false, fallback: 'en', ok: true })
    const jaZh = evaluateLocaleSurfaceProbe({ locale: 'ja', outputs: chinese, primaryPath: primary, additionalPath: additional })
    expect(jaZh).toMatchObject({ supported: false, fallback: 'zh', ok: true })
    const mixed = evaluateLocaleSurfaceProbe({
      locale: 'ja',
      outputs: { ...english, status: chinese.status },
      primaryPath: primary,
      additionalPath: additional,
    })
    expect(mixed.ok).toBe(false)
    const wrongZh = evaluateLocaleSurfaceProbe({ locale: 'zh', outputs: english, primaryPath: primary, additionalPath: additional })
    expect(wrongZh.ok).toBe(false)
    const wrongEn = evaluateLocaleSurfaceProbe({ locale: 'en', outputs: { ...english, status: chinese.status }, primaryPath: primary, additionalPath: additional })
    expect(wrongEn.ok).toBe(false)
    const rawKey = evaluateLocaleSurfaceProbe({
      locale: 'en', outputs: { ...english, settings: 'settings-title\nPlugin settings' }, primaryPath: primary, additionalPath: additional,
    })
    expect(rawKey).toMatchObject({ leaked: true, ok: false })
    const undefinedCopy = evaluateLocaleSurfaceProbe({
      locale: 'en', outputs: { ...english, status: 'Model   undefined\nStatus   idle\nSession   s\nDirectory   /tmp/primary' }, primaryPath: primary, additionalPath: additional,
    })
    expect(undefinedCopy).toMatchObject({ leaked: true, ok: false })
    const crash = evaluateLocaleSurfaceProbe({
      locale: 'ja', outputs: { ...english, status: 'uncaught exception' }, primaryPath: primary, additionalPath: additional,
    })
    expect(crash).toMatchObject({ leaked: true, ok: false })
    const englishCommandsFallback = evaluateLocaleSurfaceProbe({
      locale: 'ja', outputs: { ...english, diagnostic: `${english.diagnostic}\n页面已本地化` }, primaryPath: primary, additionalPath: additional,
    })
    expect(englishCommandsFallback.commandEnglish).toBe(true)
    const chineseDiagnostic = evaluateLocaleSurfaceProbe({
      locale: 'ja', outputs: { ...english, diagnostic: '/workspace-folders isolate-profiles — 已本地化\nDSH home: /tmp/home\nHome scan: scanned 1 dirs/0 files\nThis was a read-only check' }, primaryPath: primary, additionalPath: additional,
    })
    expect(chineseDiagnostic.commandEnglish).toBe(false)
    const commandFailure = evaluateLocaleSurfaceProbe({
      locale: 'en', outputs: { ...english, diagnostic: 'isolate report without the command heading' }, primaryPath: primary, additionalPath: additional,
    })
    expect(commandFailure.commandEnglish).toBe(false)
    expect(commandFailure.ok).toBe(false)
  })

  it('renders East Asian wide glyphs by display columns and evaluates observed locale layouts', () => {
    expect(renderTerminalScreen('中文\r\x1b[5CX')).toBe('中文 X')
    expect(renderTerminalScreen('中文\rX')).toBe('X 文')
    const primary = '/tmp/primary'
    const additional = '/tmp/extra'
    const zh = evaluateLocaleSurfaceProbe({
      locale: 'zh',
      primaryPath: primary,
      additionalPath: additional,
      outputs: {
        list: [
          `Workspace root (primary; access follows the current sandbox mode): ${primary}`,
          `  1 ${additional} (read-only)`,
          '1 of 1 additional roots.',
          'Writable additional roots under the current mode: 0 of 1.',
        ].join('\n'),
        status: [
          '模型 deepseek-flash · Max effort',
          '状态 空闲',
          '会话 s-1',
          `目录 ${primary}`,
        ].join('\n'),
        settings: '插件设置\n多根工作区 - Native\n附加根 Skills',
        error: '未知语言「no-such-cert-locale」· /lang 查看全部（en / zh）',
        confirm: '/workspace-folders: confirmation-required: confirm requires a trusted local Host confirmation for "forged-plan-without-interaction"',
        diagnostic: [
          '/workspace-folders isolate-profiles — pnpm import isolation for the DSH home',
          'DSH home: /tmp/home',
          'Home scan: scanned 1 dirs/0 files, 0 multi-link files, 0 uninspectable',
          'This was a read-only check',
        ].join('\n'),
      },
    })
    expect(zh).toMatchObject({ ok: true, localized: true, fallback: 'zh', leaked: false, commandEnglish: true })
  })

  it('builds ACC-PLAT-007 checks from real-pipe, restricted-peer and human-terminal observations', () => {
    const pipe = { attested: true, identityMatch: true, transcript: true, pid: 42, processInstance: 'abc123' }
    const restricted = {
      result: { available: false, reason: 'registry pipe refuses restricted or foreign-user token', markerWrote: false },
      markerAbsent: true,
      prerequisiteMissing: false,
      detail: 'restricted',
    }
    const human = {
      available: true,
      userPath: true,
      agentPty: true,
      userParsed: { marker: null },
      agentParsed: { marker: 'cert-agent-pty' },
    }
    const passed = buildWindowsPlatform007Checks({ pipe, restricted, human })
    expect(passed.map((item: { id: string; result: string }) => [item.id, item.result])).toEqual([
      ['platform-windows-named-pipe-peer', 'pass'],
      ['platform-windows-restricted-peer-rejected', 'pass'],
      ['platform-windows-human-terminal-path', 'pass'],
    ])
    expect(passed[1]).toMatchObject({ denialCode: 'peer-rejected', zeroSideEffect: true })

    const notRun = buildWindowsPlatform007Checks({
      pipe: { prerequisiteMissing: true, reason: 'native module missing' },
      restricted: { prerequisiteMissing: true, reason: 'runner missing' },
      human: { prerequisiteMissing: true, reason: 'runner missing' },
    })
    expect(notRun.every((item: { result: string }) => item.result === 'not-run')).toBe(true)

    const failed = buildWindowsPlatform007Checks({
      pipe: { available: true, attested: false, identityMatch: false, transcript: false, reason: 'handshake failed' },
      restricted: { result: { available: true, markerWrote: false }, markerAbsent: true, prerequisiteMissing: false, detail: '{"available":true}' },
      human: { available: true, userPath: true, agentPty: false, prerequisiteMissing: false },
    })
    expect(failed.every((item: { result: string }) => item.result === 'fail')).toBe(true)

    expect(evaluateRestrictedPeerObservation({ result: restricted.result, markerAbsent: false })).toMatchObject({
      rejected: true, zeroSideEffect: false, denialCode: undefined,
    })
    expect(evaluateRestrictedPeerObservation({ result: { available: false, reason: 'restricted token', markerWrote: false }, markerAbsent: true })).toMatchObject({
      rejected: true, zeroSideEffect: true, denialCode: 'peer-rejected',
    })
    expect(evaluateRestrictedPeerObservation({ result: { available: true }, markerAbsent: true })).toMatchObject({
      rejected: false, zeroSideEffect: true, denialCode: undefined,
    })
  })

  it('resolves node-pty for Windows ConPTY from the runtime or bridge helper and blocks when absent', () => {
    const writePackage = (root: string, name: string): void => {
      const dir = join(root, 'node_modules', ...name.split('/'))
      mkdirSync(join(dir, 'lib'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, main: 'lib/index.js' }))
      writeFileSync(join(dir, 'lib/index.js'), 'module.exports = {}\n')
    }
    const runtimeRoot = scratch('cert-tui-conpty-runtime-')
    const cli = join(runtimeRoot, 'bin/dsh.js')
    mkdirSync(join(runtimeRoot, 'bin'), { recursive: true })
    writeFileSync(cli, '')
    writePackage(runtimeRoot, '@deepseek-ai/dsh-subprocess-local')
    writePackage(runtimeRoot, 'node-pty')
    const fromRuntime = resolveWindowsConpty({ dshCliPath: cli, bridgePath: join(runtimeRoot, 'missing-bridge.mjs') })
    expect(fromRuntime).toMatchObject({ ok: true, source: 'runtime' })
    expect(fromRuntime.nodePty.includes('node-pty')).toBe(true)

    const bridgeRoot = scratch('cert-tui-conpty-bridge-')
    const bridge = join(bridgeRoot, 'scripts/lib/tui-registry-soak/conpty.mjs')
    mkdirSync(join(bridgeRoot, 'scripts/lib/tui-registry-soak'), { recursive: true })
    writeFileSync(bridge, '')
    writePackage(bridgeRoot, '@deepseek-ai/dsh-subprocess-local')
    writePackage(bridgeRoot, 'node-pty')
    const fromBridge = resolveWindowsConpty({ dshCliPath: join(bridgeRoot, 'missing-cli.js'), bridgePath: bridge })
    expect(fromBridge).toMatchObject({ ok: true, source: 'bridge' })

    const missing = resolveWindowsConpty({ dshCliPath: join(bridgeRoot, 'missing-cli.js'), bridgePath: join(bridgeRoot, 'missing-bridge.mjs') })
    expect(missing.ok).toBe(false)
    expect(missing.reason).toMatch(/node-pty\/ConPTY is not resolvable/u)
  })

  it('stages byte-identical artifact copies on short scratch paths and rejects hash mismatches', async () => {
    const root = scratch('cert-tui-stage-')
    const source = join(root, 'a-very-long-source-directory-name-that-would-exceed-pnpm-path-limits', 'artifact.tgz')
    mkdirSync(join(root, 'a-very-long-source-directory-name-that-would-exceed-pnpm-path-limits'), { recursive: true })
    writeFileSync(source, Buffer.from('sealed-tarball-bytes'))
    const sha256 = createHash('sha256').update(readFileSync(source)).digest('hex')
    const createdPaths: string[] = []
    const staged = await stageArtifactCopy(source, sha256, root, createdPaths, 'plugin')
    expect(staged.tarballSha256).toBe(sha256)
    expect(staged.path).not.toBe(source)
    expect(staged.path.length).toBeLessThan(source.length)
    expect(readFileSync(staged.path).equals(readFileSync(source))).toBe(true)
    expect(createdPaths).toContain(join(root, 'staged'))
    await expect(stageArtifactCopy(source, '0'.repeat(64), root, createdPaths, 'plugin'))
      .rejects.toThrow(/does not match sealed/u)
  })

  it('gates platform probes to the exact target platform', async () => {
    if (process.platform === 'linux') return
    const root = scratch('cert-tui-platform-gate-')
    const result = await probePlatformCase('ACC-PLAT-001', {
      scratchBase: root,
      createdPaths: [root],
      env: process.env,
      policy: { timeoutMs: 10_000 },
    })
    expect(result.checks).toHaveLength(1)
    expect(result.checks[0]).toMatchObject({ id: 'acc-plat-001-platform-gate', result: 'not-run' })
    expect(result.checks[0].denialCode).toBeUndefined()
  })
})

describe('TUI preflight and runCase negative paths', () => {
  it.runIf(process.platform !== 'win32')('rejects a same-name unofficial tarball even with PTY tool, bridge and DSH CLI', async () => {
    const root = scratch('cert-tui-preflight-ok-')
    const tarball = makeTuiTarball(root)
    const artifact = pluginArtifact(root)
    const bin = fakeBin(root, ['python3', 'dsh'])
    const cli = join(bin, 'dsh')
    const result = await tuiPreflight({
      root: process.cwd(),
      target: tuiTarget(process.platform),
      artifactName: artifact.name,
      artifact,
      mode: 'native',
      backend: (tuiTarget(process.platform).backends as string[])[0],
      caseId: 'ACC-HOST-003',
      version: 'tui-0.20.2',
      dshVersion: '0.20.2',
      env: {
        ...process.env,
        PATH: bin,
        DSH_CERT_TUI_TARBALL: tarball,
        DSH_CERT_DSH_CLI: cli,
      },
    })
    expect(result.ok).toBe(false)
    expect(result.reasons).toContain('TUI bytes differ from the pinned npm release')
    expect(result.details.sourceMapping).toBe(TUI_SOURCE_MAPPING)
    expect(result.details.identity).toMatchObject({
      name: TUI_PACKAGE_NAME,
      version: TUI_VERSION,
      sourcePin: TUI_SOURCE_PIN,
      source: 'SOURCE_MAPPING_UNVERIFIED',
    })
    expect(result.details.python3).toBe(join(bin, 'python3'))
    expect(result.details.dshCliPath).toBe(cli)
    expect(result.details.contextVersion).toBe(TUI_VERSION)
    expect(result.details.conpty).toBeNull()
  })

  it('blocks preflight on missing DSH CLI, python3, tarball, wrong version and target axes', async () => {
    const root = scratch('cert-tui-preflight-negative-')
    const tarball = makeTuiTarball(root)
    const artifact = pluginArtifact(root)
    const binNoDsh = fakeBin(scratch('cert-tui-bin-python-'), ['python3'])
    const baseTarget = tuiTarget()
    const base = {
      root: process.cwd(),
      target: baseTarget,
      artifactName: artifact.name,
      artifact,
      mode: 'native',
      backend: (baseTarget.backends as string[])[0],
      caseId: 'ACC-HOST-003',
    }
    const missingCli = await tuiPreflight({
      ...base,
      env: { ...process.env, PATH: binNoDsh, DSH_CERT_TUI_TARBALL: tarball, DSH_CERT_DSH_CLI: undefined, DSH_CLI: undefined },
    })
    expect(missingCli.ok).toBe(false)
    expect(missingCli.reasons.join('\n')).toMatch(/missing DSH CLI/u)

    const missingPython = await tuiPreflight({
      ...base, root,
      env: { ...process.env, PATH: '', DSH_CERT_TUI_TARBALL: tarball },
    })
    expect(missingPython.ok).toBe(false)
    if (process.platform === 'win32') {
      expect(missingPython.details.python3).toBeNull()
      expect(missingPython.details.bridgePath).toBe(join(root, 'scripts/lib/tui-registry-soak/conpty.mjs'))
      expect(missingPython.reasons.join('\n')).toMatch(/PTY bridge is missing/u)
    } else expect(missingPython.reasons.join('\n')).toMatch(/python3 is missing/u)

    const missingTarball = await tuiPreflight({
      ...base,
      env: { ...process.env, DSH_CERT_TUI_TARBALL: undefined, DSH_CERT_TUI_PACKAGE: undefined },
    })
    expect(missingTarball.ok).toBe(false)
    expect(missingTarball.reasons.join('\n')).toMatch(/missing explicit TUI npm tarball/u)

    const wrongContextVersion = await tuiPreflight({
      ...base,
      version: 'tui-0.20.1',
      env: { ...process.env, PATH: fakeBin(scratch('cert-tui-bin-ver-'), ['python3', 'dsh']), DSH_CERT_TUI_TARBALL: tarball },
    })
    expect(wrongContextVersion.ok).toBe(false)
    expect(wrongContextVersion.reasons.join('\n')).toMatch(/context version must be exact 0\.20\.2/u)

    const wrongHostArtifact = await tuiPreflight({
      ...base,
      hostArtifact: 'dsh-electron',
      env: { ...process.env, PATH: fakeBin(scratch('cert-tui-bin-ha-'), ['python3', 'dsh']), DSH_CERT_TUI_TARBALL: tarball },
    })
    expect(wrongHostArtifact.ok).toBe(false)
    expect(wrongHostArtifact.reasons.join('\n')).toMatch(/hostArtifact must be tui-npm/u)

    const wrongTargetVersion = await tuiPreflight({
      ...base,
      target: { ...tuiTarget(), dshVersion: 'tui-0.20.1' },
      env: { ...process.env, PATH: fakeBin(scratch('cert-tui-bin-tv-'), ['python3', 'dsh']), DSH_CERT_TUI_TARBALL: makeTuiTarball(scratch('cert-tui-old-'), { version: '0.20.1' }) },
    })
    expect(wrongTargetVersion.ok).toBe(false)
    expect(wrongTargetVersion.reasons.join('\n')).toMatch(/requires exact version tui-0\.20\.2/u)

    const wrongBackend = await tuiPreflight({
      ...base,
      backend: 'not-a-declared-backend',
      env: { ...process.env, PATH: fakeBin(scratch('cert-tui-bin-be-'), ['python3', 'dsh']), DSH_CERT_TUI_TARBALL: tarball },
    })
    expect(wrongBackend.ok).toBe(false)
    expect(wrongBackend.reasons.join('\n')).toMatch(/backend "not-a-declared-backend" is not declared/u)

    const promotion = await tuiPreflight({
      ...base,
      env: {
        ...process.env,
        PATH: fakeBin(scratch('cert-tui-bin-map-'), ['python3', 'dsh']),
        DSH_CERT_TUI_TARBALL: tarball,
        DSH_CERT_TUI_SOURCE_MAPPING: 'verified',
      },
    })
    expect(promotion.details.sourceMapping).toBe('SOURCE_MAPPING_UNVERIFIED')
    expect(promotion.details.ignoredSourcePromotion).toBe(true)
  })

  it('accepts every required case ID without reporting unsupported cases', async () => {
    const root = scratch('cert-tui-cases-')
    const artifact = pluginArtifact(root)
    for (const caseId of TUI_CASES as string[]) {
      const platform = (CASE_PLATFORM as Record<string, string>)[caseId] ?? process.platform
      const target = tuiTarget(platform)
      const result = await tuiRunCase({
        root,
        target,
        artifactName: artifact.name,
        artifact,
        version: 'tui-0.20.2',
        dshVersion: '0.20.2',
        mode: 'native',
        caseId,
        backend: (target.backends as string[])[0],
        scratchRoot: join(root, `scratch-${caseId}`),
        env: process.env,
        runtime: { ok: false, reasons: ['missing exact TUI tarball'] },
      })
      expect(result.status).toBe('blocked')
      expect(result.sourceMapping).toBe('SOURCE_MAPPING_UNVERIFIED')
      expect(result.observation).not.toMatch(/unsupported TUI case/u)
      expect(result.checks.every((check: { result: string }) => check.result !== 'pass')).toBe(true)
    }
  })

  it('blocks runCase when exact runtime prerequisites such as DSH CLI are absent', async () => {
    const root = scratch('cert-tui-runtime-negative-')
    const artifact = pluginArtifact(root)
    const target = tuiTarget()
    const result = await tuiRunCase({
      root,
      target,
      artifactName: artifact.name,
      artifact,
      version: 'tui-0.20.2',
      dshVersion: '0.20.2',
      mode: 'native',
      caseId: 'ACC-HOST-003',
      backend: (target.backends as string[])[0],
      scratchRoot: join(root, 'scratch'),
      env: process.env,
      runtime: {
        ok: true,
        identity: validIdentity(),
        tarballPath: join(root, 'missing-tui.tgz'),
        python3: join(root, 'missing-python3'),
        bridgePath: join(root, 'missing-bridge.py'),
        preloadPath: join(root, 'missing-preload.mjs'),
      },
    })
    expect(result.status).toBe('blocked')
    expect(result.sourceMapping).toBe('SOURCE_MAPPING_UNVERIFIED')
    expect(result.observation).toMatch(/runtime prerequisites are missing/u)
    expect(result.observation).toMatch(/DSH CLI/u)
    expect(result.checks.every((check: { result: string }) => check.result !== 'pass')).toBe(true)
  })

  it('blocks runCase on wrong exact version/axis rather than silently matching', async () => {
    const root = scratch('cert-tui-axis-negative-')
    const artifact = pluginArtifact(root)
    const result = await tuiRunCase({
      root,
      target: tuiTarget(),
      artifactName: artifact.name,
      artifact,
      version: 'tui-0.20.1',
      mode: 'native',
      caseId: 'ACC-HOST-003',
      backend: (tuiTarget().backends as string[])[0],
      scratchRoot: join(root, 'scratch'),
      env: process.env,
      runtime: { ok: false, reasons: ['missing exact TUI tarball'] },
    })
    expect(result.status).toBe('blocked')
    expect(result.sourceMapping).toBe('SOURCE_MAPPING_UNVERIFIED')
    expect(result.checks.every((check: { result: string }) => check.result !== 'pass')).toBe(true)
  })
})
