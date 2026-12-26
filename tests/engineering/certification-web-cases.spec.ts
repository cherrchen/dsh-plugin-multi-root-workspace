import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import {
  frozenListDenial,
  handleWebOnboarding,
  restartPreferenceObserved,
  snapshotTree,
  CASE_PLATFORMS,
  CASE_VERSIONS,
  OVERLAY_DISMISS_LABEL_PATTERN,
  SUPPORTED_CASES,
  WEB_ALPHA4_VERSION,
  WEB_BACKEND_CHECKS,
  WEB_RC5_VERSION,
  WEB_SUPPORT_MATRIX,
  casePlatforms,
  caseVersions,
  collectVariantDiagnostic,
  evaluateLocaleParity,
  evaluatePlatformProbe,
  extractClientDictionaries,
  inspectPackedTarball,
  inspectRuntimeLifecycle,
  matchesLivePanelList,
  ensureUiLiveSessionSelected,
  finishDeferredCreates,
  fullLandlockProbe,
  leaseHolderScript,
  parseWebEntryUrl,
  preflight as webPreflight,
  runCase as webRunCase,
  stageArtifactTarball,
  verifyInstalledPlugin,
  webBackendCheckIds,
  webBackendPrerequisite,
} from '../../scripts/lib/certification-drivers/web.mjs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

describe('Web session handoff', () => {
  it.each(['absent', 'unselected', 'lost', 'selected', 'click'])('requires the exact selected row for %s', async state => {
    let selected = state === 'selected'
    const lookedUp: string[] = []
    const page = {
      locator(selector: string) {
        lookedUp.push(selector)
        return {
          async waitFor() {
            if (state === 'absent') throw new Error('only another session exists')
          },
          async getAttribute(name: string) { return name === 'aria-selected' && selected ? 'true' : 'false' },
          async click() { selected = state !== 'unselected' },
          async isVisible() { return state !== 'lost' },
        }
      },
    }
    const result = await ensureUiLiveSessionSelected(page, 'target', async () => ({ dismissed: 0 }))
    expect(result.ok).toBe(state === 'selected' || state === 'click')
    expect(lookedUp[0]).toBe('[data-row-key="session:target"]')
    expect(lookedUp.every(selector => selector.startsWith('[data-row-key="session:target"]'))).toBe(true)
  })

  it('waits for every deferred response body and rejects incomplete or expired creates', async () => {
    const body = Promise.withResolvers<null>()
    const request = { response: async () => ({ ok: () => true, finished: () => body.promise }) }
    const good = { response: async () => ({ ok: () => true, finished: async () => null }) }
    let complete = false
    const pending = finishDeferredCreates([good, request]).then(() => { complete = true })
    await new Promise(resolve => setImmediate(resolve))
    expect(complete).toBe(false)
    body.resolve(null)
    await pending
    expect(complete).toBe(true)
    await expect(finishDeferredCreates([{ response: async () => null }])).rejects.toThrow('did not finish')
    await expect(finishDeferredCreates([{ response: async () => ({ ok: () => false }) }])).rejects.toThrow('did not finish')
    await expect(finishDeferredCreates([{ response: () => new Promise(() => {}) }], 10)).rejects.toThrow('timed out')
  })
})

it('matches only onboarding dialogs and their own continuation controls', async () => {
  const handlers: ((dialog: unknown) => Promise<void>)[] = []
  let clicks = 0
  await handleWebOnboarding({
    getByRole(role: string, { name }: { name: RegExp }) {
      expect(role).toBe('dialog')
      expect(name.test('Preview Notice')).toBe(true)
      expect(name.test('Get started')).toBe(true)
      expect(name.test('Restart required')).toBe(false)
      return 'onboarding'
    },
    addLocatorHandler(locator: string, handler: (dialog: unknown) => Promise<void>) {
      expect(locator).toBe('onboarding')
      handlers.push(handler)
    },
  })
  expect(handlers).toHaveLength(1)
  await handlers[0]!({ getByRole(role: string, { name }: { name: RegExp }) {
    expect(role).toBe('button')
    expect(name.test('Continue')).toBe(true)
    expect(name.test('Close')).toBe(true)
    expect(name.test('Confirm')).toBe(false)
    return { first: () => ({ click: () => { clicks++ } }) }
  } })
  expect(clicks).toBe(1)
})

it('verifies both saved modes and rejects an ambiguous restart prompt', () => {
  const native = 'Native mode is saved as your preference. Restart the DSH host to apply it.'
  const enhanced = native.replace('Native', 'Enhanced')
  expect(restartPreferenceObserved(native, 'Native')).toBe(true)
  expect(restartPreferenceObserved(enhanced, 'Enhanced')).toBe(true)
  expect(restartPreferenceObserved(enhanced, 'Native')).toBe(false)
  expect(restartPreferenceObserved(native + '\n' + enhanced, 'Enhanced')).toBe(false)
  expect(restartPreferenceObserved('Restart required', 'Enhanced')).toBe(false)
})

it('binds the browser list to its exact live Session, RPC and full primary path', () => {
  const request = { type: 'client-request', rpcId: 'r1', method: 'list', payload: { sessionId: 'target' } }
  const response = { type: 'server-response', rpcId: 'r1', result: { ok: true, value: { primaryRoot: '/a/ws', roots: [] } } }
  expect(matchesLivePanelList(request, 200, response, 'target', '/a/ws')).toBe(true)
  expect(matchesLivePanelList(request, 200, response, 'other', '/a/ws')).toBe(false)
  expect(matchesLivePanelList(request, 200, response, 'target', '/b/ws')).toBe(false)
  expect(matchesLivePanelList(request, 200, { ...response, rpcId: 'r2' }, 'target', '/a/ws')).toBe(false)
  expect(matchesLivePanelList({ ...request, method: 'add' }, 200, response, 'target', '/a/ws')).toBe(false)
  expect(matchesLivePanelList(request, 403, response, 'target', '/a/ws')).toBe(false)
  expect(matchesLivePanelList(request, 200, undefined, 'target', '/a/ws')).toBe(false)
})

describe('installed Web runtime lifecycle', () => {
  const implementation = `
    function composeLifecycleView(state) { return toView(state) }
    const view = composeLifecycleView({ desiredMode: mode, requestRestart: bridge.requestRestart })
  `
  it('follows static imports and re-exports once, even across a cycle', () => {
    const root = scratch('web-runtime-')
    writeFileSync(join(root, 'runtime-a.js'), 'import "./bridge.js"')
    writeFileSync(join(root, 'bridge.js'), 'export * from "./owner.js"')
    writeFileSync(join(root, 'owner.js'), `import "./bridge.js"; ${implementation}`)
    expect(inspectRuntimeLifecycle(root)).toEqual({
      present: true, runtimeChunks: ['runtime-a.js', 'bridge.js', 'owner.js'],
    })
  })

  it.each([
    'const names = [desiredMode, requestRestart, composeLifecycleView]',
    'import("./owner.js")', '/* import "./owner.js" */', JSON.stringify(implementation),
    'import "./missing.js"; import "./owner.js"', 'import "./owner.js"; import "../escape.js"',
    'import "./owner.js"; function (',
  ])('rejects incomplete or disconnected evidence in %s', source => {
    const root = scratch('web-runtime-')
    writeFileSync(join(root, 'runtime-a.js'), source)
    writeFileSync(join(root, 'owner.js'), implementation)
    expect(inspectRuntimeLifecycle(root).present).toBe(false)
  })
})

const REQUIRED_WEB_CASES = [
  'ACC-HOST-001', 'ACC-HOST-004', 'ACC-HOST-006', 'ACC-HOST-010', 'ACC-HOST-016', 'ACC-HOST-018',
  'ACC-HOST-020', 'ACC-HOST-024', 'ACC-HOST-025',
  'ACC-PLAT-001', 'ACC-PLAT-002', 'ACC-PLAT-003', 'ACC-PLAT-004', 'ACC-PLAT-005', 'ACC-PLAT-006',
  'ACC-PLAT-007', 'ACC-PLAT-008', 'ACC-PLAT-009', 'ACC-PLAT-010', 'ACC-PLAT-011', 'ACC-PLAT-012',
  'ACC-PLAT-013', 'ACC-PLAT-014', 'ACC-PLAT-015', 'ACC-PLAT-016', 'ACC-PLAT-017', 'ACC-PLAT-018',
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

function makeArtifact(root: string, files: Record<string, string | Buffer> = {
  'package/package.json': JSON.stringify({ name: '@dsh-electron/dsh-plugin-multi-root-workspace', version: '0.1.26' }),
}): Record<string, unknown> {
  const tarball = join(root, 'plugin.tgz')
  writeFileSync(tarball, makeTarGz(files))
  const bytes = readFileSync(tarball)
  return {
    name: '@dsh-electron/dsh-plugin-multi-root-workspace',
    version: '0.1.26',
    tarball,
    tarballSha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
  }
}

function webTarget(platform = process.platform, version = WEB_RC5_VERSION): Record<string, unknown> {
  return {
    id: `CT-web-${platform}-${version === WEB_ALPHA4_VERSION ? 'alpha4' : 'rc5'}`,
    host: 'web',
    platform,
    dshVersion: version === 'support-matrix' ? 'support-matrix' : `dsh-${version}`,
    artifact: 'dsh',
    modes: ['native', 'enhanced'],
    backends: platform === 'linux'
      ? ['bwrap', 'landlock', 'sqlite-wal', 'flock', 'unix-socket']
      : platform === 'win32'
        ? ['windows-acl', 'windows-job', 'sqlite-wal', 'named-pipe']
        : ['seatbelt', 'sqlite-wal', 'flock', 'unix-socket'],
  }
}

function syntheticBundle(dictionaries: Record<string, Record<string, string>>): string {
  return Object.entries(dictionaries)
    .map(([locale, dictionary]) => `\t\t// src/client/locales/${locale}.ts\n\t\tconst ${locale} = ${JSON.stringify(dictionary, null, '\t')};\n`)
    .join('') + '\t\t// src/client/locales.ts\n\t\tconst DICTIONARIES = {};\n'
}

function baseDictionaries(overrides: Record<string, unknown> = {}): Record<string, Record<string, string>> {
  const base = {
    'panel.title': 'Title',
    'panel.empty': 'Empty {count}',
    'error.panel/bad-request': 'Bad request',
  }
  return Object.fromEntries(['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'].map(locale => [
    locale,
    { ...base, ...overrides } as Record<string, string>,
  ]))
}

describe('Web required case coverage and exact axes', () => {
  it('supports every Web case ID required by buildCertificationRequirements', () => {
    const built = buildCertificationRequirements(process.cwd())
    expect(built.errors).toEqual([])
    const webTargets = new Set(built.targets.filter((target: { host?: string }) => target.host === 'web').map((target: { id: string }) => target.id))
    expect(webTargets.size).toBe(5)
    const required = [...new Set(built.requirements
      .filter((slot: { targetId?: string; caseId?: string }) => webTargets.has(slot.targetId ?? '') && typeof slot.caseId === 'string')
      .map((slot: { caseId: string }) => slot.caseId))].sort()
    expect(required).toHaveLength(27)
    expect([...SUPPORTED_CASES].sort()).toEqual(required)
    expect(REQUIRED_WEB_CASES.every(caseId => SUPPORTED_CASES.includes(caseId))).toBe(true)
    expect(SUPPORTED_CASES).toContain('ACC-HOST-001')
    expect(SUPPORTED_CASES).toContain('ACC-HOST-010')
    expect(SUPPORTED_CASES).toContain('ACC-HOST-025')
  })

  it('binds case platform/version axes without generalizing across versions', () => {
    expect(CASE_PLATFORMS['ACC-HOST-004']).toEqual(['darwin'])
    expect(CASE_PLATFORMS['ACC-HOST-024']).toEqual(['darwin'])
    expect(CASE_PLATFORMS['ACC-PLAT-001']).toEqual(['linux'])
    expect(CASE_PLATFORMS['ACC-PLAT-004']).toEqual(['win32'])
    expect(CASE_PLATFORMS['ACC-PLAT-009']).toEqual(['darwin'])
    expect(CASE_VERSIONS['ACC-HOST-025']).toEqual([WEB_ALPHA4_VERSION])
    expect(CASE_VERSIONS['ACC-HOST-025']).not.toContain(WEB_RC5_VERSION)
    expect(casePlatforms('ACC-PLAT-016')).toEqual(['darwin', 'linux', 'win32'])
    expect(caseVersions('ACC-PLAT-013')).toEqual([...WEB_SUPPORT_MATRIX])
    expect(caseVersions('ACC-PLAT-014')).toHaveLength(29)
    expect(caseVersions('ACC-PLAT-015')).toContain(WEB_RC5_VERSION)
    for (const caseId of ['ACC-HOST-001', 'ACC-HOST-010', 'ACC-HOST-016', 'ACC-HOST-020', 'ACC-PLAT-018']) {
      expect(caseVersions(caseId)).toEqual([WEB_RC5_VERSION])
    }
  })
})

describe('Web driver helpers and negative preflight paths', () => {
  it('drains late compatibility diagnostics and rejects incomplete captures', async () => {
    let warning = ''
    const host = {
      stdout: () => 'ready',
      stderr: () => warning,
      overflow: () => false,
      async stop() {
        await Promise.resolve()
        warning = 'DshCompatUnsupportedError'
        return { ok: true }
      },
    }
    expect(await collectVariantDiagnostic(host)).toBe('ready\nDshCompatUnsupportedError')
    await expect(collectVariantDiagnostic({ ...host, overflow: () => true })).rejects.toThrow('incomplete')
    await expect(collectVariantDiagnostic({ ...host, stop: async () => ({ ok: false }) })).rejects.toThrow('incomplete')
  })

  it('dismisses only non-committing host onboarding labels across the eight locales', () => {
    for (const label of ['Continue', '继续', '続ける', 'Continuar', 'Continuer', 'Weiter', 'Продолжить']) {
      expect(OVERLAY_DISMISS_LABEL_PATTERN.test(label), label).toBe(true)
    }
    for (const label of ['Close', '关闭', '閉じる', 'Cerrar', 'Fermer', 'Schließen', 'Закрыть', 'Fechar']) {
      expect(OVERLAY_DISMISS_LABEL_PATTERN.test(label), label).toBe(true)
    }
    for (const label of ['Sign in', 'Add API Key', '登录', '添加 API Key', 'Continue ', '', 'Review']) {
      expect(OVERLAY_DISMISS_LABEL_PATTERN.test(label), label).toBe(false)
    }
  })

  it('stages the packed artifact with exact sha256/bytes and rejects tampered copies', async () => {
    const root = scratch('cert-web-stage-')
    const artifact = makeArtifact(root)
    const valid = await stageArtifactTarball(artifact, root)
    expect(valid.ok).toBe(true)
    expect(valid.details.sha256).toBe(artifact.tarballSha256)
    expect(valid.details.bytes).toBe(artifact.bytes)
    expect(existsSync(valid.details.path)).toBe(true)
    expect(readFileSync(valid.details.path).equals(readFileSync(artifact.tarball as string))).toBe(true)
    rmSync(valid.details.path, { force: true })

    const wrongSha = await stageArtifactTarball({ ...artifact, tarballSha256: '0'.repeat(64) }, root)
    expect(wrongSha.ok).toBe(false)
    expect(wrongSha.reasons.join('\n')).toMatch(/sha256/u)
    expect(wrongSha.details.staged === undefined || !existsSync(wrongSha.details.staged)).toBe(true)

    const wrongBytes = await stageArtifactTarball({ ...artifact, bytes: Number(artifact.bytes) + 1 }, root)
    expect(wrongBytes.ok).toBe(false)
    expect(wrongBytes.reasons.join('\n')).toMatch(/byte size/u)

    const missing = await stageArtifactTarball({ ...artifact, tarball: join(root, 'missing.tgz') }, root)
    expect(missing.ok).toBe(false)
    expect(missing.reasons.join('\n')).toMatch(/missing/u)
  })

  it('proves installed package content digest against the packed tarball and rejects drift', () => {
    const root = scratch('cert-web-installed-digest-')
    const packageName = '@dsh-electron/dsh-plugin-multi-root-workspace'
    const files = {
      'package/package.json': JSON.stringify({ name: packageName, version: '0.1.26' }),
      'package/lib/index.js': 'export const ok = true\n',
      'package/cordis.patch.yml': 'insert: []\n',
    }
    const artifact = makeArtifact(root, files)
    const profileDir = join(root, 'profiles', 'web')
    const packageDir = join(profileDir, 'node_modules', ...packageName.split('/'))
    mkdirSync(join(packageDir, 'lib'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { [packageName]: '0.1.26' },
      dsh: { profile: { bundles: [packageName] } },
    }))
    for (const [name, content] of Object.entries(files)) {
      const rel = name.replace(/^package\//u, '')
      const dest = join(packageDir, ...rel.split('/'))
      mkdirSync(join(dest, '..'), { recursive: true })
      writeFileSync(dest, content)
    }
    const matched = verifyInstalledPlugin(profileDir, artifact)
    expect(matched.ok).toBe(true)
    expect(matched.contentDigest).toMatchObject({ ok: true })
    expect(matched.contentDigest.installed).toBe(matched.contentDigest.tarball)
    expect(matched.contentDigest.installedFiles).toBe(3)

    writeFileSync(join(packageDir, 'lib', 'index.js'), 'export const ok = false\n')
    const drifted = verifyInstalledPlugin(profileDir, artifact)
    expect(drifted.ok).toBe(false)
    expect(drifted.reasons.join('\n')).toMatch(/content digest/u)

    rmSync(join(packageDir, 'lib', 'index.js'), { force: true })
    mkdirSync(join(packageDir, 'lib'), { recursive: true })
    writeFileSync(join(packageDir, 'lib', 'index.js'), files['package/lib/index.js'])
    const withoutTarball = verifyInstalledPlugin(profileDir, { name: packageName, version: '0.1.26' })
    expect(withoutTarball.ok).toBe(true)
    expect(withoutTarball.contentDigest).toBeUndefined()
  })

  it('parses packed members, detects forbidden sourcemap/test members, and ignores pnpm metadata', () => {
    const root = scratch('cert-web-packed-')
    const clean = makeArtifact(root, {
      'package/package.json': '{"name":"x","version":"1.0.0"}',
      'package/lib/index.js': 'export {}\n',
    })
    const inspected = inspectPackedTarball(clean.tarball as string)
    expect(inspected.ok).toBe(true)
    expect(inspected.files).toBe(2)
    expect(inspected.forbidden).toEqual([])

    const dirty = makeArtifact(root, {
      'package/package.json': '{"name":"x","version":"1.0.0"}',
      'package/lib/index.js.map': '{}',
      'package/tests/fixture.ts': 'export {}\n',
    })
    const dirtyInspection = inspectPackedTarball(dirty.tarball as string)
    expect(dirtyInspection.ok).toBe(false)
    expect(dirtyInspection.forbidden.map(item => item.path)).toEqual(expect.arrayContaining([
      'lib/index.js.map',
      'tests/fixture.ts',
    ]))
  })

  it('extracts eight dictionaries from a served client bundle and rejects locale drift', () => {
    const dictionaries = baseDictionaries()
    expect(evaluateLocaleParity(dictionaries)).toMatchObject({ ok: true, keyCount: 3 })
    const extracted = extractClientDictionaries(syntheticBundle(dictionaries))
    expect(extracted.ok).toBe(true)
    expect(Object.keys(extracted.dictionaries)).toEqual(['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'])
    expect(evaluateLocaleParity(extracted.dictionaries).ok).toBe(true)

    const missingKey = baseDictionaries()
    delete missingKey.ja['panel.empty']
    expect(evaluateLocaleParity(missingKey).ok).toBe(false)
    expect(evaluateLocaleParity(missingKey).reasons.join('\n')).toMatch(/diverges/u)
    const wrongPlaceholder = baseDictionaries()
    wrongPlaceholder.fr['panel.empty'] = 'Vide'
    expect(evaluateLocaleParity(wrongPlaceholder).reasons.join('\n')).toMatch(/placeholders/u)
    const bareKey = baseDictionaries()
    bareKey.de['panel.title'] = 'panel.title'
    expect(evaluateLocaleParity(bareKey).reasons.join('\n')).toMatch(/bare key/u)
    const empty = baseDictionaries()
    empty.en['panel.title'] = '   '
    expect(evaluateLocaleParity(empty).ok).toBe(false)
    expect(extractClientDictionaries('not a client bundle')).toMatchObject({ ok: false })
  })

  it('evaluates platform probes fail-closed and keeps unavailable evidence not-run', () => {
    expect(evaluatePlatformProbe(undefined)).toMatchObject({ ok: false, status: 'not-run', allow: false, deny: false })
    expect(evaluatePlatformProbe({ unavailable: true, reason: 'bwrap is missing' })).toMatchObject({
      ok: false, status: 'not-run', reasons: ['bwrap is missing'],
    })
    expect(evaluatePlatformProbe({
      allow: true, deny: true, zeroSideEffect: true, denialCode: 'operation-not-permitted', details: { lane: 'bwrap' },
    })).toMatchObject({ ok: true, status: 'pass', allow: true, deny: true, zeroSideEffect: true })
    expect(evaluatePlatformProbe({ allow: true, deny: true, zeroSideEffect: false, denialCode: 'x' }).status).toBe('fail')
    expect(evaluatePlatformProbe({ allow: true, deny: true, zeroSideEffect: true, denialCode: null }).status).toBe('fail')
    expect(evaluatePlatformProbe({ allow: false, deny: true, zeroSideEffect: true, denialCode: 'x' }).status).toBe('fail')
  })

  it('parses Web entry URLs and blocks preflight on wrong axes/artifact/runtime', async () => {
    const url = 'http://127.0.0.1:4321/?token=web-secret-token'
    expect(parseWebEntryUrl(`booting...\ndsh web: ${url}\nready\n`)).toBe(url)
    expect(parseWebEntryUrl('no entry')).toBeUndefined()

    const root = scratch('cert-web-preflight-')
    const artifact = makeArtifact(root)
    const target = webTarget()
    const base = {
      target,
      artifactName: artifact.name,
      artifact,
      version: WEB_RC5_VERSION,
      mode: 'native',
      backend: (target.backends as string[])[0],
      env: process.env,
      runtime: { versions: {} },
    }
    const missingEverything = await webPreflight(base)
    expect(missingEverything.ok).toBe(false)
    expect(missingEverything.reasons).toEqual(expect.arrayContaining([
      'exact DSH CLI runtime versions are missing',
    ]))

    const wrongHost = await webPreflight({ ...base, target: { ...target, host: 'desktop' } })
    expect(wrongHost.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/target host .* is not web/u)]))
    const wrongPlatform = await webPreflight({ ...base, target: { ...target, platform: process.platform === 'linux' ? 'darwin' : 'linux' } })
    expect(wrongPlatform.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/target platform/u)]))
    const wrongMode = await webPreflight({ ...base, mode: 'unknown' })
    expect(wrongMode.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/requested mode/u)]))
    const wrongBackend = await webPreflight({ ...base, backend: 'not-a-backend' })
    expect(wrongBackend.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/requested backend/u)]))
    const missingArtifact = await webPreflight({ ...base, artifact: undefined, artifactName: undefined })
    expect(missingArtifact.reasons).toEqual(expect.arrayContaining(['artifact identity is missing']))
    const missingTarball = await webPreflight({ ...base, artifact: { ...artifact, tarball: join(root, 'missing.tgz') } })
    expect(missingTarball.reasons).toContain('artifact tarball is missing')
    const wrongDigest = await webPreflight({ ...base, artifact: { ...artifact, tarballSha256: '0'.repeat(64) } })
    expect(wrongDigest.reasons.join('\n')).toMatch(/sha256 differs/u)
    const wrongCasePlatform = await webPreflight({
      ...base,
      caseId: process.platform === 'linux' ? 'ACC-PLAT-004' : 'ACC-PLAT-001',
    })
    expect(wrongCasePlatform.reasons.join('\n')).toMatch(/runs only on/u)
    const wrongCaseVersion = await webPreflight({ ...base, caseId: 'ACC-HOST-025' })
    expect(wrongCaseVersion.reasons.join('\n')).toMatch(/runs only on exact version 0\.2\.3-alpha\.4/u)
  })

  it('accepts every required Web case in runCase and blocks missing real prerequisites, never unsupported', async () => {
    const root = scratch('cert-web-cases-')
    const artifact = makeArtifact(root)
    for (const caseId of REQUIRED_WEB_CASES) {
      const version = caseVersions(caseId)?.[0] ?? WEB_RC5_VERSION
      const target = webTarget(process.platform, version === 'support-matrix' ? 'support-matrix' : version)
      const result = await webRunCase({
        root,
        target,
        artifactName: artifact.name,
        artifact,
        version,
        dshVersion: version,
        mode: 'native',
        caseId,
        backend: (target.backends as string[])[0],
        scratchRoot: join(root, `scratch-${caseId}`),
        home: join(root, `home-${caseId}`),
        env: process.env,
        runtime: { versions: {} },
      })
      expect(result.status).toBe('blocked')
      expect(result.checks.some(item => item.result === 'pass')).toBe(false)
      expect(result.checks.every(item => item.result === 'not-run' || item.result === 'fail')).toBe(true)
      expect(result.observation).not.toMatch(/unsupported web case/u)
      const platforms = casePlatforms(caseId) ?? []
      if (!platforms.includes(process.platform)) {
        expect(result.observation).toMatch(/requires/u)
      } else {
        expect(result.observation).toMatch(/exact DSH CLI runtime|preconditions|isolated|artifact/u)
      }
    }
  })

  it('blocks an explicitly unsupported case and enforces exact alpha4 and rc5 lanes', async () => {
    const root = scratch('cert-web-reject-')
    const artifact = makeArtifact(root)
    const base = {
      root,
      target: webTarget(),
      artifactName: artifact.name,
      artifact,
      version: WEB_RC5_VERSION,
      dshVersion: WEB_RC5_VERSION,
      mode: 'native',
      backend: (webTarget().backends as string[])[0],
      scratchRoot: join(root, 'scratch'),
      home: join(root, 'home'),
      env: process.env,
      runtime: { versions: {} },
    }
    const unsupported = await webRunCase({ ...base, caseId: 'ACC-HOST-003' })
    expect(unsupported.status).toBe('blocked')
    expect(unsupported.observation).toMatch(/unsupported web case ACC-HOST-003/u)

    const rc5ForAlpha = await webRunCase({ ...base, caseId: 'ACC-HOST-025' })
    expect(rc5ForAlpha.status).toBe('blocked')
    expect(rc5ForAlpha.observation).toMatch(/exact version 0\.2\.3-alpha\.4/u)

    const alphaTarget = webTarget(process.platform, WEB_ALPHA4_VERSION)
    const alphaWithRc5 = await webRunCase({
      ...base,
      target: alphaTarget,
      caseId: 'ACC-HOST-025',
      version: WEB_RC5_VERSION,
    })
    expect(alphaWithRc5.status).toBe('blocked')
    expect(alphaWithRc5.observation).toMatch(/exact version 0\.2\.3-alpha\.4/u)

    const rc5CaseOnAlpha = await webRunCase({
      ...base,
      target: alphaTarget,
      caseId: 'ACC-HOST-001',
      version: WEB_ALPHA4_VERSION,
    })
    expect(rc5CaseOnAlpha.status).toBe('blocked')
    expect(rc5CaseOnAlpha.observation).toMatch(/exact version 0\.2\.2-rc\.5/u)

    const supportCaseNoMatrixVersion = await webRunCase({
      ...base,
      target: webTarget(process.platform, 'support-matrix'),
      caseId: 'ACC-PLAT-013',
      version: '9.9.9',
    })
    expect(supportCaseNoMatrixVersion.status).toBe('blocked')
    expect(supportCaseNoMatrixVersion.observation).toMatch(/29-version support matrix/u)
  })
})

describe('Web remote backend proof contracts', () => {
  it('selects only the requested remote backend and maps fixed check IDs', () => {
    expect(WEB_BACKEND_CHECKS).toEqual({
      openssh: ['web-backend-openssh-available', 'web-backend-openssh-peer-refused'],
      'ssh-sftp': ['web-backend-ssh-sftp-read', 'web-backend-ssh-sftp-deny'],
      'wsl-bridge': ['web-backend-wsl-bridge-read', 'web-backend-wsl-bridge-deny', 'web-backend-wsl-bridge-stale'],
    })
    expect(webBackendCheckIds('openssh')).toEqual(['web-backend-openssh-available', 'web-backend-openssh-peer-refused'])
    expect(webBackendCheckIds('ssh-sftp')).toEqual(['web-backend-ssh-sftp-read', 'web-backend-ssh-sftp-deny'])
    expect(webBackendCheckIds('wsl-bridge')).toEqual([
      'web-backend-wsl-bridge-read', 'web-backend-wsl-bridge-deny', 'web-backend-wsl-bridge-stale',
    ])
    for (const backend of ['bwrap', 'landlock', 'sqlite-wal', 'windows-acl', 'named-pipe', undefined]) {
      expect(webBackendCheckIds(backend as string | undefined)).toEqual([])
    }
  })

  it('requires real tools, guest fixtures and platforms for remote backend preflight', () => {
    const root = scratch('cert-web-backend-prereq-')
    const bin = join(root, 'bin')
    const wslBin = join(root, 'wsl-bin')
    const emptyBin = join(root, 'empty-bin')
    for (const directory of [bin, wslBin, emptyBin]) mkdirSync(directory)
    for (const tool of ['ssh', 'sshd', 'ssh-keygen']) writeFileSync(join(bin, tool), '#!/bin/sh\nexit 0\n')
    writeFileSync(join(wslBin, 'wsl.exe'), 'binary')

    expect(webBackendPrerequisite({ backend: 'bwrap', target: { platform: 'linux' } }, { PATH: '' })).toBeUndefined()
    expect(webBackendPrerequisite({ backend: 'openssh', target: { platform: 'linux' } }, { PATH: '' }))
      .toMatch(/OpenSSH ssh client on linux/u)
    expect(webBackendPrerequisite({ backend: 'ssh-sftp', target: { platform: 'linux' } }, { PATH: '' }))
      .toMatch(/OpenSSH loopback tools unavailable/u)
    expect(webBackendPrerequisite({ backend: 'wsl-bridge', target: { platform: 'linux' } }, { PATH: '' }))
      .toMatch(/requires win32/u)
    if (process.platform !== 'win32') {
      // POSIX PATH separators cannot be simulated with Windows drive paths.
      expect(webBackendPrerequisite({ backend: 'openssh', target: { platform: 'linux' } }, { PATH: bin })).toBeUndefined()
      expect(webBackendPrerequisite({ backend: 'ssh-sftp', target: { platform: 'linux' } }, { PATH: bin })).toBeUndefined()
    }

    const winTarget = { platform: 'win32' }
    expect(webBackendPrerequisite({ backend: 'openssh', target: winTarget }, { PATH: bin })).toBeUndefined()
    expect(webBackendPrerequisite({ backend: 'ssh-sftp', target: winTarget }, { PATH: bin }))
      .toMatch(/Windows guest fixture: S66_WINDOWS_GUEST/u)
    expect(webBackendPrerequisite({ backend: 'ssh-sftp', target: winTarget }, { PATH: bin, S66_WINDOWS_GUEST: '{not json' }))
      .toMatch(/not valid JSON/u)
    const guest = {
      config: '/tmp/guest-config',
      sample: '/var/lib/s66-readonly/' + 'a'.repeat(64),
      digest: 'b'.repeat(64),
      hostKey: 'SHA256:fixture',
      port: 32223,
    }
    expect(webBackendPrerequisite({ backend: 'ssh-sftp', target: winTarget }, { PATH: bin, S66_WINDOWS_GUEST: JSON.stringify(guest) }))
      .toBeUndefined()
    expect(webBackendPrerequisite({ backend: 'ssh-sftp', target: winTarget }, { PATH: bin, S66_WINDOWS_GUEST: JSON.stringify({ ...guest, sample: '/tmp/not-readonly' }) }))
      .toMatch(/guest\.sample/u)

    expect(webBackendPrerequisite({ backend: 'wsl-bridge', target: winTarget }, { PATH: wslBin, S66_WINDOWS_GUEST: JSON.stringify(guest) }))
      .toMatch(/guest\.ubuntu/u)
    const bridgeGuest = {
      ...guest,
      ubuntu: { node: '/usr/local/bin/node', ssh: '/usr/bin/ssh', bridge: { configured: true } },
    }
    expect(webBackendPrerequisite({ backend: 'wsl-bridge', target: winTarget }, { PATH: wslBin, S66_WINDOWS_GUEST: JSON.stringify(bridgeGuest) }))
      .toBeUndefined()
    expect(webBackendPrerequisite({ backend: 'wsl-bridge', target: winTarget }, { PATH: emptyBin, S66_WINDOWS_GUEST: JSON.stringify(bridgeGuest) }))
      .toMatch(/wsl\.exe/u)
  })

  it('reports missing remote prerequisites through web preflight and blocks runCase', async () => {
    const root = scratch('cert-web-backend-preflight-')
    const artifact = makeArtifact(root)
    const target = { ...webTarget(), backends: ['openssh', 'ssh-sftp', 'wsl-bridge'] }
    const base = {
      target,
      artifactName: artifact.name,
      artifact,
      version: WEB_RC5_VERSION,
      dshVersion: WEB_RC5_VERSION,
      mode: 'native',
      backend: 'openssh',
      env: { PATH: '' },
      runtime: { versions: {} },
    }
    const opensshPreflight = await webPreflight(base)
    expect(opensshPreflight.ok).toBe(false)
    expect(opensshPreflight.reasons).toEqual(expect.arrayContaining([
      expect.stringMatching(/backend openssh requires a real OpenSSH ssh client/u),
    ]))
    const sftpPreflight = await webPreflight({ ...base, backend: 'ssh-sftp' })
    expect(sftpPreflight.reasons.join('\n')).toMatch(process.platform === 'win32'
      ? /backend ssh-sftp requires a real Windows guest fixture/u
      : /backend ssh-sftp requires OpenSSH loopback tools unavailable/u)
    const bridgePreflight = await webPreflight({ ...base, backend: 'wsl-bridge' })
    expect(bridgePreflight.reasons.join('\n')).toMatch(process.platform === 'win32'
      ? /S66_WINDOWS_GUEST|wsl\.exe/u
      : /backend wsl-bridge requires win32, got/u)

    const blockedCase = await webRunCase({
      root,
      target,
      artifactName: artifact.name,
      artifact,
      version: WEB_RC5_VERSION,
      dshVersion: WEB_RC5_VERSION,
      mode: 'native',
      caseId: 'ACC-PLAT-018',
      backend: 'openssh',
      scratchRoot: join(root, 'scratch'),
      home: join(root, 'home'),
      env: { PATH: '' },
      runtime: { versions: {} },
    })
    expect(blockedCase.status).toBe('blocked')
    expect(blockedCase.checks.every(item => item.result !== 'pass')).toBe(true)
    expect(blockedCase.observation).toMatch(/backend openssh requires a real OpenSSH ssh client/u)
  })
})

describe('Web platform probe contracts', () => {
  it('requires full Landlock enforcement for both probes', () => {
    for (const value of ['full', 'partial', 'unusable', true, undefined]) {
      expect(fullLandlockProbe({ probe: () => value }, 'launcher')).toBe(value === 'full')
    }
    expect(fullLandlockProbe({ probe: () => { throw new Error('missing') } }, 'launcher')).toBe(false)
  })

  it('loads the lease from the installed bundle entry in the child', () => {
    const script = leaseHolderScript('store.lease', 'installed')
    expect(script).toContain(JSON.stringify(join('installed', 'lib/index.js')))
    expect(script).toContain('RegistryAuthorityLease.acquire')
  })
})


it('observes missing versus empty storage, equal-size rewrites and incomplete snapshot denial', () => {
  const root = mkdtempSync(join(tmpdir(), 'web-observation-'))
  try {
    const store = join(root, 'registry')
    const missing = snapshotTree(store)
    mkdirSync(store)
    expect(snapshotTree(store)).not.toEqual(missing)
    const file = join(store, 'receipt')
    writeFileSync(file, 'first')
    const before = snapshotTree(store)
    writeFileSync(file, 'other')
    expect(snapshotTree(store)).not.toEqual(before)
    mkdirSync(join(store, 'a/b/c/d/e/f/g/h'), { recursive: true })
    expect(() => snapshotTree(store)).toThrow(/incomplete side-effect snapshot/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('requires the frozen list denial code and absence of authority data in the entire envelope', () => {
  const denied = (code: string, extra = {}) => ({ status: 200, rpcId: 'request', body: { type: 'server-response', rpcId: 'request', result: { ok: false, error: { code, message: 'denied', details: {} } }, ...extra } })
  for (const code of ['invalid-arguments', 'session-stale']) {
    expect(frozenListDenial(denied(code))).toBe(true)
    expect(frozenListDenial({ ...denied(code), status: 405 })).toBe(false)
    expect(frozenListDenial(denied(code, { rpcId: 'other' }))).toBe(false)
    expect(frozenListDenial(denied(code, { type: 'client-request' }))).toBe(false)
    for (const error of [{ code }, { code, message: 'denied', details: [] }, { code, details: {} }]) {
      expect(frozenListDenial(denied(code, { result: { ok: false, error } }))).toBe(false)
    }
    expect(frozenListDenial(denied(code, { details: { markers: [1] } }))).toBe(false)
    for (const key of ['roots', 'rows', 'grant', 'receipt', 'marker']) {
      expect(frozenListDenial(denied(code, { nested: { [key]: 'unexpected' } }))).toBe(false)
    }
  }
  expect(frozenListDenial(denied('panel/bad-request'))).toBe(false)
  expect(frozenListDenial({ status: 405 })).toBe(false)
})
