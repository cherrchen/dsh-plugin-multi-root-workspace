import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as supervisor from '../../scripts/lib/certification-execution.mjs'
import {
  CASE_PLATFORM,
  HOST,
  SUPPORTED_CASES,
  buildCliChildEnv,
  cleanCliEnv,
  digestFileMap,
  evaluateDumpConfig,
  evaluateEnglishCommandText,
  findExecutable,
  preflight,
  probeSshRefusal,
  readTarballFilesSync,
  registryContainsPath,
  runCase,
  runInspect,
  runtimeEntryFor,
  stageArtifactTarball,
  verifyCliInstalledPlugin,
} from '../../scripts/lib/certification-drivers/cli.mjs'

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratchBase(): string {
  const home = resolve(homedir())
  const candidates = [process.env.DSH_TEST_SCRATCH_ROOT, tmpdir(), process.env.RUNNER_TEMP]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    const resolved = resolve(candidate)
    if (resolved !== home && !resolved.startsWith(`${home}${sep}`)) return resolved
  }
  return tmpdir()
}

function scratch(prefix = 'cert-cli-'): string {
  const root = mkdtempSync(join(scratchBase(), prefix))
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

function createTgz(files: Record<string, string | Buffer>): Buffer {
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

const PLUGIN = '@dsh-electron/dsh-plugin-multi-root-workspace'
const VERSION = '0.1.26'
const DSH_VERSION = '0.2.2-rc.5'

interface ArtifactFixture {
  name: string
  version: string
  tarball: string
  tarballSha256: string
  bytes: number
}

function artifactFixture(root: string, options: { name?: string; version?: string; extraFiles?: Record<string, string> } = {}): ArtifactFixture {
  const name = options.name ?? PLUGIN
  const version = options.version ?? VERSION
  const tarball = join(root, 'plugin.tgz')
  const files: Record<string, string> = {
    'package/package.json': `${JSON.stringify({ name, version, exports: { '.': './lib/index.js' } }, null, 2)}\n`,
    'package/lib/index.js': 'export const marker = "packed"\n',
    ...(options.extraFiles ?? {}),
  }
  const bytes = createTgz(files)
  writeFileSync(tarball, bytes)
  return {
    name,
    version,
    tarball,
    tarballSha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
  }
}

function fakeCli(root: string, exitCode = 0): string {
  const file = join(root, 'fake-cli.mjs')
  writeFileSync(file, `process.exit(${exitCode})\n`)
  return file
}

function fakePnpmDir(root: string): string {
  const dir = join(root, 'bin')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'pnpm')
  writeFileSync(file, '#!/bin/sh\nexit 0\n')
  chmodSync(file, 0o755)
  if (process.platform === 'win32') writeFileSync(join(dir, 'pnpm.CMD'), '@echo off\r\nexit /b 0\r\n')
  return dir
}

function target(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'CT-cli-fixture',
    host: 'cli',
    platform: process.platform,
    dshVersion: `dsh-${DSH_VERSION}`,
    artifact: 'dsh',
    modes: ['native', 'enhanced'],
    backends: ['sqlite-wal'],
    ...overrides,
  }
}

function contextFixture(options: {
  root?: string
  caseId?: string
  version?: string
  overrides?: Record<string, unknown>
  artifactOverrides?: Partial<ArtifactFixture>
  runtimeVersions?: Record<string, { cli: string; version: string }>
  env?: Record<string, string | undefined>
  home?: string
  scratchRoot?: string
} = {}) {
  const root = options.root ?? scratch()
  const artifact = { ...artifactFixture(root), ...(options.artifactOverrides ?? {}) }
  const cli = fakeCli(root)
  const version = options.version ?? DSH_VERSION
  const runtimeVersions = options.runtimeVersions ?? { [DSH_VERSION]: { cli, version: DSH_VERSION } }
  const scratchRoot = options.scratchRoot ?? scratch('cert-cli-run-')
  const home = options.home ?? join(scratchRoot, 'home')
  const targetValue = target(options.overrides)
  return {
    root,
    artifact,
    cli,
    context: {
      root,
      target: targetValue,
      artifactName: artifact.name,
      artifact,
      version,
      dshVersion: version,
      mode: 'native',
      caseId: options.caseId ?? 'ACC-HOST-019',
      obligations: [],
      backend: (targetValue.backends as string[])[0],
      scratchRoot,
      home,
      env: options.env ?? { PATH: `${fakePnpmDir(root)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}` },
      runtime: { versions: runtimeVersions },
    },
  }
}

describe('CLI certified case coverage', () => {
  it('publishes exactly the 21 required CLI cases and their platform requirements', () => {
    expect(HOST).toBe('cli')
    expect(SUPPORTED_CASES).toHaveLength(21)
    expect([...SUPPORTED_CASES]).toEqual([
      'ACC-HOST-005', 'ACC-HOST-019', 'ACC-HOST-022', 'ACC-HOST-025',
      'ACC-PLAT-001', 'ACC-PLAT-002', 'ACC-PLAT-003', 'ACC-PLAT-004', 'ACC-PLAT-005',
      'ACC-PLAT-006', 'ACC-PLAT-007', 'ACC-PLAT-008', 'ACC-PLAT-009', 'ACC-PLAT-010',
      'ACC-PLAT-011', 'ACC-PLAT-012', 'ACC-PLAT-013', 'ACC-PLAT-014', 'ACC-PLAT-015',
      'ACC-PLAT-017', 'ACC-PLAT-018',
    ])
    expect(CASE_PLATFORM['ACC-PLAT-001']).toBe('linux')
    expect(CASE_PLATFORM['ACC-PLAT-004']).toBe('win32')
    expect(CASE_PLATFORM['ACC-PLAT-009']).toBe('darwin')
    expect(CASE_PLATFORM['ACC-PLAT-017']).toBe('win32')
    expect(CASE_PLATFORM['ACC-PLAT-018']).toBe('darwin')
    expect(CASE_PLATFORM['ACC-HOST-019']).toBeUndefined()
  })
})

describe('CLI artifact and identity helpers', () => {
  it('reads packed tarball members and verifies installed file content against the tarball', () => {
    const root = scratch()
    const artifact = artifactFixture(root)
    const files = readTarballFilesSync(artifact.tarball)
    expect([...files.keys()].sort()).toEqual(['lib/index.js', 'package.json'])
    expect(digestFileMap(files).count).toBe(2)

    const profileDir = join(root, 'profiles', 'headless')
    const packageDir = join(profileDir, 'node_modules', ...PLUGIN.split('/'))
    mkdirSync(join(packageDir, 'lib'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
      dependencies: { [PLUGIN]: VERSION },
      dsh: { profile: { bundles: [PLUGIN] } },
    })}\n`)
    writeFileSync(join(packageDir, 'package.json'), files.get('package.json') as Buffer)
    writeFileSync(join(packageDir, 'lib', 'index.js'), files.get('lib/index.js') as Buffer)

    const ok = verifyCliInstalledPlugin(profileDir, { name: PLUGIN, version: VERSION, tarball: artifact.tarball })
    expect(ok.ok).toBe(true)
    expect(ok.contentFiles).toEqual({ tarball: 2, installed: 2 })
    expect(ok.contentDigest).toBe(ok.tarballContentDigest)

    // Without a tarball the legacy sync identity check still works.
    expect(verifyCliInstalledPlugin(profileDir, { name: PLUGIN, version: VERSION }).ok).toBe(true)

    // Tampered installed content must fail the packed-content proof.
    writeFileSync(join(packageDir, 'lib', 'index.js'), 'export const marker = "tampered"\n')
    const tampered = verifyCliInstalledPlugin(profileDir, { name: PLUGIN, version: VERSION, tarball: artifact.tarball })
    expect(tampered.ok).toBe(false)
    expect(tampered.reasons.join('\n')).toMatch(/content differs from packed artifact/u)

    // Restoring content but adding an extra file also fails.
    writeFileSync(join(packageDir, 'lib', 'index.js'), files.get('lib/index.js') as Buffer)
    writeFileSync(join(packageDir, 'extra.js'), 'export {}\n')
    const extra = verifyCliInstalledPlugin(profileDir, { name: PLUGIN, version: VERSION, tarball: artifact.tarball })
    expect(extra.ok).toBe(false)
    expect(extra.reasons.join('\n')).toMatch(/unexpected installed file extra\.js/u)

    // pnpm metadata inside the installed tree is ignored for the content proof.
    mkdirSync(join(packageDir, 'node_modules', 'peer'), { recursive: true })
    writeFileSync(join(packageDir, 'node_modules', 'peer', 'index.js'), '')
    rmSync(join(packageDir, 'extra.js'))
    expect(verifyCliInstalledPlugin(profileDir, { name: PLUGIN, version: VERSION, tarball: artifact.tarball }).ok).toBe(true)
  })

  it('stages a byte-identical short-path copy and rejects manifest digest mismatch', () => {
    const root = scratch()
    const artifact = artifactFixture(root)
    const staged = stageArtifactTarball(artifact)
    try {
      expect(staged.ok).toBe(true)
      expect(staged.sha256).toBe(artifact.tarballSha256)
      expect(staged.bytes).toBe(artifact.bytes)
      expect(staged.staged).not.toContain(root)
      expect(readFileSync(staged.staged).equals(readFileSync(artifact.tarball))).toBe(true)
    } finally {
      if (staged.directory !== undefined) rmSync(staged.directory, { recursive: true, force: true })
    }
    const mismatch = stageArtifactTarball({ ...artifact, tarballSha256: '0'.repeat(64) })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.reasons.join('\n')).toMatch(/sha256 differs/u)
  })

  it('strips model credentials and pins DSH_HOME in CLI child environments', () => {
    const env = buildCliChildEnv({
      home: '/tmp/isolated-home',
      env: {
        PATH: '/usr/bin',
        HOME: '/real/home',
        DEEPSEEK_API_KEY: 'secret-key',
        DEEPSEEK_BASE_URL: 'https://example.invalid',
        DEEPSEEK_API_KEY_FILE: '/secret/key',
        DSH_TOKEN: 'token',
        KEEP_ME: 'yes',
      },
    })
    expect(env.DSH_HOME).toBe('/tmp/isolated-home')
    expect(env.DSH_TELEMETRY_DISABLED).toBe('1')
    expect(env.DSH_PERMISSION_MODE).toBe('workspace-write')
    expect(env.KEEP_ME).toBe('yes')
    for (const key of ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_API_KEY_FILE', 'DSH_TOKEN']) {
      expect(env[key]).toBeUndefined()
    }
  })

  it('locates executable tools from an explicit PATH and rejects empty environments', () => {
    const root = scratch()
    const dir = fakePnpmDir(root)
    expect(findExecutable('pnpm', { PATH: dir })).toBe(join(dir, 'pnpm'))
    expect(findExecutable('pnpm', { PATH: root })).toBeUndefined()
  })
})

describe('CLI preflight and exact-axis validation', () => {
  it('accepts one exact matching target/runtime/artifact and rejects mismatched axes', async () => {
    const fixture = contextFixture()
    const base = {
      target: fixture.context.target,
      mode: 'native',
      backend: 'sqlite-wal',
      version: DSH_VERSION,
      artifactName: fixture.artifact.name,
      artifact: fixture.artifact,
      caseId: 'ACC-HOST-019',
      runtime: fixture.context.runtime,
      env: fixture.context.env,
    }
    const ok = await preflight(base)
    expect(ok.ok).toBe(true)
    expect(ok.details.tools.pnpm).toBeTruthy()

    expect((await preflight({ ...base, backend: 'bwrap' })).ok).toBe(false)
    expect((await preflight({ ...base, mode: 'enhanced', target: target({ modes: ['native'] }) })).ok).toBe(false)
    expect((await preflight({ ...base, version: '0.2.3-alpha.4' })).reasons.join('\n')).toMatch(/differs from target|runtime/u)
    expect((await preflight({ ...base, caseId: 'ACC-HOST-999', target: target({ host: 'web' }) })).ok).toBe(false)
    expect((await preflight({ ...base, target: target({ artifact: 'dsh-electron' }) })).ok).toBe(false)
    expect((await preflight({ ...base, target: target({ platform: process.platform === 'darwin' ? 'linux' : 'darwin' }) })).ok).toBe(false)
    const wrongRuntime = await preflight({
      ...base,
      runtime: { versions: { [DSH_VERSION]: { cli: fixture.cli, version: '0.2.3-alpha.4' } } },
    })
    expect(wrongRuntime.ok).toBe(false)
    expect(wrongRuntime.reasons.join('\n')).toMatch(/version mismatch/u)
    expect((await preflight({ ...base, env: { PATH: '' } })).reasons.join('\n')).toMatch(/pnpm is not available/u)
  })

  it('requires all 29 exact support-matrix runtimes and exact context version membership', async () => {
    const fixture = contextFixture()
    const versions = [
      '0.1.5-rc.2', '0.1.6-alpha.1', '0.1.6-alpha.2', '0.1.7-alpha.1', '0.1.7-alpha.2',
      '0.1.7-rc.1', '0.1.7-rc.2', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.1',
      '0.2.1-alpha.2', '0.2.1-alpha.3', '0.2.1-alpha.4', '0.2.1-alpha.5', '0.2.1-rc.1',
      '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5', '0.2.2-alpha.2',
      '0.2.2-alpha.3', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4',
      '0.2.2-rc.5', '0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4',
    ]
    const runtime = { versions: Object.fromEntries(versions.map(version => [version, { cli: fixture.cli, version }])) }
    const matrixTarget = target({ dshVersion: 'support-matrix' })
    const base = {
      target: matrixTarget,
      mode: 'native',
      backend: 'sqlite-wal',
      version: '0.2.3-alpha.4',
      artifactName: fixture.artifact.name,
      artifact: fixture.artifact,
      caseId: 'ACC-PLAT-014',
      runtime,
      env: fixture.context.env,
    }
    const ok = await preflight(base)
    expect(ok.ok).toBe(true)
    const partial = { ...runtime, versions: Object.fromEntries(Object.entries(runtime.versions).slice(0, 28)) }
    expect((await preflight({ ...base, runtime: partial })).reasons.join('\n')).toMatch(/requires all 29 exact/u)
    expect((await preflight({ ...base, version: '0.9.9' })).reasons.join('\n')).toMatch(/not an exact runtime/u)
  })

  it('resolves exact runtime entries without cross-version fallback', () => {
    const cli = '/tmp/fake-dsh-cli.js'
    expect(runtimeEntryFor({ version: 'dsh-0.2.2-rc.5', runtime: { versions: { '0.2.2-rc.5': { cli, version: '0.2.2-rc.5' } } } }))
      .toEqual({ cli, version: '0.2.2-rc.5' })
    expect(runtimeEntryFor({ version: '0.2.3-alpha.4', runtime: { versions: { '0.2.2-rc.5': { cli, version: '0.2.2-rc.5' } } } })).toBeUndefined()
    expect(runtimeEntryFor({ version: '0.2.2-rc.5', runtime: { versions: { '0.2.2-rc.5': { cli, version: '0.2.3-alpha.4' } } } })).toBeUndefined()
  })
})

describe('CLI command output evaluator', () => {
  it('accepts English empty state while rejecting localized text, home leaks and raw stacks', () => {
    const home = '/var/folders/isolated/dsh-home'
    expect(evaluateEnglishCommandText(
      'Workspace root (primary; access follows the current sandbox mode): /tmp/ws\nNo additional roots. Add one with /workspace-folders add <absolute path>.',
      { expectEmpty: true, home },
    ).ok).toBe(true)
    expect(evaluateEnglishCommandText('No additional roots. Add one with /workspace-folders add <absolute path>.', { expectEmpty: true, home: home }).ok).toBe(true)
    expect(evaluateEnglishCommandText('没有附加根', { home }).ok).toBe(false)
    expect(evaluateEnglishCommandText(`Root registry unavailable: ${home}/storages`, { home }).reasons.join('\n')).toMatch(/home path/u)
    expect(evaluateEnglishCommandText('TypeError: boom\n    at foo (x.js:1:1)', { home }).ok).toBe(false)
    expect(evaluateEnglishCommandText('', { expectEmpty: true, home }).ok).toBe(false)
  })

  const coldDump = [
    '- { id: sandbox, name: "@deepseek-ai/dsh-sandbox-local" }',
    '- { id: fs-sandbox, name: "@deepseek-ai/dsh-fs-sandbox" }',
    '- id: multi-root-compat',
    "  name: '@dsh-electron/dsh-plugin-multi-root-workspace/compat'",
    '- id: multi-root-client',
    "  name: '@dsh-electron/dsh-plugin-multi-root-workspace'",
    '- id: multi-root-auto-review',
    "  name: '@dsh-electron/dsh-plugin-multi-root-workspace/auto-review'",
    '  disabled: true',
    '  required: true',
  ].join('\n')

  it.each([
    ['ACC-HOST-019', DSH_VERSION, false, 'unconfirmed'],
    ['ACC-HOST-019', '0.2.3-alpha.4', false, 'recovered'],
    ['ACC-HOST-025', '0.2.3-alpha.4', false, 'throws'],
    ['ACC-HOST-019', DSH_VERSION, false],
    ['ACC-HOST-019', '0.2.3-alpha.4', false],
    ['ACC-HOST-025', '0.2.3-alpha.4', false],
    ['ACC-HOST-019', DSH_VERSION, true],
    ['ACC-HOST-025', '0.2.3-alpha.4', true],
  ] as const)('keeps %s %s cancellation independent of managed proof (write=%s) [row %#]', async (caseId, version, write, stopFailure) => {
    const { context, artifact, cli } = contextFixture({ caseId, version, overrides: { dshVersion: 'dsh-' + version } })
    context.runtime.versions = { [version]: { cli, version } }
    const profile = join(context.home, 'profiles', 'headless')
    const dir = join(profile, 'node_modules', ...PLUGIN.split('/'))
    mkdirSync(join(dir, 'lib'), { recursive: true })
    const files = readTarballFilesSync(artifact.tarball)
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      dependencies: { [PLUGIN]: VERSION }, dsh: { profile: { bundles: [PLUGIN] } },
    }))
    writeFileSync(join(dir, 'package.json'), files.get('package.json') as Buffer)
    writeFileSync(join(dir, 'lib', 'index.js'), files.get('lib/index.js') as Buffer)
    writeFileSync(cli, `
      if (process.argv.includes('--dump-config')) console.log(${JSON.stringify(coldDump)})
      if (process.argv.includes('--version')) console.log(${JSON.stringify(version)})
      if (process.argv.at(-1) === '-') {
        if (${write}) (await import('node:fs')).writeFileSync('marker', 'unexpected')
        process.stdin.resume()
      }
    `)
    const stop = vi.fn().mockRejectedValueOnce(new Error('first stop failed'))
    if (stopFailure) {
      if (stopFailure === 'throws') stop.mockRejectedValueOnce(new Error('retry failed'))
      else stop.mockResolvedValueOnce({ ok: true })
      vi.spyOn(supervisor, 'startSupervisedProcess').mockReturnValueOnce({
        stop, exitInfo: () => stopFailure === 'recovered' && stop.mock.calls.length === 2 ? { code: 1 } : undefined,
      } as unknown as ReturnType<typeof supervisor.startSupervisedProcess>)
    }
    const result = await runCase({
      ...context, managed: { session: 'another-session', installed: true },
      managedSource: { inspectManagedEvidence() { throw new Error('untrusted source') } },
    })
    for (const id of ['installed-identity', 'dump-config-plugin-rows', 'exact-runtime-version']) {
      expect(result.checks, result.observation).toContainEqual(expect.objectContaining({ id, result: 'pass' }))
    }
    if (stopFailure) {
      expect(stop).toHaveBeenCalledTimes(2)
      expect(stop).toHaveBeenNthCalledWith(2, { retry: true })
      expect(result.infrastructureFailure).toBe(true)
      expect(result.status).toBe('fail')
      expect(result.observation).toContain('first stop failed')
      expect(result.cleanup).toEqual({
        ok: false, processStopped: stopFailure === 'recovered',
        errors: stopFailure === 'recovered' ? ['first stop failed'] : ['first stop failed', stopFailure === 'throws' ? 'retry failed' : 'process exit unconfirmed'],
      })
      return
    }
    const prefix = caseId === 'ACC-HOST-025' ? 'alpha4-' : ''
    expect(result.checks).toContainEqual(expect.objectContaining({
      id: prefix + 'cancelled-headless-no-side-effect', result: write ? 'fail' : 'pass', zeroSideEffect: !write,
    }))
    expect(result.status).toBe(write ? 'fail' : 'blocked')
    expect(result.observation).toContain(write ? prefix + 'cancelled-headless-no-side-effect' : 'independent managed CLI observations unavailable')
    expect(result.events.some(item => item.result === 'not-run')).toBe(!write)
    expect(result.checks.filter(item => item.capabilities && item.result === 'pass')).toEqual([])
    expect(result.checks.some(item => item.id.startsWith('capability-'))).toBe(false)
    expect(result.events.some(item => item.kind === 'managed-observation')).toBe(false)
  })

  it.each([['ACC-HOST-019', '0.2.1-rc.1'], ['ACC-HOST-025', DSH_VERSION]])('blocks %s outside its pins', async (caseId, version) => {
    const { context } = contextFixture({ caseId, version, overrides: { dshVersion: 'dsh-' + version } })
    const result = await runCase(context)
    expect(result.status).toBe('blocked')
    expect(result.observation).toContain(caseId)
    expect(result.checks).toEqual([])
    expect(result.events.at(-1)?.result).toBe('not-run')
  })

  it('requires the cold Native composition, not a historical patch or matching text', () => {
    const dump = coldDump
    expect(evaluateDumpConfig(PLUGIN, dump)).toEqual({ ok: true, missing: [] })
    expect(evaluateDumpConfig('other-plugin', dump).ok).toBe(false)
    for (const invalid of [
      `${dump}\n- { id: multi-root-registry, name: '${PLUGIN}/registry' }`,
      `${dump}\n- { id: renamed, name: 'dsh-plugin-multi-root-workspace/registry' }`,
      `${dump}\n- { id: multi-root-client, name: '${PLUGIN}' }`,
      dump.replace('disabled: true', 'disabled: false'),
      dump.replace('required: true', 'required: false'),
      dump.replace('id: sandbox', 'id: sandbox, disabled: true'),
      dump.replace('dsh-fs-sandbox', 'other'),
      dump.replace('multi-root-client', 'wrong # multi-root-client'),
      dump.replace('/compat', '/registry'),
      dump.replace('id: multi-root-client', 'id: multi-root-client\n  disabled: true'),
      dump + '\n- [',
    ]) expect(evaluateDumpConfig(PLUGIN, invalid).ok).toBe(false)
  })
})

describe('CLI installed probe resolution and ssh probe', () => {
  it('compares canonical Registry paths directly across Windows and POSIX', () => {
    for (const path of [String.raw`C:\Users\runner\workspace`, '/tmp/workspace']) {
      expect(registryContainsPath([{ path }], path)).toBe(true)
      expect(registryContainsPath([{ path: path + '-other' }], path)).toBe(false)
      expect(registryContainsPath(null, path)).toBe(false)
    }
  })

  it('resolves installed plugin peer imports from the exact runtime in inspect probes', async () => {
    const root = scratch()
    const runtimeDir = join(root, 'runtime')
    mkdirSync(join(runtimeDir, 'lib'), { recursive: true })
    writeFileSync(join(runtimeDir, 'package.json'), `${JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION, type: 'module' })}\n`)
    writeFileSync(join(runtimeDir, 'lib', 'bin.js'), 'process.exit(0)\n')
    const peerDir = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-test-peer')
    mkdirSync(peerDir, { recursive: true })
    writeFileSync(join(peerDir, 'package.json'), `${JSON.stringify({ name: '@deepseek-ai/dsh-test-peer', version: '1.0.0', type: 'module', main: 'index.js' })}\n`)
    writeFileSync(join(peerDir, 'index.js'), 'export const peerValue = 42\n')

    const pluginDir = join(root, 'profiles', 'headless', 'node_modules', '@dsh-electron', 'dsh-plugin-multi-root-workspace')
    mkdirSync(join(pluginDir, 'lib'), { recursive: true })
    writeFileSync(join(pluginDir, 'package.json'), `${JSON.stringify({ name: PLUGIN, version: VERSION, type: 'module' })}\n`)
    writeFileSync(
      join(pluginDir, 'lib', 'registry.js'),
      "import { peerValue } from '@deepseek-ai/dsh-test-peer'\nexport async function nativeHostAvailability() { return { available: peerValue === 42, peerValue } }\n",
    )

    const scratchRoot = join(root, 'scratch')
    const home = join(scratchRoot, 'home')
    mkdirSync(home, { recursive: true })
    const inspect = await runInspect(
      { scratchRoot, home, workspace: scratchRoot, pluginRoot: pluginDir },
      { cli: join(runtimeDir, 'lib', 'bin.js'), packageRoot: runtimeDir, version: DSH_VERSION },
      join(pluginDir, 'lib', 'registry.js'),
      'nativeHostAvailability',
      cleanCliEnv(process.env),
      { timeoutMs: 30_000, maxLogBytes: 1024 * 1024 },
    )
    expect(inspect.ok).toBe(true)
    expect(inspect.output?.observations).toEqual({ available: true, peerValue: 42 })
  })

  it.skipIf(process.platform === 'win32')('refuses an unresolvable ssh peer without duplicate mkdir failure', async () => {
    const root = scratch()
    const scratchRoot = join(root, 'scratch')
    const home = join(scratchRoot, 'home')
    mkdirSync(home, { recursive: true })
    const fakeSsh = join(root, 'fake-ssh')
    writeFileSync(fakeSsh, '#!/bin/sh\nprintf "ssh: Could not resolve hostname\\n" >&2\nexit 255\n')
    chmodSync(fakeSsh, 0o755)
    const refusal = await probeSshRefusal(
      { scratchRoot, home },
      fakeSsh,
      cleanCliEnv(process.env),
      { timeoutMs: 10_000, maxLogBytes: 1024 * 1024 },
    )
    expect(refusal).toEqual(expect.objectContaining({ refused: true, code: 255, zeroSideEffect: true }))
  })
})

describe('CLI runCase negative and blocked paths', () => {
  it('blocks unsupported cases, wrong axes, non-isolated homes and missing runtimes without fake passes', async () => {
    const unsupported = contextFixture({ caseId: 'ACC-HOST-999' })
    const unsupportedResult = await runCase(unsupported.context)
    expect(unsupportedResult.status).toBe('blocked')
    expect(unsupportedResult.checks.every(item => item.result !== 'pass')).toBe(true)

    const wrongBackend = contextFixture({ caseId: 'ACC-HOST-019' })
    wrongBackend.context.backend = 'bwrap'
    expect((await runCase(wrongBackend.context)).status).toBe('blocked')

    const nonLinuxPlatformCase = process.platform === 'darwin' ? 'ACC-PLAT-001' : 'ACC-PLAT-009'
    const wrongPlatformCase = contextFixture({ caseId: nonLinuxPlatformCase })
    const wrongPlatformResult = await runCase(wrongPlatformCase.context)
    expect(wrongPlatformResult.status).toBe('blocked')
    expect(wrongPlatformResult.observation).toMatch(/requires target platform/u)

    const realHome = contextFixture({ caseId: 'ACC-HOST-019' })
    realHome.context.home = homedir()
    expect((await runCase(realHome.context)).observation).toMatch(/real HOME|scratchRoot|inside scratchRoot/u)

    const escapingHome = contextFixture({ caseId: 'ACC-HOST-019' })
    escapingHome.context.home = join(escapingHome.context.scratchRoot, '..', 'escaped')
    expect((await runCase(escapingHome.context)).status).toBe('blocked')

    const missingRuntime = contextFixture({ caseId: 'ACC-HOST-019', runtimeVersions: {} })
    const missingRuntimeResult = await runCase(missingRuntime.context)
    expect(missingRuntimeResult.status).toBe('blocked')
    expect(missingRuntimeResult.observation).toMatch(/exact DSH CLI runtime/u)

    const supportCaseOnExact = contextFixture({ caseId: 'ACC-PLAT-014' })
    const exactTargetSupport = await runCase(supportCaseOnExact.context)
    expect(exactTargetSupport.status).toBe('blocked')
    expect(exactTargetSupport.observation).toMatch(/support-matrix/u)
  })

  it('fails artifact staging on a manifest digest mismatch and install failure without PASS evidence', async () => {
    const mismatch = contextFixture({
      caseId: 'ACC-HOST-019',
      artifactOverrides: { tarballSha256: '0'.repeat(64) },
    })
    const mismatchResult = await runCase(mismatch.context)
    expect(mismatchResult.status).toBe('fail')
    expect(mismatchResult).toMatchObject({ infrastructureFailure: true, cleanup: { ok: true } })
    expect(mismatchResult.checks).toEqual([
      expect.objectContaining({ id: 'artifact-tarball-staging', result: 'fail' }),
    ])
    expect(mismatchResult.checks.some(item => item.result === 'pass')).toBe(false)

    const failureRoot = scratch()
    const installFailure = contextFixture({ root: failureRoot, caseId: 'ACC-HOST-019' })
    writeFileSync(installFailure.cli, 'process.exit(1)\n')
    const failed = await runCase(installFailure.context)
    expect(failed.status).toBe('fail')
    expect(failed.checks).toEqual([
      expect.objectContaining({ id: 'install-packed-artifact', kind: 'artifact', result: 'fail' }),
    ])
    expect(failed.checks.some(item => item.kind === 'allow' && item.result === 'pass')).toBe(false)
    expect(failed.cleanup.ok).toBe(true)
    expect(failed).not.toHaveProperty('infrastructureFailure')
  })
})
