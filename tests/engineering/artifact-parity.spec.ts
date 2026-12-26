import { privateLauncherFixture } from '../support/packed-launcher.ts'
import { createHash } from 'node:crypto'
import {
  mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALIAS_PACKAGE_NAME, ALLOWED_DIFF_MEMBERS, REQUIRED_MEMBERS, SCOPED_PACKAGE_NAME,
  buildArtifactProvenance, compareNormalizedMembers, detectInstallationConflicts,
  findLatestDualArtifacts, normalizeTarball,
  transformAliasClient, transformAliasCordisPatch, transformAliasFiles, transformAliasPackageJson,
  verifyArtifactPair, verifyArtifactPairFromMaps, verifyPackedConsumption,
} from '../../scripts/lib/artifact-parity.mjs'
import { artifactKey } from '../../scripts/lib/artifact-store.mjs'
import { packTarball } from '../../scripts/lib/pack.mjs'
import { openTarGz } from '../../scripts/lib/tar.mjs'

const REPO_ROOT = process.cwd()
const roots: string[] = []

function scratchRoot(prefix: string): string {
  const root = join(REPO_ROOT, '.engineering', 'tmp', `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(root, { recursive: true })
  roots.push(root)
  return root
}

afterEach(() => {
  if (process.env.DSH_ENGINEERING_KEEP === '1') return
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

function tarHeader(name: string, size: number, type: string, mode: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8')
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(32, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

interface TarFixtureEntry {
  name: string
  content?: Buffer | string
  type?: string
  mode?: number
}

function writeTarGz(file: string, entries: TarFixtureEntry[]): void {
  mkdirSync(dirname(file), { recursive: true })
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const content = entry.content === undefined ? Buffer.alloc(0) : Buffer.from(entry.content)
    chunks.push(tarHeader(entry.name, content.length, entry.type ?? '0', entry.mode ?? 0o644))
    if (content.length > 0) chunks.push(content)
    const padding = (512 - (content.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  writeFileSync(file, gzipSync(Buffer.concat(chunks)))
}

function scopedManifestText(): string {
  return `${JSON.stringify({
    name: SCOPED_PACKAGE_NAME,
    version: '0.1.0',
    type: 'module',
    main: 'lib/index.js',
    types: 'lib/types/index.d.ts',
    exports: {
      '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
      './compat': { types: './lib/types/compat.d.ts', default: './lib/compat.js' },
      './client': { types: './lib/types/client/index.d.ts', default: './lib/client.js' },
      './package.json': './package.json',
      './locale/*.json': './locale/*.json',
    },
    files: ['lib/*.js', 'lib/types/**/*.d.ts', 'cordis.patch.yml', 'locale', 'public/multi-root-mark.svg'],
    icon: './public/multi-root-mark.svg',
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      client: { platform: 'web' },
    },
  }, null, 2)}\n`
}

const PATCH_TEXT = `# comment keeps @dsh-electron/dsh-plugin-multi-root-workspace untouched
- insert:
    - id: multi-root-client
      name: '@dsh-electron/dsh-plugin-multi-root-workspace'
    - id: multi-root-compat
      name: '@dsh-electron/dsh-plugin-multi-root-workspace/compat'
    - id: upstream
      name: 'some-other-package'
`

const CLIENT_TEXT = `window.__ModuleLoader__.load({
\tid: "@dsh-electron/dsh-plugin-multi-root-workspace",
\tfactory: () => {
\t\tconst BUNDLE_KEY = "@dsh-electron/dsh-plugin-multi-root-workspace";
\t\treturn BUNDLE_KEY;
\t}
});
`

function fixtureFiles(): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  for (const required of REQUIRED_MEMBERS) {
    const content = required === 'package/package.json'
      ? scopedManifestText()
      : required === 'package/cordis.patch.yml'
        ? PATCH_TEXT
        : required === 'package/lib/client.js'
          ? CLIENT_TEXT
          : required === 'package/lib/index.js'
            ? 'export const root = 1\n'
            : required === 'package/runtime/windows-askpass/askpass.exe'
              ? 'MZ fixture\n'
              : `fixture:${required}\n`
    files.set(required, Buffer.from(content))
  }
  files.set('package/lib/authority-launcher.js', Buffer.from(privateLauncherFixture))
  files.set('package/lib/compat.js', Buffer.from('export const compat = 1\n'))
  files.set('package/lib/types/index.d.ts', Buffer.from('export declare const root: number\n'))
  files.set('package/lib/types/compat.d.ts', Buffer.from('export declare const compat: number\n'))
  files.set('package/lib/types/client/index.d.ts', Buffer.from('export declare const client: number\n'))
  files.set('package/locale/en.json', Buffer.from('{"hello":"world"}\n'))
  return files
}

function rowsOf(files: Map<string, Buffer>): Array<{ path: string; type: string; mode: number; size: number; sha256: string }> {
  return [...files.entries()].map(([path, content]) => ({
    path,
    type: 'file',
    mode: 0o644,
    size: content.length,
    sha256: sha256(content),
  })).sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

function writeTarFromFiles(file: string, files: Map<string, Buffer>): void {
  writeTarGz(file, [...files.entries()].map(([name, content]) => ({ name, content, mode: 0o644 })))
}

describe('normalizeTarball', () => {
  it('returns sorted rows with header mode, type, size and sha256', async () => {
    const root = scratchRoot('artifact-normalize')
    const tarball = join(root, 'fixture.tgz')
    writeTarGz(tarball, [
      { name: 'package/lib', type: '5', mode: 0o755 },
      { name: 'package/lib/b.js', content: 'b\n', mode: 0o700 },
      { name: 'package/a.json', content: '{"a":1}\n', mode: 0o600 },
    ])
    const rows = await normalizeTarball(tarball)
    expect(rows.map(row => row.path)).toEqual([
      'package/a.json', 'package/lib', 'package/lib/b.js',
    ])
    expect(rows[0]).toEqual({
      path: 'package/a.json', type: 'file', mode: 0o600,
      size: Buffer.byteLength('{"a":1}\n'), sha256: sha256('{"a":1}\n'),
    })
    expect(rows[1]).toMatchObject({ path: 'package/lib', type: 'directory', mode: 0o755, size: 0 })
    expect(rows[2]).toMatchObject({ path: 'package/lib/b.js', type: 'file', mode: 0o700 })
    expect(rows[2].sha256).toBe(sha256('b\n'))
  })

  it('rejects symlink and path-traversal archive members via the tar reader', async () => {
    const root = scratchRoot('artifact-unsafe-tar')
    const symlink = join(root, 'symlink.tgz')
    writeTarGz(symlink, [
      { name: 'package/package.json', content: '{}', type: '0' },
      { name: 'package/link', type: '2' },
    ])
    await expect(openTarGz(symlink)).rejects.toThrow(/unsupported member type/u)

    const traversal = join(root, 'traversal.tgz')
    writeTarGz(traversal, [
      { name: 'package/../evil.js', content: 'evil' },
    ])
    await expect(openTarGz(traversal)).rejects.toThrow(/unsafe member path/u)

    const hardlink = join(root, 'hardlink.tgz')
    writeTarGz(hardlink, [
      { name: 'package/link', type: '1' },
    ])
    await expect(openTarGz(hardlink)).rejects.toThrow(/unsupported member type/u)
  })
})

describe('alias transforms', () => {
  it('changes only the manifest name and rejects other manifests', () => {
    const source = scopedManifestText()
    const transformed = transformAliasPackageJson(source)
    const parsed = JSON.parse(transformed)
    expect(parsed.name).toBe(ALIAS_PACKAGE_NAME)
    expect(parsed).toEqual({ ...JSON.parse(source), name: ALIAS_PACKAGE_NAME })
    expect(transformed).toBe(source.replace(
      `"name": "${SCOPED_PACKAGE_NAME}"`,
      `"name": "${ALIAS_PACKAGE_NAME}"`,
    ))
    expect(() => transformAliasPackageJson(transformed)).toThrow(/name must be/u)
    expect(() => transformAliasPackageJson('{"name":"other"}')).toThrow(/name must be/u)
    expect(() => transformAliasPackageJson('not json')).toThrow(/invalid package.json/u)
  })

  it('rewrites every cordis patch row name while keeping every other byte', () => {
    const transformed = transformAliasCordisPatch(PATCH_TEXT)
    expect(transformed).toBe(PATCH_TEXT.replaceAll(
      `'${SCOPED_PACKAGE_NAME}`,
      `'${ALIAS_PACKAGE_NAME}`,
    ))
    expect(transformed).toContain("@dsh-electron/dsh-plugin-multi-root-workspace untouched")
    expect(transformed).toContain("name: 'some-other-package'")
    expect(transformed).not.toContain(`name: '${SCOPED_PACKAGE_NAME}`)
    expect(transformAliasCordisPatch(transformed)).toBe(transformed)
  })

  it('rewrites only the browser module-loader id and rejects ambiguous bundles', () => {
    const transformed = transformAliasClient(CLIENT_TEXT)
    expect(transformed).toBe(CLIENT_TEXT.replace(
      `id: "${SCOPED_PACKAGE_NAME}"`,
      `id: "${ALIAS_PACKAGE_NAME}"`,
    ))
    expect(transformed).toContain(`const BUNDLE_KEY = "${SCOPED_PACKAGE_NAME}";`)
    expect(() => transformAliasClient(`const x = "${SCOPED_PACKAGE_NAME}"`)).toThrow(/exactly one/u)
    expect(() => transformAliasClient(`id: "${SCOPED_PACKAGE_NAME}"\nid: "${SCOPED_PACKAGE_NAME}"`)).toThrow(/exactly one/u)
  })

  it('transforms only the three allowed files in a package map', () => {
    const scoped = fixtureFiles()
    const alias = transformAliasFiles(scoped)
    expect(alias.size).toBe(scoped.size)
    for (const [path, content] of scoped) {
      if (path === 'package/package.json') expect(alias.get(path)!.toString()).toContain(`"name": "${ALIAS_PACKAGE_NAME}"`)
      else if (path === 'package/cordis.patch.yml') expect(alias.get(path)!.toString()).not.toContain(`name: '${SCOPED_PACKAGE_NAME}`)
      else if (path === 'package/lib/client.js') expect(alias.get(path)!.toString()).toContain(`id: "${ALIAS_PACKAGE_NAME}"`)
      else expect(alias.get(path)!.equals(content)).toBe(true)
    }
  })
})

describe('normalized member comparison', () => {
  it('accepts a pair whose only differences are the three allowed members', () => {
    const scoped = fixtureFiles()
    const alias = transformAliasFiles(scoped)
    const result = compareNormalizedMembers(rowsOf(scoped), rowsOf(alias))
    expect(new Set(result.differences.map(item => item.path))).toEqual(new Set(ALLOWED_DIFF_MEMBERS))
    expect(result.checked).toBe(scoped.size)
  })

  it('rejects tampered bytes, mode changes, missing members and extra members', () => {
    const scoped = fixtureFiles()
    const alias = transformAliasFiles(scoped)
    const scopedRows = rowsOf(scoped)
    const aliasRows = rowsOf(alias)

    const tampered = aliasRows.map(row =>
      row.path === 'package/lib/index.js'
        ? { ...row, sha256: sha256('tampered\n'), size: Buffer.byteLength('tampered\n') }
        : row)
    expect(() => compareNormalizedMembers(scopedRows, tampered)).toThrow(/package\/lib\/index\.js sha256 differs/u)

    const modeTampered = aliasRows.map(row =>
      row.path === 'package/lib/index.js' ? { ...row, mode: 0o755 } : row)
    expect(() => compareNormalizedMembers(scopedRows, modeTampered)).toThrow(/mode differs/u)

    const allowedModeTampered = aliasRows.map(row =>
      row.path === 'package/cordis.patch.yml' ? { ...row, mode: 0o600 } : row)
    expect(() => compareNormalizedMembers(scopedRows, allowedModeTampered)).toThrow(/mode differs/u)

    const missing = aliasRows.filter(row => row.path !== 'package/README.md')
    expect(() => compareNormalizedMembers(scopedRows, missing)).toThrow(/missing from alias: package\/README\.md/u)

    const extra = [...aliasRows, {
      path: 'package/lib/extra.js', type: 'file', mode: 0o644,
      size: 1, sha256: sha256('x'),
    }]
    expect(() => compareNormalizedMembers(scopedRows, extra)).toThrow(/extra in alias: package\/lib\/extra\.js/u)
  })
})

describe('verifyArtifactPairFromMaps', () => {
  it('accepts the exact alias transform and rejects non-allowed or missing content', () => {
    const scoped = fixtureFiles()
    const alias = transformAliasFiles(scoped)
    const result = verifyArtifactPairFromMaps(scoped, alias)
    expect(result.ok).toBe(true)
    expect(result.scoped.name).toBe(SCOPED_PACKAGE_NAME)
    expect(result.alias.name).toBe(ALIAS_PACKAGE_NAME)
    expect(new Set(result.allowedDifferences.map((item: { path: string }) => item.path))).toEqual(new Set(ALLOWED_DIFF_MEMBERS))

    const tampered = new Map(alias)
    tampered.set('package/lib/index.js', Buffer.from('export const root = 2\n'))
    expect(() => verifyArtifactPairFromMaps(scoped, tampered)).toThrow(/sha256 differs/u)

    const missing = new Map(alias)
    missing.delete('package/README.md')
    expect(() => verifyArtifactPairFromMaps(scoped, missing)).toThrow(/missing from alias: package\/README\.md/u)

    const extra = new Map(alias)
    extra.set('package/lib/extra.js', Buffer.from('export {}\n'))
    expect(() => verifyArtifactPairFromMaps(scoped, extra)).toThrow(/extra in alias: package\/lib\/extra\.js/u)
  })

  it('rejects forbidden files, missing required members, missing exports and bad manifests', () => {
    const base = fixtureFiles()
    const withExtra = (path: string, content = 'x') => {
      const scoped = new Map(base)
      scoped.set(path, Buffer.from(content))
      const alias = transformAliasFiles(scoped)
      return ["package/package.json", "package/cordis.patch.yml", "package/lib/client.js"].includes(path)
        ? { scoped, alias }
        : { scoped, alias }
    }
    for (const forbidden of [
      'package/lib/client.js.map', 'package/tests/helper.js', 'package/lib/foo.spec.js',
      'package/lib/foo.test.js', 'package/lib/remote-broker.js',
      'package/scripts/ssh-broker/broker.js', 'package/lib/types/remote/broker/main.d.ts',
      'package/lib/types/remote/profile-guard.d.ts', 'package/lib/types/client/remote-custody.d.ts',
    ]) {
      const { scoped, alias } = withExtra(forbidden)
      expect(() => verifyArtifactPairFromMaps(scoped, alias)).toThrow(/rejected|not in the allowed production file set/u)
    }

    const missingRequired = new Map(base)
    missingRequired.delete('package/README.md')
    const missingAlias = transformAliasFiles(missingRequired)
    expect(() => verifyArtifactPairFromMaps(missingRequired, missingAlias)).toThrow(/missing required member package\/README\.md/u)

    const missingExportTarget = new Map(base)
    missingExportTarget.delete('package/lib/compat.js')
    const missingExportAlias = transformAliasFiles(missingExportTarget)
    expect(() => verifyArtifactPairFromMaps(missingExportTarget, missingExportAlias)).toThrow(/exports target \.\/lib\/compat\.js/u)

    // Manifest tampered beyond name.
    const badManifestScoped = new Map(base)
    badManifestScoped.set('package/package.json', Buffer.from(scopedManifestText().replace('"version": "0.1.0"', '"version": "9.9.9"').replace(SCOPED_PACKAGE_NAME, SCOPED_PACKAGE_NAME)))
    const badManifestAlias = transformAliasFiles(badManifestScoped)
    const aliasManifest = JSON.parse(badManifestAlias.get('package/package.json')!.toString())
    aliasManifest.description = 'unexpected'
    badManifestAlias.set('package/package.json', Buffer.from(`${JSON.stringify(aliasManifest, null, 2)}\n`))
    expect(() => verifyArtifactPairFromMaps(badManifestScoped, badManifestAlias)).toThrow(/fields differ beyond name|exact allowed transform/u)

    // Missing dsh.client bare anchor in manifest.
    const noAnchorScoped = new Map(base)
    const manifest = JSON.parse(scopedManifestText())
    delete manifest.dsh.client
    noAnchorScoped.set('package/package.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`))
    const noAnchorAlias = transformAliasFiles(noAnchorScoped)
    expect(() => verifyArtifactPairFromMaps(noAnchorScoped, noAnchorAlias)).toThrow(/dsh\.client is missing/u)

    // Missing bare cordis anchor row.
    const noAnchorPatch = new Map(base)
    noAnchorPatch.set('package/cordis.patch.yml', Buffer.from(PATCH_TEXT.replace(`    - id: multi-root-client\n      name: '${SCOPED_PACKAGE_NAME}'\n`, '')))
    const noAnchorPatchAlias = transformAliasFiles(noAnchorPatch)
    expect(() => verifyArtifactPairFromMaps(noAnchorPatch, noAnchorPatchAlias)).toThrow(/no bare package anchor row/u)
  })
})

describe('installation conflict detection', () => {
  const writePackage = (root: string, segments: string[], name: string) => {
    const directory = join(root, ...segments)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
    return directory
  }

  it('accepts a single clean installation and rejects mixed, duplicate and symlinked installs', () => {
    const root = scratchRoot('artifact-install-conflicts')
    const clean = join(root, 'clean')
    const cleanScoped = writePackage(clean, ['node_modules', '@dsh-electron', 'dsh-plugin-multi-root-workspace'], SCOPED_PACKAGE_NAME)
    expect(detectInstallationConflicts({ consumerRoot: clean, expectedPackageName: SCOPED_PACKAGE_NAME }).ok).toBe(true)

    const mixed = join(root, 'mixed')
    writePackage(mixed, ['node_modules', '@dsh-electron', 'dsh-plugin-multi-root-workspace'], SCOPED_PACKAGE_NAME)
    writePackage(mixed, ['node_modules', 'dsh-plugin-multi-root-workspace'], ALIAS_PACKAGE_NAME)
    const mixedResult = detectInstallationConflicts({ consumerRoot: mixed, expectedPackageName: SCOPED_PACKAGE_NAME })
    expect(mixedResult.ok).toBe(false)
    expect(mixedResult.failures.join('\n')).toContain('mixed installation')

    const duplicate = join(root, 'duplicate')
    writePackage(duplicate, ['node_modules', 'dsh-plugin-multi-root-workspace'], ALIAS_PACKAGE_NAME)
    writePackage(duplicate, ['node_modules', 'nested', 'node_modules', 'dsh-plugin-multi-root-workspace'], ALIAS_PACKAGE_NAME)
    const duplicateResult = detectInstallationConflicts({ consumerRoot: duplicate, expectedPackageName: ALIAS_PACKAGE_NAME })
    expect(duplicateResult.ok).toBe(false)
    expect(duplicateResult.failures.join('\n')).toContain('duplicate installation')

    const drift = join(root, 'drift')
    mkdirSync(join(drift, 'node_modules'), { recursive: true })
    const link = join(drift, 'node_modules', ALIAS_PACKAGE_NAME)
    symlinkSync(cleanScoped, link, process.platform === 'win32' ? 'junction' : 'dir')
    const driftResult = detectInstallationConflicts({ consumerRoot: drift, expectedPackageName: ALIAS_PACKAGE_NAME })
    expect(driftResult.ok).toBe(false)
    expect(driftResult.failures.join('\n')).toMatch(/symbolic link|realpath drift|does not match/u)

    const missing = join(root, 'missing')
    mkdirSync(join(missing, 'node_modules'), { recursive: true })
    const missingResult = detectInstallationConflicts({ consumerRoot: missing, expectedPackageName: SCOPED_PACKAGE_NAME })
    expect(missingResult.ok).toBe(false)
    expect(missingResult.failures.join('\n')).toContain('missing')
  })
})

describe('artifact freshness', () => {
  interface SourceIdentity {
    commit: string
    tree: string
    dirty: boolean
  }

  function writePairArtifacts(root: string, relativeDir: string, source: SourceIdentity) {
    const inputDigest = sha256(relativeDir)
    const key = artifactKey(inputDigest)
    const dir = join(root, '.engineering/artifacts/dual', key)
    mkdirSync(dir, { recursive: true })
    const scopedTarball = join(dir, 'scoped.tgz')
    const aliasTarball = join(dir, 'alias.tgz')
    const scopedFiles = fixtureFiles()
    const aliasFiles = transformAliasFiles(scopedFiles)
    writeTarFromFiles(scopedTarball, scopedFiles)
    writeTarFromFiles(aliasTarball, aliasFiles)
    const scopedBytes = readFileSync(scopedTarball)
    const aliasBytes = readFileSync(aliasTarball)
    const verification = verifyArtifactPairFromMaps(scopedFiles, aliasFiles)
    const build = {
      key, inputDigest,
      libDigest: sha256('freshness-lib-digest'),
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
    }
    const artifacts = [
      { name: SCOPED_PACKAGE_NAME, version: '0.1.0', sha256: sha256(scopedBytes), bytes: scopedBytes.length },
      { name: ALIAS_PACKAGE_NAME, version: '0.1.0', sha256: sha256(aliasBytes), bytes: aliasBytes.length },
    ]
    const normalized = {
      memberCount: verification.memberCount,
      scopedDigest: verification.scopedDigest,
      aliasDigest: verification.aliasDigest,
      comparisonDigest: verification.comparisonDigest,
      normalizedDigest: verification.normalizedDigest,
      allowedDifferences: verification.allowedDifferences,
    }
    const manifest = {
      schema: 1,
      build,
      packages: [
        {
          name: SCOPED_PACKAGE_NAME, version: '0.1.0', sha256: artifacts[0].sha256,
          bytes: artifacts[0].bytes, tarball: 'scoped.tgz',
        },
        {
          name: ALIAS_PACKAGE_NAME, version: '0.1.0', sha256: artifacts[1].sha256,
          bytes: artifacts[1].bytes, tarball: 'alias.tgz',
        },
      ],
      normalized,
      provenance: buildArtifactProvenance({
        root, build, artifacts, normalized, sourceIdentity: source,
      }),
    }
    writeFileSync(join(root, '.engineering/build.json'), JSON.stringify(build))
    const manifestFile = join(dir, 'manifest.json')
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
    return { dir, manifestFile, manifest, scopedTarball, aliasTarball }
  }

  const current: SourceIdentity = { commit: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: false }
  const stale: SourceIdentity = { commit: 'c'.repeat(40), tree: 'd'.repeat(40), dirty: false }

  it('accepts current matching provenance and rejects stale or dirty manifests', async () => {
    const currentRoot = scratchRoot('freshness-current')
    const currentPair = writePairArtifacts(currentRoot, '.engineering/artifacts/dual/current', current)
    const verified = await verifyArtifactPair(currentPair.scopedTarball, currentPair.aliasTarball, {
      root: currentRoot, sourceIdentity: current,
    })
    expect(verified.provenance.ok).toBe(true)

    const latest = findLatestDualArtifacts({ root: currentRoot, sourceIdentity: current })
    expect(latest?.dir).toBe(currentPair.dir)
    expect(() => findLatestDualArtifacts({ root: currentRoot, sourceIdentity: { ...current, dirty: true } }))
      .toThrow(/current checkout is dirty/u)
    expect(() => findLatestDualArtifacts({ root: currentRoot, sourceIdentity: { ...current, sourceDigest: 'f'.repeat(64) } }))
      .toThrow(/snapshot digest mismatch/u)

    const staleRoot = scratchRoot('freshness-stale')
    const stalePair = writePairArtifacts(staleRoot, '.engineering/artifacts/dual/stale', stale)
    await expect(verifyArtifactPair(stalePair.scopedTarball, stalePair.aliasTarball, {
      root: staleRoot, sourceIdentity: current,
    })).rejects.toThrow(
      new RegExp(`stale dual artifacts: built from ${stale.commit}/${stale.tree} but checkout is ${current.commit}/${current.tree}; run build:artifacts`, 'u'),
    )
    expect(() => findLatestDualArtifacts({ root: staleRoot, sourceIdentity: current }))
      .toThrow(/stale dual artifacts: built from .* but checkout is .*; run build:artifacts/u)

    const dirtyRoot = scratchRoot('freshness-dirty')
    const dirtyIdentity = { commit: current.commit, tree: current.tree, dirty: true }
    const dirtyPair = writePairArtifacts(dirtyRoot, '.engineering/artifacts/dual/dirty', dirtyIdentity)
    await expect(verifyArtifactPair(dirtyPair.scopedTarball, dirtyPair.aliasTarball, {
      root: dirtyRoot, sourceIdentity: current,
    })).rejects.toThrow(/stale dual artifacts: built from dirty checkout/u)
    expect(() => findLatestDualArtifacts({ root: dirtyRoot, sourceIdentity: current }))
      .toThrow(/stale dual artifacts: built from dirty checkout/u)
  }, 60_000)

  it('rejects stale newest manifest instead of falling back to an older current manifest', () => {
    const root = scratchRoot('freshness-fallback')
    const olderCurrent = writePairArtifacts(root, '.engineering/artifacts/dual/a-current', current)
    const newerStale = writePairArtifacts(root, '.engineering/artifacts/dual/z-stale', stale)
    const oldTime = new Date(Date.now() - 60_000)
    const newTime = new Date()
    utimesSync(olderCurrent.manifestFile, oldTime, oldTime)
    utimesSync(newerStale.manifestFile, newTime, newTime)
    expect(() => findLatestDualArtifacts({ root, sourceIdentity: current }))
      .toThrow(/stale dual artifacts: built from .* but checkout is .*; run build:artifacts/u)
    const active = join(root, '.engineering/build.json')
    writeFileSync(active, JSON.stringify(olderCurrent.manifest.build))
    expect(findLatestDualArtifacts({ root, sourceIdentity: current })?.dir).toBe(olderCurrent.dir)
    writeFileSync(active, JSON.stringify({ ...olderCurrent.manifest.build, libDigest: sha256('other') }))
    expect(() => findLatestDualArtifacts({ root, sourceIdentity: current })).toThrow(/active build/u)
    rmSync(active)
    expect(findLatestDualArtifacts({ root, sourceIdentity: current })).toBeUndefined()
  })

  it('recomputes builder key and flags even when all copies of an identity were changed together', async () => {
    const root = scratchRoot('freshness-builder')
    const pair = writePairArtifacts(root, 'builder', current)
    const verify = () => verifyArtifactPair(pair.scopedTarball, pair.aliasTarball, { root, sourceIdentity: current })
    const { manifest } = pair
    const replace = () => writeFileSync(pair.manifestFile, JSON.stringify(manifest))
    manifest.provenance.toolchain.flagsDigest = sha256('different')
    replace()
    await expect(verify()).rejects.toThrow(/flagsDigest/u)
    const key = sha256('another-key')
    manifest.build.key = key
    manifest.provenance.build.key = key
    replace()
    await expect(verify()).rejects.toThrow(/buildKey/u)
  })
})

describe('packed consumer verification', () => {
  it('extracts and consumes both packages, rejects unexported subpaths and negative installs', async () => {
    const root = scratchRoot('artifact-consumption')
    const scopedTarball = join(root, 'scoped.tgz')
    const aliasTarball = join(root, 'alias.tgz')
    const scoped = fixtureFiles()
    const alias = transformAliasFiles(scoped)
    writeTarFromFiles(scopedTarball, scoped)
    writeTarFromFiles(aliasTarball, alias)

    const summary = await verifyPackedConsumption(scopedTarball, aliasTarball, {
      root: REPO_ROOT,
      keep: process.env.DSH_ENGINEERING_KEEP === '1',
    })
    expect(summary.ok).toBe(true)
    expect(summary.packages.map((item: { name: string }) => item.name)).toEqual([SCOPED_PACKAGE_NAME, ALIAS_PACKAGE_NAME])
    for (const item of summary.packages) {
      expect(item.unexportedRejected).toBe(true)
      expect(item.unexportedCode).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED')
      expect(item.imported).toContain(item.name)
      expect(item.imported).toContain(`${item.name}/compat`)
      expect(item.imported).toContain(`${item.name}/client`)
      expect(item.rowSpecifiers).toContain(item.name)
      expect(item.rowSpecifiers).toContain(`${item.name}/compat`)
      expect(item.clientLoaderIds).toEqual([item.name])
    }
    expect(summary.negatives.mixedInstall.rejected).toBe(true)
    expect(summary.negatives.symlinkDrift.rejected).toBe(true)
    const missingTamper = summary.negatives.tamper.filter((item: { kind?: string }) => item.kind === 'missing-member')
    expect(missingTamper).toHaveLength(2)
    expect(summary.negatives.tamper.map((item: { kind?: string }) => item.kind)).toEqual(expect.arrayContaining([
      'missing-member', 'mutated-member', 'hidden-hook-conditional-export',
    ]))
    expect(summary.negatives.tamper.every((item: { rejected: boolean }) => item.rejected)).toBe(true)
  }, 60_000)
})

describe('real pack smoke', () => {
  it('packs a tiny fixture with pnpm and normalizes its tarball', async () => {
    const root = scratchRoot('artifact-real-pack')
    const packageDir = join(root, 'package-src')
    const destination = join(root, 'packed')
    mkdirSync(join(packageDir, 'lib'), { recursive: true })
    mkdirSync(destination, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify({
      name: 'fixture-pack-smoke', version: '1.0.0', type: 'module',
      files: ['lib/*.js', 'LICENSE', 'package.json'],
    }, null, 2)}\n`)
    writeFileSync(join(packageDir, 'LICENSE'), 'fixture license\n')
    writeFileSync(join(packageDir, 'lib', 'index.js'), 'export const ok = true\n')
    const { tarball } = packTarball(destination, packageDir)
    const rows = await normalizeTarball(tarball)
    expect(rows.map(row => row.path)).toEqual([
      'package/LICENSE', 'package/lib/index.js', 'package/package.json',
    ])
    expect(rows.every(row => row.type === 'file' && row.size > 0 && /^[0-9a-f]{64}$/u.test(row.sha256))).toBe(true)
    const reader = await openTarGz(tarball)
    expect(reader.members.get('package/lib/index.js')?.mode).toBeGreaterThan(0)
  }, 30_000)
})
