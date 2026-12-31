import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import * as CommandModule from '../../src/command.ts'
import { mountRegistryStack } from '../support/registry-stack.ts'
import { runProbe } from '../../scripts/lib/certification-drivers/remote-fixtures.mjs'
import { observeOrdinaryCommands } from '../../scripts/lib/certification-drivers/cli-command.mjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as supervisor from '../../scripts/lib/certification-execution.mjs'
import {
  CASE_PLATFORM,
  HOST,
  SUPPORTED_CASES,
  buildCliChildEnv,
  cleanCliEnv,
  commandReadUnchanged,
  evaluateHost022,
  unavailableCommandObserved,
  invalidCommandObserved,
  digestFileMap,
  enhancedCliCase,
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
    expect(CASE_PLATFORM).not.toHaveProperty('ACC-HOST-019')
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
      if (!('staged' in staged)) throw new Error('stage failed')
      expect(staged.sha256).toBe(artifact.tarballSha256)
      expect(staged.bytes).toBe(artifact.bytes)
      expect(staged.staged).not.toContain(root)
      expect(readFileSync(staged.staged).equals(readFileSync(artifact.tarball))).toBe(true)
    } finally {
      if (staged.directory !== undefined) rmSync(staged.directory, { recursive: true, force: true })
    }
    const mismatch = stageArtifactTarball({ ...artifact, tarballSha256: '0'.repeat(64) })
    expect(mismatch.ok).toBe(false)
    if (!('reasons' in mismatch)) throw new Error('missing staging diagnosis')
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
    expect(env).toHaveProperty('KEEP_ME', 'yes')
    for (const key of ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_API_KEY_FILE', 'DSH_TOKEN']) {
      expect(env).not.toHaveProperty(key)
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
  it.each(['ACC-HOST-019', 'ACC-HOST-025'].flatMap(caseId =>
    [PLUGIN, 'dsh-plugin-multi-root-workspace'].map(name => [caseId, name] as const),
  ))('routes %s on Linux alpha.4 for %s without activating by environment', (caseId, name) => {
    const { context } = contextFixture({
      caseId, version: '0.2.3-alpha.4', artifactOverrides: { name },
      overrides: { id: 'CT-cli-linux-alpha4', platform: 'linux', dshVersion: 'dsh-0.2.3-alpha.4' },
    })
    const input = { ...context, mode: 'enhanced', env: { DSH_MULTI_ROOT_MODE: 'enhanced' } }
    expect(enhancedCliCase(input)).toBe(true)
    expect(buildCliChildEnv(input).DSH_MULTI_ROOT_MODE).toBe('native')
    expect(enhancedCliCase({ ...input, caseId: 'ACC-HOST-005' })).toBe(false)
    expect(enhancedCliCase({ ...input, version: DSH_VERSION })).toBe(false)
    expect(enhancedCliCase({ ...input, artifact: { name: 'unknown' } })).toBe(false)
    expect(enhancedCliCase({ ...input, target: { ...input.target, platform: 'darwin' } })).toBe(false)
  })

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
    expect(ok.details.tools?.pnpm).toBeTruthy()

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
    expect(evaluateEnglishCommandText('No additional roots. Add one with /workspace-folders add <absolute path>.', { expectEmpty: true, home: home }).ok).toBe(false)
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
    ['ACC-HOST-019', DSH_VERSION, false, 'missing-close'],
    ['ACC-HOST-019', '0.2.3-alpha.4', false, 'cleanup'],
    ['ACC-HOST-025', '0.2.3-alpha.4', true, 'cleanup'],
    ['ACC-HOST-019', DSH_VERSION, false, 'incomplete'],
    ['ACC-HOST-019', DSH_VERSION, true, 'incomplete'],
    ['ACC-HOST-019', DSH_VERSION, true, 'thrown'],
    ['ACC-HOST-019', DSH_VERSION, true, 'signal'],
    ['ACC-HOST-019', DSH_VERSION, false, 'signal'],
    ['ACC-HOST-019', DSH_VERSION, true, 'timeout'],
    ['ACC-HOST-019', DSH_VERSION, false, 'timeout'],
    ['ACC-HOST-025', '0.2.3-alpha.4', true, 'overflow'],
    ['ACC-HOST-019', DSH_VERSION, false, 'overflow'],
    ['ACC-HOST-019', DSH_VERSION, false, 'descendant'],
    ['ACC-HOST-019', DSH_VERSION, false, 'exit'],
    ['ACC-HOST-019', DSH_VERSION, false, 'installed'],
    ['ACC-HOST-019', DSH_VERSION, false, 'archive'],
    ['ACC-HOST-019', DSH_VERSION, false, 'extra'],
    ['ACC-HOST-019', DSH_VERSION, false, 'normal'],
    ['ACC-HOST-019', '0.2.3-alpha.4', false, 'normal'],
    ['ACC-HOST-025', '0.2.3-alpha.4', false, 'normal'],
    ['ACC-HOST-019', DSH_VERSION, true, 'normal'],
    ['ACC-HOST-025', '0.2.3-alpha.4', true, 'normal'],
  ] as const)('keeps %s %s cold checks independent of managed proof (write=%s) [row %#]', async (caseId, version, write, variant) => {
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
    if (variant === 'incomplete') mkdirSync(join(context.home, 'cache', 'a/'.repeat(34)), { recursive: true })
    const emptyConfig = [
      '# dsh profile root — an empty entry list. The tree is composed as patches:',
      "# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any",
      '# --patch overlays. Edit cordis.patch.yml, not this file.',
      '[]', '',
    ].join('\n')
    const late = join(context.scratchRoot, 'late')
    writeFileSync(cli, `
      import { writeFileSync } from 'node:fs'
      import { spawn } from 'node:child_process'
      if (process.argv.includes('--version')) console.log(${JSON.stringify(version)})
      if (process.argv.at(-1) === '-') process.exit(9)
      if (process.argv.includes('--dump-config')) {
        const variant = ${JSON.stringify(variant)}
        if (${write}) writeFileSync(variant === 'incomplete' ? ${JSON.stringify(join(context.home, 'marker'))} : 'marker', 'unexpected')
        if (variant === 'archive') writeFileSync(${JSON.stringify(artifact.tarball)}, 'mutated')
        if (variant === 'installed') writeFileSync(${JSON.stringify(join(dir, 'lib', 'index.js'))}, 'mutated')
        if (variant === 'extra') {
          const path = ${JSON.stringify(join(profile, 'cordis.yml'))}
          writeFileSync(path, ${JSON.stringify(emptyConfig)})
          writeFileSync(path + (process.platform === 'win32' ? '.extra' : ':extra'), 'unexpected')
        }
        if (['descendant', 'exit', 'timeout'].includes(variant)) {
          spawn(process.execPath, ['-e', "setTimeout(()=>require('node:fs').writeFileSync('../late','alive'),900)"],
            { stdio: 'ignore' }).unref()
        }
        if (variant === 'signal' && process.platform !== 'win32') process.kill(process.pid, 'SIGTERM')
        if (variant === 'timeout') setInterval(() => {}, 1000)
        if (variant === 'exit') process.exitCode = 7
        console.log(${JSON.stringify(coldDump)})
      }
    `)
    const bounded = supervisor.runBounded
    vi.spyOn(supervisor, 'runBounded').mockImplementation(async (command, args, options) => {
      if (!args.includes('--dump-config')) return bounded(command, args, options)
      const dump = await bounded(command, args, {
        ...options,
        ...(variant === 'timeout' && { timeoutMs: 750 }),
        ...(variant === 'overflow' && { maxBytes: 100 }),
        ...(variant === 'missing-close' && { onSpawn: undefined }),
      })
      if (variant === 'thrown') throw new Error('cleanup threw')
      // Windows process.kill would terminate the target without a signal exit.
      if (process.platform === 'win32' && variant === 'signal') return { ...dump, code: 1, error: command + ' interrupted by SIGTERM' }
      return variant === 'cleanup' ? { ...dump, code: 1, error: 'group cleanup failed' } : dump
    })
    const result = await runCase({
      ...context, managed: { session: 'another-session', installed: true },
      managedSource: { inspectManagedEvidence() { throw new Error('untrusted source') } },
    })
    const effects = result.checks.find((item: { id: string }) => item.id === 'cli-cold-config-effects')
    if (['descendant', 'exit', 'timeout'].includes(variant)) {
      await new Promise(resolve => setTimeout(resolve, 1100))
      expect(existsSync(late)).toBe(false)
      expect(result.cleanup).toMatchObject({ ok: true, processStopped: true })
    }
    if (['cleanup', 'thrown', 'missing-close', 'signal', 'timeout', 'overflow', 'incomplete'].includes(variant)) {
      const cleanupFailed = ['cleanup', 'thrown', 'missing-close'].includes(variant)
      expect(result.status).toBe('fail')
      expect('infrastructureFailure' in result && !!result.infrastructureFailure).toBe(!write)
      expect(result.cleanup).toEqual({
        ok: !cleanupFailed, processStopped: !cleanupFailed,
        errors: cleanupFailed ? [variant === 'missing-close' ? 'process exit unconfirmed' : 'CLI configuration cleanup failed'] : [],
      })
      expect(effects?.result).toBe(write ? 'fail' : cleanupFailed || variant === 'incomplete' ? 'not-run' : 'pass')
      expect(result.observation).toContain(({ cleanup: 'cleanup failed', thrown: 'cleanup failed', 'missing-close': 'process exit unconfirmed',
        signal: 'interrupted', timeout: 'timeout', overflow: 'output limit exceeded', incomplete: 'incomplete' } as Record<string, string>)[variant])
      return
    }
    if (variant === 'exit' || variant === 'installed' || variant === 'extra' || variant === 'archive') {
      expect(result.status).toBe('fail')
      expect(result).not.toHaveProperty('infrastructureFailure')
      expect(effects?.result).toBe(variant === 'exit' ? 'pass' : 'fail')
      expect(result.checks.find((item: { id: string }) => item.id === 'dump-config-plugin-rows')?.result).toBe(variant === 'exit' ? 'fail' : 'pass')
      return
    }
    for (const id of ['installed-identity', 'dump-config-plugin-rows', 'exact-runtime-version']) {
      expect(result.checks, result.observation).toContainEqual(expect.objectContaining({ id, result: 'pass' }))
    }
    expect(result.checks).toContainEqual(expect.objectContaining({
      id: 'cli-cold-config-effects', result: write ? 'fail' : 'pass',
    }))
    expect(result.status).toBe(write ? 'fail' : 'blocked')
    expect(result.observation).toContain(write ? 'cli-cold-config-effects'
      : caseId === 'ACC-HOST-019' ? 'pending plan requires' : 'independently managed CLI')
    expect(result.checks.some((item: { kind: string; id: string }) => item.kind === 'deny' || item.id.includes('cancel'))).toBe(false)
    expect(result.events.some((item: { kind: string }) => item.kind === 'cancel')).toBe(false)
    expect(result.events.some((item: { result: string }) => item.result === 'not-run')).toBe(!write)
    expect(result.checks.filter((item: { capabilities?: unknown; result: string }) => item.capabilities && item.result === 'pass')).toEqual([])
    expect(result.checks.some((item: { id: string }) => item.id.startsWith('capability-'))).toBe(false)
    expect(result.events.some((item: { kind: string }) => item.kind === 'managed-observation')).toBe(false)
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
    expect(unsupportedResult.checks.every((item: { result: string }) => item.result !== 'pass')).toBe(true)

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
    expect(mismatchResult.checks.some((item: { result: string }) => item.result === 'pass')).toBe(false)

    const failureRoot = scratch()
    const installFailure = contextFixture({ root: failureRoot, caseId: 'ACC-HOST-019' })
    writeFileSync(installFailure.cli, 'console.error(process.cwd(), "synthetic-install-canary"); process.exit(1)\n')
    const failed = await runCase(installFailure.context)
    expect(failed.status).toBe('fail')
    expect(failed.checks).toEqual([
      expect.objectContaining({ id: 'install-packed-artifact', kind: 'artifact', result: 'fail' }),
    ])
    expect(failed.checks.some((item: { kind: string; result: string }) => item.kind === 'allow' && item.result === 'pass')).toBe(false)
    expect(failed.cleanup.ok).toBe(true)
    for (const marker of [installFailure.cli, installFailure.context.scratchRoot, 'synthetic-install-canary']) {
      expect(JSON.stringify(failed.events).includes(marker)).toBe(false)
    }
    expect(failed).not.toHaveProperty('infrastructureFailure')
  })
})

it('compares only explicitly scoped ordinary directory observations for the exact command', () => {
  const line = '/workspace-folders no-such-verb'
  const entry = { pathHash: 'a'.repeat(64), identity: 'b'.repeat(64), sha256: 'c'.repeat(64), bytes: 1 }
  const before = { kind: 'directory', count: 2, digest: 'd'.repeat(64) }
  const reply = { line, legacy: { before, after: { ...before } } }
  expect(commandReadUnchanged(reply, line)).toBe(true)
  expect(commandReadUnchanged(reply, '/workspace-folders list')).toBe(false)
  expect(commandReadUnchanged({ line, readSideEffectFree: true }, line)).toBe(false)
  for (const entries of [[], [entry], [{ pathHash: entry.pathHash, identity: entry.identity }, entry]]) {
    expect(commandReadUnchanged({ line, before: entries, after: entries }, line)).toBe(false)
  }
  for (const after of [undefined, { ...before, digest: 'e'.repeat(64) }, { ...before, count: 3 }]) {
    expect(commandReadUnchanged({ line, legacy: { before, after } }, line)).toBe(false)
  }
})

it('rejects raw exceptions even when preceded by a fixed code or an unavailable-store diagnosis', () => {
  const line = '/workspace-folders list'
  const entry = { pathHash: 'a'.repeat(64), identity: 'b'.repeat(64) }
  const snapshot = { line, before: [entry], after: [entry] }
  const thrown = { ...snapshot, kind: 'throw', text: CommandModule.renderRootsReport('/ws', [], 'no store') }
  expect(commandReadUnchanged(thrown, line)).toBe(false)
  expect(unavailableCommandObserved(thrown, '/fixture', '/ws')).toBe(false)
  expect(unavailableCommandObserved({ ...thrown, kind: 'success' }, '/fixture', '/ws')).toBe(true)
  expect(unavailableCommandObserved({ kind: 'error', text: '/workspace-folders: storage-unavailable: use the trusted installation status and recovery controls; preserve legacy data' }, '/fixture')).toBe(true)
  for (const detail of ['TypeError: example', 'ReferenceError: example', 'RangeError: example', 'Error: example']) {
    expect(evaluateEnglishCommandText(detail).ok).toBe(false)
    expect(invalidCommandObserved({ kind: 'error', text: '/workspace-folders: invalid-ref: ' + detail }, '/fixture')).toBe(false)
    expect(unavailableCommandObserved({ ...snapshot, kind: 'success', text: 'Root registry unavailable: ' + detail }, '/fixture')).toBe(false)
  }
  expect(invalidCommandObserved({ kind: 'error', text: '/workspace-folders: invalid-ref: unknown subcommand; try /workspace-folders help' }, '/fixture')).toBe(true)
})

it.each(['Native', 'Enhanced'])('recognizes only the complete managed %s zero-root response', mode => {
  const text = [
    'Workspace root: /ws',
    'No additional roots. Use /workspace-folders add <absolute path>.',
    '0 of 4 additional roots. ' + mode + ' write checks the parent path and permissions for each file.',
  ].join('\n')
  const accepts = (value: string) => evaluateEnglishCommandText(value, { expectEmpty: true, primary: '/ws' }).ok
  expect(accepts(text)).toBe(true)
  for (const broken of [text.replace('/ws', '/other'), text.replace('0 of', '1 of'), text.replace(mode, 'Other'),
    text.replace('Use', 'Add one with'), text.split('\n')[1]!, text + '\nTypeError: sample', text.replace('permissions', '')]) {
    expect(accepts(broken)).toBe(false)
  }
})

it('matches managed fixed codes with optional correlation and preserves ordinary diagnostics', () => {
  const code = '/workspace-folders: storage-unavailable'
  const accepts = (text: string, kind = 'error') => unavailableCommandObserved({ text, kind }, '/fixture')
  for (const suffix of ['', ' 00000000-0000-4000-8000-000000000000']) {
    expect(accepts(code + suffix)).toBe(true)
    expect(invalidCommandObserved({ kind: 'error', text: '/workspace-folders: invalid-ref' + suffix }, '/fixture')).toBe(true)
  }
  expect(invalidCommandObserved({ kind: 'error', text: '/workspace-folders: invalid-ref: check the arguments with /workspace-folders help' }, '/fixture')).toBe(true)
  for (const value of ['storage-unavailable', code + ': unreadable store', code + ':', code + ' other', code + '-other', code + '\nother',
    code + ': TypeError: sample', '/workspace-folders: confirmation-required']) expect(accepts(value)).toBe(false)
  for (const kind of ['throw', 'success']) expect(accepts(code, kind)).toBe(false)
})

describe('HOST-022 ordinary command evidence cannot establish managed SQLite state', () => {
  it.each(['directory', 'absent', 'file'])('keeps a separate WAL write unverified with a stable legacy %s', async kind => {
    const home = scratch()
    const legacy = join(home, 'storages')
    if (kind === 'directory') mkdirSync(legacy)
    if (kind === 'file') writeFileSync(legacy, 'ordinary')
    const database = join(home, 'registry.sqlite')
    const db = new DatabaseSync(database)
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE member (id INTEGER)')
      const before = readFileSync(database + '-wal')
      let registered = false
      const observations = await observeOrdinaryCommands(async (line: string) => {
        const success = (text: string) => ({ line, kind: 'success', text })
        if (line === '/workspace-folders-status') return success('installation-status: managed-connected (native);')
        if (line === '/workspace-folders list' || line.startsWith('/workspace-folders add ')) {
          if (!registered) {
            registered = true
            return success('Workspace root: /primary\nNo additional roots. Use /workspace-folders add <absolute path>.\n0 of 2 additional roots. Native write checks the parent path and permissions for each file.')
          }
          return success('Workspace root: /primary\n  1 /extra (inherit, available) — Native write unavailable; Skills preference: on, alias-id: -\n1 of 2 additional roots. Native write checks the parent path and permissions for each file.')
        }
        db.exec('INSERT INTO member VALUES (1)')
        return { line, kind: 'error', text: '/workspace-folders: invalid-ref: unknown subcommand; try /workspace-folders help' }
      }, home, '/primary', '/extra')
      expect(before.equals(readFileSync(database + '-wal'))).toBe(false)
      const events: Record<string, unknown>[] = []
      const result = evaluateHost022({ ...observations, unreadable: true, managed: true, zeroSideEffect: true, database }, events)
      expect(observations.reads).toHaveLength(9)
      expect(observations.reads.every((r: { legacyResult: string }) => r.legacyResult ===
        (kind === 'directory' ? 'same-directory' : 'unverified'))).toBe(true)
      expect(result.checks).toEqual([])
      expect(result.blockedReason).toContain('managed SQLite')
      expect(events.filter(e => e.kind === 'precondition' && e.result === 'not-run')).toHaveLength(2)
      expect(JSON.stringify({ observations, result, events })).not.toContain(home)
    } finally { db.close() }
  })

  it.each(['empty', 'diagnosis', 'withdrawn'])('does not infer SQLite refusal from a legacy-file %s reply', async variant => {
    const home = scratch()
    writeFileSync(join(home, 'storages'), 'ordinary')
    const primary = realpathSync.native(scratch())
    const observed = await observeOrdinaryCommands(async (line: string) => ({
      line, kind: variant === 'withdrawn' ? 'error' : 'success',
      text: variant === 'empty'
        ? 'Workspace root: ' + primary + '\nNo additional roots. Use /workspace-folders add <absolute path>.\n0 of 2 additional roots. Native write checks the parent path and permissions for each file.'
        : variant === 'diagnosis' ? CommandModule.renderRootsReport(primary, [], 'EEXIST') : '/workspace-folders: authority-unavailable',
    }), home, primary, undefined)
    const events: Record<string, unknown>[] = []
    const result = evaluateHost022(observed, events)
    expect(observed.reads[0]?.unavailableText).toBe(variant === 'diagnosis')
    expect(result.blockedReason).toContain('unreadable Store')
    expect(events.some(event => event.result === 'pass')).toBe(false)
    expect(result.checks.some((check: { result: string }) => check.result === 'pass')).toBe(false)
  })

  it('keeps changed rereads and legacy changes even when the next command is missing', async () => {
    const home = scratch()
    mkdirSync(join(home, 'storages'))
    const primary = realpathSync.native(scratch())
    let lists = 0
    const observed = await observeOrdinaryCommands(async (line: string) => {
      if (line === '/workspace-folders list') {
        const header = 'Workspace root (primary; access follows the current sandbox mode): ' + primary + '\n'
        const text = ++lists === 1 ? 'No additional roots. Add one with /workspace-folders add <absolute path>.'
          : '  1 /extra (inherit)\nWritable additional roots: ' + (lists === 3 ? '0' : '1') + ' of 1.'
        return { line, kind: 'success', text: header + text }
      }
      if (line.startsWith('/workspace-folders add ')) return {
        line, kind: 'success', text: 'Workspace root (primary; access follows the current sandbox mode): ' + primary +
          '\n  1 /extra (inherit)\nWritable additional roots: 1 of 1.',
      }
      if (line.endsWith('no-such-verb')) writeFileSync(join(home, 'storages', 'entry'), 'changed')
      if (line.includes('qqqq')) throw Error('synthetic-canary')
      return { line, kind: null, text: null }
    }, home, primary, '/extra')
    const events: unknown[] = []
    const result = evaluateHost022(observed, events)
    expect(result.checks.map((check: { id: string }) => check.id)).toEqual([
      'command-ordinary-unknown', 'command-ordinary-unknown-reread', 'command-ordinary-long',
    ])
    expect(JSON.stringify({ observed, result, events })).not.toContain('synthetic-canary')
  })

  it.each(['absent', 'throw', 'boot-error'])('does not forward raw child diagnostics for %s', async scenario => {
    const root = scratch()
    const boot = join(root, 'node_modules', '@deepseek-ai', 'dsh-app-boot')
    mkdirSync(boot, { recursive: true })
    writeFileSync(join(boot, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }))
    writeFileSync(join(boot, 'index.js'), `
      export function loadProfile() { return { dir: process.env.DSH_HOME, layers: [] } }
      export function healProfilesModuleFallback() {}
      export function boot() {
        console.error('synthetic-canary')
        if ('${scenario}' === 'boot-error') throw Error('synthetic-canary')
        return { agents: { create: () => ({ agent: {}, dispose() {} }) }, commands: {
          execute() { if ('${scenario}' === 'throw') throw Error('synthetic-canary') }
        } }
      }
    `)
    const probe = await runProbe({ scratchRoot: root, home: root, workspace: root },
      { packageRoot: root, cli: fakeCli(root), version: DSH_VERSION }, 'commands-022',
      { extraRoot: join(root, 'extra'), unreadable: true, storeDir: root }, cleanCliEnv(process.env),
      { timeoutMs: 20_000, maxLogBytes: 1024 * 1024 })
    expect(JSON.stringify(probe).includes('synthetic-canary')).toBe(false)
    expect(probe.ok).toBe(scenario !== 'boot-error')
    if (!probe.ok) {
      expect(probe.output.error).toEqual({ code: 'COMMAND_PROBE_FAILED' })
      return
    }
    const events: unknown[] = []
    const result = evaluateHost022(probe.output.observations, events)
    expect(result.checks.length).toBe(scenario === 'throw' ? 1 : 0)
    expect(result.blockedReason).toContain('managed SQLite')
  })

  it.each(['ordinary', 'managed'])('binds %s lists to the exact primary spelling rendered by that command', async mode => {
    const home = scratch()
    const physical = realpathSync.native(scratch())
    const primary = physical + sep + '.'
    const extra = realpathSync.native(scratch())
    const ordinary = mode === 'ordinary'
    const prefix = ordinary ? 'Workspace root (primary; access follows the current sandbox mode): ' : 'Workspace root: '
    const expected = ordinary ? physical : primary
    const wrong = ordinary ? primary : physical
    const observe = async (first: string, later: string) => {
      let added = false
      return observeOrdinaryCommands(async (line: string) => {
        const add = line.startsWith('/workspace-folders add ')
        if (!add && line !== '/workspace-folders list') return { line, kind: null, text: null }
        const header = prefix + (added ? later : first)
        if (add) added = true
        const empty = ordinary ? 'No additional roots. Add one with /workspace-folders add <absolute path>.'
          : 'No additional roots. Use /workspace-folders add <absolute path>.\n0 of 2 additional roots. Native write checks the parent path and permissions for each file.'
        const row = '  1 ' + extra + (ordinary ? ' (inherit)\nWritable additional roots: 1 of 1.'
          : ' (inherit, available) — Native write unavailable; Skills preference: on, alias-id: -\n1 of 2 additional roots. Native write checks the parent path and permissions for each file.')
        return { line, kind: 'success', text: header + '\n' + (added ? row : empty) }
      }, home, primary, extra)
    }
    expect((await observe(expected, expected)).reads[2]?.outcome).toBe('pass')
    expect((await observe(wrong, expected)).reads[0]?.outcome).toBe('fail')
    expect((await observe(expected, wrong)).reads[2]?.outcome).toBe('fail')
  })

  it('retains failures from a registered command with a separate legacy file and redacts raw replies', async () => {
    const home = scratch()
    const primary = scratch()
    const extra = realpathSync.native(scratch()) // Same canonical candidate as runHost022.
    writeFileSync(join(home, 'storages'), 'ordinary file')
    const stack = await mountRegistryStack(scratch())
    try {
      expect(stack.registry.available).toBe(true)
      const registry = new Map<string, CommandDefinition>()
      stack.ctx.provide('commands', { register: (def: CommandDefinition) => {
        registry.set(def.name, def)
        return () => {}
      } } as never)
      stack.ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: primary }) } as never)
      await stack.ctx.plugin(CommandModule, {})
      const observed = await observeOrdinaryCommands(async (line: string) => {
        const definition = registry.get('workspace-folders')!
        if (line === '/workspace-folders-status') return { line, kind: null, text: null }
        const reply = await definition.handler({
          commandId: 'fixture', agent: { session: { header: { cwd: primary } } },
          rawInput: line.slice('/workspace-folders '.length), attachments: [], signal: new AbortController().signal,
        } as never)
        if (line.endsWith('no-such-verb')) return { line, kind: 'error', text: '/workspace-folders: invalid-ref: ' + home + ' synthetic-canary' }
        return { line, ...reply }
      }, home, primary, extra)
      expect(observed.reads.map((r: { outcome: string }) => r.outcome).slice(0, 4)).toEqual(['pass', 'pass', 'pass', 'fail'])
      const events: unknown[] = []
      const result = evaluateHost022(observed, events)
      expect(result.checks).toContainEqual(expect.objectContaining({ id: 'command-ordinary-unknown', result: 'fail' }))
      const stored = JSON.stringify({ observed, result, events })
      for (const raw of [primary, extra, home, 'synthetic-canary', 'q'.repeat(50)]) expect(stored.includes(raw)).toBe(false)
    } finally { await stack.dispose() }
  })
})

describe.each(['initial', 'control'])('HOST-022 %s child completion', phase => {
  it.each([0, 7])('retains measured failures and withholds unconfirmed successes on exit %i', async code => {
    const { commandExitFixture } = await import('./certification-cli-exit.mjs')
    for (const answer of ['error', 'absent', 'success', 'localized']) {
      const { context, cli, artifact } = contextFixture({ caseId: 'ACC-HOST-022', scratchRoot: scratch('根-日本語-한국어-') })
      const profile = join(context.home, 'profiles', 'headless')
      const dir = join(profile, 'node_modules', PLUGIN)
      mkdirSync(join(dir, 'lib'), { recursive: true })
      const files = readTarballFilesSync(artifact.tarball)
      writeFileSync(join(profile, 'package.json'), JSON.stringify({
        dependencies: { [PLUGIN]: VERSION }, dsh: { profile: { bundles: [PLUGIN] } },
      }))
      for (const file of ['package.json', 'lib/index.js']) writeFileSync(join(dir, file), files.get(file) as Buffer)
      commandExitFixture(cli, PLUGIN, phase, answer, code)
      const result = await runCase(context)
      const label = phase === 'initial' ? 'empty' : 'legacy-control'
      const measured = answer === 'error' || answer === 'localized'
      const installation = JSON.stringify(result.events.filter((e: { kind: string }) => e.kind === 'install'))
      for (const marker of [context.scratchRoot, cli, dir, 'synthetic-install-canary']) {
        expect(installation.includes(marker)).toBe(false)
      }
      expect(result.status).toBe(measured || code ? 'fail' : 'blocked')
      expect(result.checks.some((c: { id: string }) => c.id === 'command-ordinary-' + label)).toBe(measured)
      const event = result.events.find((e: { expect: string }) => e.expect.includes('ordinary CLI ' + label + ' output'))
      expect(event?.result).toBe(measured ? 'fail' : 'not-run')
      if (code) {
        expect(event?.actual).not.toContain('"textResult":"pass"')
        expect(result.events).toContainEqual(expect.objectContaining({
          expect: 'ordinary CLI ' + phase + ' probe exit', result: 'fail', actual: 'exit 7',
        }))
        expect('infrastructureFailure' in result && result.infrastructureFailure === true).toBe(!measured)
      }
      expect(JSON.stringify(result).includes('synthetic-exit-canary')).toBe(false)
    }
  })
})

describe.each(['English', '中文', 'かな', '한국어'])('HOST-022 path fields %s', segment => {
  it.each(['ordinary', 'Native', 'Enhanced'])('keeps %s prose separate on add and rereads', async mode => {
    const home = scratch()
    const primary = realpathSync.native(scratch(segment + '-primary-'))
    const extra = realpathSync.native(scratch(segment + '-additional-'))
    const ordinary = mode === 'ordinary'
    const header = (ordinary ? 'Workspace root (primary; access follows the current sandbox mode): ' : 'Workspace root: ') + primary
    const summary = ' of 2 additional roots. ' + mode + ' write checks the parent path and permissions for each file.'
    const empty = header + '\n' + (ordinary ? 'No additional roots. Add one with /workspace-folders add <absolute path>.'
      : 'No additional roots. Use /workspace-folders add <absolute path>.\n0' + summary)
    const row = header + '\n  1 ' + extra + (ordinary ? ' (inherit)\nWritable additional roots: 1 of 1.'
      : ' (inherit, available) — ' + mode + ' write unavailable; Skills preference: on, alias-id: -\n1' + summary)
    let added = false
    const evidence = await observeOrdinaryCommands(async (line: string) => {
      if (line.startsWith('/workspace-folders add ')) added = true
      if (line === '/workspace-folders list' || line.startsWith('/workspace-folders add ')) {
        return { line, kind: 'success', text: added ? row : empty }
      }
      return { line, kind: 'error', text: '/workspace-folders: invalid-ref: unknown subcommand; try /workspace-folders help' }
    }, home, primary, extra)
    expect(evidence.reads.map((read: { outcome: string }) => read.outcome)).toEqual(Array(9).fill('pass'))
    expect(JSON.stringify(evidence).includes(primary)).toBe(false)
    const diagnostic = CommandModule.renderRootsReport(primary, [], 'unavailable')
    const control = await observeOrdinaryCommands(async (line: string) => ({
      line, kind: 'success', text: ordinary ? diagnostic : empty,
    }), home, primary)
    expect(control.reads[0]?.outcome).toBe('pass')
    for (const bad of [header.replace('Workspace', 'Project'), header + '-other']) {
      const drift = await observeOrdinaryCommands(async (line: string) => ({
        line, kind: 'success', text: bad + '\n' + diagnostic.split('\n')[1],
      }), home, primary)
      expect(drift.reads[0]?.outcome).toBe('fail')
    }
    for (const text of [empty.replace('Workspace', '工作区'), empty.replace('No additional', 'なし'),
      row.replace('inherit', '상속'), row.replace(extra, extra + '変更'), row + '\n中文', row + '\nTypeError : boom']) {
      expect(evaluateEnglishCommandText(text, { primary, extra, home }).ok).toBe(false)
    }
    expect(evaluateEnglishCommandText(row, { primary, extra, home: primary }).ok).toBe(false)
  })
})
