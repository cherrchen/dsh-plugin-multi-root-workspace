import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { manageCertifiedProfile, manageInstalledProfile, verifyApprovedSelection, verifyInstalledDistribution } from '../../scripts/lib/managed-installation.mjs'
import { release, tmpdir, type as osType } from 'node:os'
import { canonicalJson, stableJson } from '../../scripts/lib/capability-catalog.mjs'
import { certificationFlagsDigest } from '../../scripts/lib/certification.mjs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePluginIdentity } from '../../scripts/lib/dsh-runtime.mjs'
import {
  assertIsolatedLifecycleRoot, bumpPatchVersion, comparePackageManifests,
  deriveNextTarball, inspectInstalledPackage, inspectTarball,
  rewritePackageVersion, scanScratchResidues,
} from '../../scripts/lib/packed-lifecycle.mjs'
import { openTarGz } from '../../scripts/lib/tar.mjs'

const roots: string[] = []

function scratchRoot(prefix = 'packed-lifecycle-spec'): string {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface TarEntry {
  name: string
  content?: Buffer | string
  mode?: number
}

function tarHeader(name: string, size: number, mode: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8')
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(32, 148, 156)
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function writeTarGz(file: string, entries: TarEntry[]): void {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const content = entry.content === undefined ? Buffer.alloc(0) : Buffer.from(entry.content)
    chunks.push(tarHeader(entry.name, content.length, entry.mode ?? 0o644))
    if (content.length > 0) chunks.push(content)
    const padding = (512 - (content.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  writeFileSync(file, gzipSync(Buffer.concat(chunks)))
}

function fixtureManifest(): string {
  return `${JSON.stringify({
    name: '@scope/packed-fixture',
    version: '1.2.3',
    type: 'module',
    main: 'lib/index.js',
    files: ['lib/*.js', 'LICENSE', 'package.json'],
    dependencies: { 'dep-fixture': '^1.0.0' },
  }, null, 2)}\n`
}

function fixtureEntries(options: { mode?: number } = {}): TarEntry[] {
  return [
    { name: 'package/package.json', content: fixtureManifest(), mode: 0o644 },
    { name: 'package/lib/index.js', content: 'export const ok = true\n', mode: options.mode ?? 0o644 },
    { name: 'package/LICENSE', content: 'fixture license\n', mode: 0o644 },
  ]
}

function fixtureTarball(root: string, options: { mode?: number } = {}): string {
  const file = join(root, 'fixture.tgz')
  writeTarGz(file, fixtureEntries(options))
  return file
}

describe('packed lifecycle version helpers', () => {
  it('increments the patch version deterministically and rejects malformed versions', () => {
    expect(bumpPatchVersion('0.1.26')).toBe('0.1.27')
    expect(bumpPatchVersion('1.2.3-alpha.1')).toBe('1.2.4-alpha.1')
    expect(() => bumpPatchVersion('1.2')).toThrow(/unsupported package version/u)
    expect(() => bumpPatchVersion('1.2.x')).toThrow(/unsupported package version/u)
    expect(() => bumpPatchVersion('1.2.3+build')).toThrow(/unsupported package version/u)
  })

  it('rewrites only the top-level manifest version', () => {
    const original = fixtureManifest()
    const result = rewritePackageVersion(original)
    expect(result.previousVersion).toBe('1.2.3')
    expect(result.nextVersion).toBe('1.2.4')
    const originalLines = original.trimEnd().split('\n')
    const nextLines = result.text.trimEnd().split('\n')
    expect(nextLines).toHaveLength(originalLines.length)
    expect(nextLines.filter((line, index) => line !== originalLines[index])).toEqual(['  "version": "1.2.4",'])
    const parsed = JSON.parse(result.text)
    expect(parsed.version).toBe('1.2.4')
    expect(parsed.dependencies).toEqual({ 'dep-fixture': '^1.0.0' })
    expect(() => rewritePackageVersion('not json')).toThrow(/invalid package.json/u)
  })
})

describe('packed lifecycle manifest helpers', () => {
  it('extracts package identity from tarball and directory sources', async () => {
    const root = scratchRoot()
    const tarball = fixtureTarball(root)
    await expect(resolvePluginIdentity(tarball)).resolves.toEqual({
      name: '@scope/packed-fixture',
      version: '1.2.3',
    })
    const packageDir = join(root, 'pkg')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), fixtureManifest())
    await expect(resolvePluginIdentity(packageDir)).resolves.toEqual({
      name: '@scope/packed-fixture',
      version: '1.2.3',
    })
    writeFileSync(join(packageDir, 'package.json'), '{"name":"x"}\n')
    await expect(resolvePluginIdentity(packageDir)).rejects.toThrow(/no string version/u)
  })

  it('summarizes tarball and installed manifests and detects byte/mode/set drift', async () => {
    const root = scratchRoot()
    const tarball = fixtureTarball(root)
    const manifest = await inspectTarball(tarball)
    expect(manifest.fileCount).toBe(3)
    expect(manifest.memberCount).toBe(3)
    expect(manifest.files.map(file => file.path)).toEqual(['LICENSE', 'lib/index.js', 'package.json'])
    expect(manifest.digest).toMatch(/^[0-9a-f]{64}$/u)
    expect(manifest.files.every(file => /^[0-9a-f]{64}$/u.test(file.sha256))).toBe(true)

    const installedDir = join(root, 'installed')
    mkdirSync(join(installedDir, 'lib'), { recursive: true })
    for (const entry of fixtureEntries()) {
      const relativePath = entry.name.replace(/^package\//u, '')
      const target = join(installedDir, ...relativePath.split('/'))
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, entry.content ?? '')
      chmodSync(target, entry.mode ?? 0o644)
    }
    mkdirSync(join(installedDir, 'node_modules'), { recursive: true })
    writeFileSync(join(installedDir, 'node_modules', 'metadata'), 'ignored\n')
    const installed = await inspectInstalledPackage(installedDir)
    expect(installed.fileCount).toBe(3)
    const clean = comparePackageManifests(manifest, installed)
    expect(clean.ok).toBe(true)
    expect(clean.checked).toBe(3)

    writeFileSync(join(installedDir, 'lib', 'index.js'), 'tampered\n')
    chmodSync(join(installedDir, 'package.json'), 0o444)
    writeFileSync(join(installedDir, 'extra.txt'), 'extra\n')
    rmSync(join(installedDir, 'LICENSE'))
    const drifted = await inspectInstalledPackage(installedDir)
    const comparison = comparePackageManifests(manifest, drifted)
    expect(comparison.ok).toBe(false)
    expect(comparison.missing).toEqual(['LICENSE'])
    expect(comparison.changed.map(item => item.path)).toEqual(['lib/index.js'])
    expect(comparison.modeMismatches.map(item => item.path)).toEqual(['package.json'])
    expect(comparison.extra).toEqual(['extra.txt'])
  })
})

describe('packed lifecycle derived tarball', () => {
  it('derives a patch version tarball changing only package.json', async () => {
    const root = scratchRoot()
    const tarball = fixtureTarball(root, { mode: 0o755 })
    const destinationDir = join(root, 'derived')
    const calls: Array<{ destination: string; packageRoot: string }> = []
    const stubPack = async (destination: string, packageRoot: string) => {
      calls.push({ destination, packageRoot })
      const entries: TarEntry[] = []
      for (const entry of fixtureEntries()) {
        const relativePath = entry.name.replace(/^package\//u, '')
        const full = join(packageRoot, ...relativePath.split('/'))
        entries.push({
          name: entry.name,
          content: readFileSync(full),
          mode: statSync(full).mode & 0o777,
        })
      }
      const file = join(destination, 'packed-fixture-1.2.4.tgz')
      writeTarGz(file, entries)
      return { dir: destination, tarball: file }
    }
    const derived = await deriveNextTarball({
      tarball,
      destinationDir,
      workDir: join(root, 'work'),
      pack: stubPack,
    })
    expect(calls).toHaveLength(1)
    expect(derived.previousVersion).toBe('1.2.3')
    expect(derived.nextVersion).toBe('1.2.4')
    expect(derived.name).toBe('@scope/packed-fixture')
    expect(derived.changedMembers).toEqual(['package.json'])
    expect(derived.sha256).toMatch(/^[0-9a-f]{64}$/u)
    expect(derived.manifest.files.map(file => file.path)).toEqual(['LICENSE', 'lib/index.js', 'package.json'])
    const sourceManifest = await inspectTarball(tarball)
    const sourceByPath = new Map(sourceManifest.files.map(file => [file.path, file]))
    for (const file of derived.manifest.files) {
      if (file.path === 'package.json') continue
      expect(file.sha256).toBe(sourceByPath.get(file.path)?.sha256)
      expect(file.mode).toBe(sourceByPath.get(file.path)?.mode)
    }
    const reader = await openTarGz(derived.tarball)
    const packageJson = JSON.parse((await reader.read('package/package.json')).toString('utf8'))
    expect(packageJson.version).toBe('1.2.4')
    expect(packageJson.dependencies).toEqual({ 'dep-fixture': '^1.0.0' })
  })
})

describe('packed lifecycle residue scanner', () => {
  it('accepts a clean profile skeleton plus intentional seeded state', () => {
    const root = scratchRoot()
    mkdirSync(join(root, 'profiles', 'packed', 'node_modules'), { recursive: true })
    mkdirSync(join(root, 'storages'), { recursive: true })
    writeFileSync(join(root, 'profiles', 'packed', 'package.json'), JSON.stringify({
      name: 'dsh-profile-packed', private: true, dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }))
    writeFileSync(join(root, 'profiles', 'packed', 'node_modules', '.modules.yaml'), 'hoistPattern:\n')
    writeFileSync(join(root, 'storages', 'multi_root_workspace.json'), '{"roots":[]}\n')
    writeFileSync(join(root, 'persistent-marker.txt'), 'marker\n')
    const scan = scanScratchResidues(root, '@scope/packed-fixture')
    expect(scan.ok).toBe(true)
    expect(scan.scannedEntries).toBeGreaterThan(0)
    expect(scan.packageManifests).toEqual([])
    expect(scan.packageDirectories).toEqual([])
    expect(scan.tempEntries).toEqual([])
    expect(scan.archives).toEqual([])
  })

  it('reports leftover package copies, temporary entries and archives', () => {
    const root = scratchRoot()
    const packageDir = join(root, 'profiles', 'packed', 'node_modules', '@scope', 'packed-fixture')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
      name: '@scope/packed-fixture', version: '1.2.3',
    }))
    mkdirSync(join(root, 'profiles', 'packed', 'staging'), { recursive: true })
    writeFileSync(join(root, 'profiles', 'packed', 'leftover.tmp'), 'partial\n')
    writeFileSync(join(root, 'copy.tgz'), 'archive\n')
    const scan = scanScratchResidues(root, '@scope/packed-fixture')
    expect(scan.ok).toBe(false)
    expect(scan.packageManifests).toEqual([
      { path: 'profiles/packed/node_modules/@scope/packed-fixture/package.json', version: '1.2.3' },
    ])
    expect(scan.packageDirectories).toEqual([
      { path: 'profiles/packed/node_modules/@scope/packed-fixture', type: 'directory' },
    ])
    expect(scan.tempEntries).toEqual([
      'profiles/packed/leftover.tmp',
      'profiles/packed/staging',
    ])
    expect(scan.archives).toEqual(['copy.tgz'])

    const aliasRoot = scratchRoot()
    mkdirSync(join(aliasRoot, 'node_modules', 'packed-fixture'), { recursive: true })
    const aliasScan = scanScratchResidues(aliasRoot, 'packed-fixture')
    expect(aliasScan.ok).toBe(false)
    expect(aliasScan.packageDirectories).toEqual([
      { path: 'node_modules/packed-fixture', type: 'directory' },
    ])
  })
})

describe('packed lifecycle isolation guard', () => {
  it('rejects repository, operator home and real harness home roots', () => {
    const root = scratchRoot()
    mkdirSync(join(root, 'home', '.dsh'), { recursive: true })
    expect(() => assertIsolatedLifecycleRoot(join(root, 'repo', 'scratch'), {
      repoRoot: join(root, 'repo'),
      homeDir: join(root, 'home'),
    })).toThrow(/outside the repository/u)
    expect(() => assertIsolatedLifecycleRoot(join(root, 'home', '.dsh', 'scratch'), {
      repoRoot: join(root, 'repo'),
      homeDir: join(root, 'home'),
    })).toThrow(/operator harness home/u)
    expect(() => assertIsolatedLifecycleRoot(join(root, 'home'), {
      repoRoot: join(root, 'repo'),
      homeDir: join(root, 'home'),
    })).toThrow(/operator home directory/u)
    expect(() => assertIsolatedLifecycleRoot(join(root, 'home', 'scratch'), {
      repoRoot: join(root, 'repo'),
      homeDir: join(root, 'home'),
    })).toThrow(/operator home directory/u)
    expect(assertIsolatedLifecycleRoot(join(root, 'tmp', 'scratch'), {
      repoRoot: join(root, 'repo'),
      homeDir: join(root, 'home'),
    })).toBe(join(root, 'tmp', 'scratch'))
  })
})

describe('trusted installed distribution', () => {
  it('rejects expired management before inspecting the candidate or contacting deployment', async () => {
    await expect(manageCertifiedProfile(scratchRoot(), {}, { kind: 'open' },
      { signal: AbortSignal.abort(), deadlineMonoMs: performance.now() + 1000 })).rejects.toThrow('installation-continuity-unknown')
  })

  it.each(['cli', 'tui'])('binds the approved %s modes to exactly one current runtime and Core per mode', async host => {
    const hash = (input: string) => createHash('sha256').update(input).digest('hex')
    const name = '@dsh-electron/dsh-plugin-multi-root-workspace'
    const artifact = hash('archive')
    const coreDigest = hash('normalized')
    const packageDigest = hash('package')
    const manifest = { buildKey: hash('key'), inputDigest: hash('inputs'), libDigest: hash('lib'),
      provenance: { normalized: { coreDigest } }, artifacts: [{ name, version: '1.2.3', tarballSha256: artifact, coreDigest, packageDigest }] }
    const common = { host, dsh: '0.2.2-rc.5', hostVersion: host === 'tui' ? '0.20.2' : '0.2.2-rc.5',
      os: process.platform, osBuild: osType() + ' ' + release(), arch: process.arch, node: process.versions.node,
      abi: process.versions.modules, source: 'verified', packageName: name, version: '1.2.3',
      adapter: manifest.inputDigest, provider: packageDigest, runtime: certificationFlagsDigest(manifest),
      core: coreDigest, tarball: artifact }
    const native = { ...common, mode: 'native', id: 'first' }
    const enhanced = { ...common, mode: 'enhanced', id: 'second' }
    const bytes = stableJson({ contexts: [native, enhanced] })
    const pin = (row: typeof native) => ({ catalog: hash(bytes), certification: hash(canonicalJson(row)),
      packageName: name, version: row.version, dsh: row.dsh, adapter: row.adapter, provider: row.provider, runtime: row.runtime })
    const approval = { host, coreDigest, artifact, evidencePin: pin(native), enhancedEvidencePin: pin(enhanced) }
    await verifyApprovedSelection(approval, manifest, bytes)
    // Rebind both modes to the same wrong provider as the manifest. An absent
    // package identity must never select the adapter fingerprint as a default.
    for (const value of [undefined, 'invalid']) {
      const provider = value ?? manifest.inputDigest
      const candidate = { ...manifest, artifacts: [{ ...manifest.artifacts[0], packageDigest: value }] }
      const contexts = [native, enhanced].map(row => ({ ...row, provider }))
      const catalog = stableJson({ contexts })
      const rebound = { ...approval, evidencePin: { ...pin(contexts[0]!), catalog: hash(catalog) },
        enhancedEvidencePin: { ...pin(contexts[1]!), catalog: hash(catalog) } }
      await expect(verifyApprovedSelection(rebound, candidate, catalog)).rejects.toThrow('installation-continuity-unknown')
    }
    for (const change of [{ host: 'desktop' }, { artifact: hash('different') }, { coreDigest: manifest.libDigest },
      { evidencePin: pin(enhanced) }, { enhancedEvidencePin: pin(native) }]) {
      await expect(verifyApprovedSelection({ ...approval, ...change }, manifest, bytes)).rejects.toThrow('installation-continuity-unknown')
    }
    await expect(verifyApprovedSelection(approval, { ...manifest, buildKey: hash('other') }, bytes)).rejects.toThrow()
    for (const contexts of [[native], [enhanced], [native, enhanced, { ...native, id: 'third' }]]) {
      const changed = stableJson({ contexts })
      const rebound = { ...approval, evidencePin: { ...pin(native), catalog: hash(changed) },
        enhancedEvidencePin: { ...pin(enhanced), catalog: hash(changed) } }
      await expect(verifyApprovedSelection(rebound, manifest, changed)).rejects.toThrow('installation-continuity-unknown')
    }
  })


  it.each(['@dsh-electron/dsh-plugin-multi-root-workspace', 'dsh-plugin-multi-root-workspace'])(
    'pins every installed member before loading %s and rejects drift', async packageName => {
      const base = realpathSync.native(scratchRoot())
      const tarball = join(base, 'approved.tgz')
      const directory = join(base, 'package')
      const version = '1.2.3'
      const evidencePin = { packageName, version }
      const manifest = JSON.stringify({ name: packageName, version, type: 'module' })
      const program = "throw new Error('unverified import')"
      const chunk = join(directory, 'lib', 'dep.js')
      const entries = [
        { name: 'package/package.json', content: manifest },
        { name: 'package/lib/authority-launcher.js', content: program },
        { name: 'package/lib/dep.js', content: 'export default 1' },
      ]
      writeTarGz(tarball, entries)
      await (await openTarGz(tarball)).extractTo(base)
      const artifact = createHash('sha256').update(readFileSync(tarball)).digest('hex')
      const input = { tarball, directory, artifact, evidencePin }
      const denied = 'installation-continuity-unknown'
      for (const change of [{ artifact: '0'.repeat(64) }, { evidencePin: { packageName, version: 'other' } },
        { evidencePin: { packageName: 'foreign', version } }]) {
        await expect(verifyInstalledDistribution({ ...input, ...change })).rejects.toThrow(denied)
      }
      const pinned = await verifyInstalledDistribution(input)
      expect(pinned.current()).toBe(true)
      renameSync(chunk, join(base, 'original'))
      writeFileSync(chunk, 'export default 1')
      expect(pinned.current()).toBe(false)
      writeFileSync(chunk, 'export default 2')
      await expect(verifyInstalledDistribution(input)).rejects.toThrow(denied)
      writeFileSync(chunk, 'export default 1')
      writeFileSync(join(directory, 'lib', 'other.js'), 'export default 3')
      await expect(verifyInstalledDistribution(input)).rejects.toThrow(denied)
      const budget = { signal: AbortSignal.timeout(3000), deadlineMonoMs: performance.now() + 3000 }
      const inspect = () => ({ ...input, install: artifact, exclusion: artifact, coreDigest: artifact,
        overlayDigest: artifact, program: artifact })
      await expect(manageInstalledProfile({ inspect }, { kind: 'open' }, budget)).rejects.toThrow(denied)
      await expect(manageInstalledProfile({ inspect: () => undefined }, { kind: 'install' }, budget)).rejects.toThrow(denied)
    },
  )
})
