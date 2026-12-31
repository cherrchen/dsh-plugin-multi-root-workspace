import { artifactKey } from '../../scripts/lib/artifact-store.mjs'
import { privateLauncherFixture } from '../support/packed-launcher.ts'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALIAS_PACKAGE_NAME, ALLOWED_DIFF_MEMBERS, REQUIRED_MEMBERS, SCOPED_PACKAGE_NAME,
  buildArtifactProvenance, findLatestDualArtifacts, transformAliasFiles,
  verifyArtifactPair, verifyArtifactPairFromMaps, verifyPackedConsumption,
} from '../../scripts/lib/artifact-parity.mjs'
import { verifyPackedTypes } from '../../scripts/check-packed-types.mjs'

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

function writeTarFromFiles(file: string, files: Map<string, Buffer>): void {
  mkdirSync(dirname(file), { recursive: true })
  const chunks: Buffer[] = []
  for (const [name, content] of files) {
    chunks.push(tarHeader(name, content.length, '0', 0o644))
    if (content.length > 0) chunks.push(content)
    const padding = (512 - (content.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  writeFileSync(file, gzipSync(Buffer.concat(chunks)))
}

function baseManifest(): Record<string, any> {
  return {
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
  }
}

const PATCH_TEXT = `- insert:
    - id: multi-root-client
      name: '@dsh-electron/dsh-plugin-multi-root-workspace'
    - id: multi-root-compat
      name: '@dsh-electron/dsh-plugin-multi-root-workspace/compat'
`

const CLIENT_TEXT = `window.__ModuleLoader__.load({
\tid: "@dsh-electron/dsh-plugin-multi-root-workspace",
\tfactory: () => ({})
});
`

function fixtureFiles(manifest: Record<string, any> = baseManifest(), extras: Record<string, string> = {}): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  for (const required of REQUIRED_MEMBERS) {
    const content = required === 'package/package.json'
      ? `${JSON.stringify(manifest, null, 2)}\n`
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
  for (const [path, content] of Object.entries(extras)) files.set(path, Buffer.from(content))
  return files
}

describe('packed consumer hardening', () => {
  it('verifies alias packed types under the actual alias package name', async () => {
    const root = scratchRoot('alias-types')
    const scopedTarball = join(root, 'scoped.tgz')
    const aliasTarball = join(root, 'alias.tgz')
    const scoped = fixtureFiles()
    writeTarFromFiles(scopedTarball, scoped)
    writeTarFromFiles(aliasTarball, transformAliasFiles(scoped))

    const aliasResult = await verifyPackedTypes(aliasTarball)
    expect(aliasResult.packageName).toBe(ALIAS_PACKAGE_NAME)
    expect(aliasResult.exports.map((item: { subpath: string }) => item.subpath)).toEqual([
      '.', './client', './compat',
    ])
    expect(aliasResult.conditions['./client']).toEqual({
      types: './lib/types/client/index.d.ts',
      default: './lib/client.js',
    })
    await expect(verifyPackedTypes(aliasTarball, { expectedPackageName: SCOPED_PACKAGE_NAME }))
      .rejects.toThrow(/tarball package name/u)

    const scopedResult = await verifyPackedTypes(scopedTarball, { expectedPackageName: SCOPED_PACKAGE_NAME })
    expect(scopedResult.packageName).toBe(SCOPED_PACKAGE_NAME)
  }, 60_000)

  it('rejects an absent private launcher', () => {
    const scoped = fixtureFiles()
    scoped.delete('package/lib/authority-launcher.js')
    expect(() => verifyArtifactPairFromMaps(scoped, transformAliasFiles(scoped))).toThrow(/authority-launcher/u)
  })

  it.each([
    ['verifyInstalledModes', 'missing', /private launcher lacks verifyInstalledModes/u],
    ['serveInstalledHost', 'missing', /private launcher lacks serveInstalledHost/u],
    ['serveInstalledHost() {', 'serveInstalledHost() { return true;', /installed launcher consulted a deployment/u],
    ["throw new Error('private-launch-required')", 'return true', /without supervised IPC/u],
  ] as const)('rejects a packed private launcher with a changed %s', async (before, after, reason) => {
    const root = scratchRoot('private-launch')
    const file = 'package/lib/authority-launcher.js'
    const scoped = fixtureFiles()
    const source = scoped.get(file)!.toString()
    expect(source).toContain(before)
    scoped.set(file, Buffer.from(source.replace(before, after)))
    const a = join(root, 'scoped.tgz')
    const b = join(root, 'alias.tgz')
    writeTarFromFiles(a, scoped)
    writeTarFromFiles(b, transformAliasFiles(scoped))
    await expect(verifyPackedConsumption(a, b, { root: REPO_ROOT })).rejects.toThrow(reason)
  })

  it('supports import+default export conditions and rejects missing/hidden targets', async () => {
    const root = scratchRoot('condition-exports')
    const manifest = baseManifest()
    manifest.exports['.'] = {
      types: './lib/types/index.d.ts',
      import: './lib/index.js',
      default: './lib/index.js',
    }
    const scoped = fixtureFiles(manifest)
    const alias = transformAliasFiles(scoped)
    const scopedTarball = join(root, 'scoped.tgz')
    const aliasTarball = join(root, 'alias.tgz')
    writeTarFromFiles(scopedTarball, scoped)
    writeTarFromFiles(aliasTarball, alias)
    const summary = await verifyPackedConsumption(scopedTarball, aliasTarball, { root: REPO_ROOT })
    expect(summary.ok).toBe(true)
    expect(summary.packages[0].conditionMap['.']).toMatchObject({
      types: './lib/types/index.d.ts',
      import: './lib/index.js',
      default: './lib/index.js',
    })
    expect(summary.packages[0].exportsResolved).toContain('.')
    for (const item of summary.packages) {
      expect(item.privateLauncherRejected).toBe(true)
      expect(item.unexportedSpecifiers).toContain(item.name + '/lib/authority-launcher.js')
    }

    const missing = baseManifest()
    missing.exports['.'] = {
      types: './lib/types/index.d.ts',
      default: './lib/missing.js',
    }
    const missingScoped = fixtureFiles(missing)
    expect(() => verifyArtifactPairFromMaps(missingScoped, transformAliasFiles(missingScoped)))
      .toThrow(/exports target \.\/lib\/missing\.js is not in the tarball/u)

    const missingImport = baseManifest()
    missingImport.exports['.'] = {
      types: './lib/types/index.d.ts',
      import: './lib/missing-import.js',
      default: './lib/index.js',
    }
    const missingImportScoped = fixtureFiles(missingImport)
    expect(() => verifyArtifactPairFromMaps(missingImportScoped, transformAliasFiles(missingImportScoped)))
      .toThrow(/exports target \.\/lib\/missing-import\.js is not in the tarball/u)

    const hidden = baseManifest()
    hidden.exports['.'] = {
      types: './lib/types/index.d.ts',
      default: './lib/hidden-hook-chunk.js',
    }
    const hiddenScoped = fixtureFiles(hidden, {
      'package/lib/hidden-hook-chunk.js': 'export const hiddenTestHook = true\n',
    })
    expect(() => verifyArtifactPairFromMaps(hiddenScoped, transformAliasFiles(hiddenScoped)))
      .toThrow(/not the canonical public entry/u)
  }, 60_000)

  it('rejects hidden hook chunks reachable through added conditional exports', () => {
    const manifest = baseManifest()
    manifest.exports['.'] = {
      types: './lib/types/index.d.ts',
      default: './lib/index.js',
      test: './lib/hidden-hook-chunk.js',
    }
    const scoped = fixtureFiles(manifest, {
      'package/lib/hidden-hook-chunk.js': 'export const hiddenTestHook = true\n',
    })
    expect(() => verifyArtifactPairFromMaps(scoped, transformAliasFiles(scoped)))
      .toThrow(/condition "test" is not allowed/u)

    const newSubpath = baseManifest()
    newSubpath.exports['./testhooks'] = {
      types: './lib/types/index.d.ts',
      default: './lib/testhooks.js',
    }
    const scopedNew = fixtureFiles(newSubpath, {
      'package/lib/testhooks.js': 'export const hiddenTestHook = true\n',
    })
    expect(() => verifyArtifactPairFromMaps(scopedNew, transformAliasFiles(scopedNew)))
      .toThrow(/not in the public export allowlist/u)

    // Extra hidden chunk only in the alias is rejected by normalized parity.
    const base = fixtureFiles()
    const aliasWithChunk = transformAliasFiles(base)
    aliasWithChunk.set('package/lib/hidden-hook-chunk.js', Buffer.from('export const hiddenTestHook = true\n'))
    expect(() => verifyArtifactPairFromMaps(base, aliasWithChunk))
      .toThrow(/extra in alias: package\/lib\/hidden-hook-chunk\.js/u)
  })

  it('links only required runtime dependencies/peers in the minimal consumer and reports optional peers', async () => {
    const root = scratchRoot('minimal-peers')
    const manifest = baseManifest()
    manifest.dependencies = { ignore: '^7.0.17' }
    manifest.peerDependencies = {
      zod: '^4.6.7',
      '@deepseek-ai/dsh-tools': '*',
      '@deepseek-ai/dsh-llm': '*',
    }
    manifest.peerDependenciesMeta = {
      '@deepseek-ai/dsh-tools': { optional: true },
      '@deepseek-ai/dsh-llm': { optional: true },
    }
    const scoped = fixtureFiles(manifest)
    const scopedTarball = join(root, 'scoped.tgz')
    const aliasTarball = join(root, 'alias.tgz')
    writeTarFromFiles(scopedTarball, scoped)
    writeTarFromFiles(aliasTarball, transformAliasFiles(scoped))
    const summary = await verifyPackedConsumption(scopedTarball, aliasTarball, { root: REPO_ROOT })
    expect(summary.ok).toBe(true)
    for (const item of summary.packages) {
      expect(item.minimalPeers.hostPeers).toEqual(expect.arrayContaining(['ignore', 'zod']))
      expect(item.minimalPeers.hostPeers).not.toContain('@deepseek-ai/dsh-tools')
      expect(item.minimalPeers.hostPeers).not.toContain('@deepseek-ai/dsh-llm')
      expect(item.minimalPeers.optionalPeers.declared).toEqual([
        '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools',
      ])
      expect(item.minimalPeers.optionalPeers.staticallyRequired).toEqual([])
      expect(item.minimalPeers.optionalPeers.notStaticallyRequired).toEqual([
        '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools',
      ])
      expect(item.minimalPeers.imported).toContain(item.name)
      expect(item.minimalPeers.imported).toContain(`${item.name}/client`)
      expect(summary.optionalPeersNotStaticallyRequired[item.name]).toEqual([
        '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools',
      ])
    }
  }, 60_000)

  it('detects mutated non-allowed member bytes and hidden hook tamper in the negative matrix', async () => {
    const root = scratchRoot('tamper-matrix')
    const scoped = fixtureFiles()
    const scopedTarball = join(root, 'scoped.tgz')
    const aliasTarball = join(root, 'alias.tgz')
    writeTarFromFiles(scopedTarball, scoped)
    writeTarFromFiles(aliasTarball, transformAliasFiles(scoped))
    const summary = await verifyPackedConsumption(scopedTarball, aliasTarball, { root: REPO_ROOT })
    expect(summary.ok).toBe(true)
    const byKind = new Map(summary.negatives.tamper.map((item: { kind: string }) => [item.kind, item]))
    expect(byKind.get('mutated-member')).toMatchObject({
      name: ALIAS_PACKAGE_NAME, member: 'lib/compat.js', rejected: true,
    })
    expect(byKind.get('hidden-hook-conditional-export')).toMatchObject({
      name: ALIAS_PACKAGE_NAME, member: 'lib/hidden-hook-chunk.js',
      rejected: true, structuralRejected: true, parityRejected: true,
    })
    expect(summary.negatives.tamper.filter((item: { kind: string }) => item.kind === 'missing-member')).toHaveLength(2)
    expect(summary.packages.every((item: { unexportedRejected: boolean }) => item.unexportedRejected)).toBe(true)
    expect(summary.packages[0].unexportedSpecifiers).toEqual(expect.arrayContaining([
      `${SCOPED_PACKAGE_NAME}/lib/index.js`,
      `${SCOPED_PACKAGE_NAME}/lib/types/index.d.ts`,
      `${SCOPED_PACKAGE_NAME}/internal/not-exported.js`,
    ]))
  }, 60_000)

  it('builds deterministic provenance and validates manifest artifact hashes and cross identity', async () => {
    const buildRoot = scratchRoot('provenance-root')
    mkdirSync(join(buildRoot, '.engineering', 'metafile'), { recursive: true })
    writeFileSync(join(buildRoot, 'package.json'), `${JSON.stringify({
      name: SCOPED_PACKAGE_NAME,
      version: '0.1.0',
      dependencies: { ignore: '^7.0.17', zod: '^4.6.7' },
      peerDependencies: { '@deepseek-ai/cordis': '4.2.0-alpha.3', '@deepseek-ai/dsh-tools': '*' },
      peerDependenciesMeta: { '@deepseek-ai/dsh-tools': { optional: true } },
    }, null, 2)}\n`)
    const metafileText = `${JSON.stringify({
      outputs: { 'lib/index.js': { bytes: 12, isEntry: true } },
    }, null, 2)}\n`
    writeFileSync(join(buildRoot, '.engineering', 'metafile', 'host.json'), metafileText)
    const build = {
      key: artifactKey(sha256('input-digest')),
      inputDigest: sha256('input-digest'),
      libDigest: sha256('lib-digest'),
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
    }
    const artifacts = [
      { name: SCOPED_PACKAGE_NAME, version: '0.1.0', sha256: sha256('scoped'), bytes: 10 },
      { name: ALIAS_PACKAGE_NAME, version: '0.1.0', sha256: sha256('alias'), bytes: 9 },
    ]
    const normalized = {
      memberCount: 4,
      scopedDigest: sha256('scoped-digest'),
      aliasDigest: sha256('alias-digest'),
      comparisonDigest: sha256('core-digest'),
      normalizedDigest: sha256('core-digest'),
      allowedDifferences: ALLOWED_DIFF_MEMBERS.map(path => ({ path })),
    }
    const first = buildArtifactProvenance({ root: buildRoot, build, artifacts, normalized })
    const second = buildArtifactProvenance({ root: buildRoot, build, artifacts, normalized })
    expect(second).toEqual(first)
    expect(first.metafiles.present).toBe(true)
    expect(first.metafiles.files[0].sha256).toBe(sha256(metafileText))
    expect(first.metafiles.files[0].entries).toEqual([{ path: 'lib/index.js', bytes: 12, isEntry: true }])
    expect(first.source).toMatchObject({
      version: 1,
      dirty: expect.any(Boolean),
      complete: expect.any(Boolean),
    })
    expect(first.toolchain).toMatchObject({
      node: process.versions.node,
      abi: process.versions.modules,
      platform: process.platform,
      arch: process.arch,
    })
    expect(first.toolchain.lockfileSha256 === null || /^[0-9a-f]{64}$/u.test(first.toolchain.lockfileSha256)).toBe(true)
    expect(first.dependencyGraph.count).toBe(4)
    expect(first.dependencyGraph.runtime).toEqual(['ignore', 'zod'])
    expect(first.dependencyGraph.optionalPeers).toEqual(['@deepseek-ai/dsh-tools'])
    expect(first.artifacts.scoped.sha256).toBe(artifacts[0].sha256)
    expect(first.normalized.coreDigest).toBe(normalized.comparisonDigest)
    expect(first.normalized.allowedDifferencePaths).toEqual([...ALLOWED_DIFF_MEMBERS].sort())
    expect(() => buildArtifactProvenance({
      root: scratchRoot('provenance-no-meta'),
      build,
      artifacts,
      normalized,
      requireMetafiles: true,
    })).toThrow(/metafiles are required/u)

    const root = scratchRoot('provenance-manifest')
    const scopedFiles = fixtureFiles()
    const aliasFiles = transformAliasFiles(scopedFiles)
    const scopedTarball = join(root, 'scoped.tgz')
    const aliasTarball = join(root, 'alias.tgz')
    writeTarFromFiles(scopedTarball, scopedFiles)
    writeTarFromFiles(aliasTarball, aliasFiles)
    const scopedBytes = readFileSync(scopedTarball)
    const aliasBytes = readFileSync(aliasTarball)
    const verification = verifyArtifactPairFromMaps(scopedFiles, aliasFiles)
    const source = { commit: '1'.repeat(40), tree: '2'.repeat(40), dirty: false }
    const manifest: Record<string, any> = {
      schema: 1,
      build,
      source: { tarball: '/external/source.tgz', sha256: sha256('source'), bytes: 1, reused: false },
      packages: [
        {
          name: SCOPED_PACKAGE_NAME, version: '0.1.0', sha256: sha256(scopedBytes),
          bytes: scopedBytes.length, tarball: 'scoped.tgz', path: scopedTarball,
        },
        {
          name: ALIAS_PACKAGE_NAME, version: '0.1.0', sha256: sha256(aliasBytes),
          bytes: aliasBytes.length, tarball: 'alias.tgz', path: aliasTarball,
        },
      ],
      normalized: {
        memberCount: verification.memberCount,
        comparisonDigest: verification.comparisonDigest,
        normalizedDigest: verification.normalizedDigest,
        scopedDigest: verification.scopedDigest,
        aliasDigest: verification.aliasDigest,
        allowedDifferences: verification.allowedDifferences,
      },
      provenance: buildArtifactProvenance({
        root: buildRoot,
        build,
        artifacts: [
          { name: SCOPED_PACKAGE_NAME, version: '0.1.0', sha256: sha256(scopedBytes), bytes: scopedBytes.length },
          { name: ALIAS_PACKAGE_NAME, version: '0.1.0', sha256: sha256(aliasBytes), bytes: aliasBytes.length },
        ],
        normalized: {
          memberCount: verification.memberCount,
          comparisonDigest: verification.comparisonDigest,
          normalizedDigest: verification.normalizedDigest,
          scopedDigest: verification.scopedDigest,
          aliasDigest: verification.aliasDigest,
          allowedDifferences: verification.allowedDifferences,
        },
        requireMetafiles: true,
        sourceIdentity: source,
      }),
      createdAt: new Date().toISOString(),
    }
    const manifestFile = join(root, 'manifest.json')
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
    const verified = await verifyArtifactPair(scopedTarball, aliasTarball, { root: REPO_ROOT, sourceIdentity: source })
    expect(verified.provenance.ok).toBe(true)
    const required = await verifyArtifactPair(scopedTarball, aliasTarball, {
      root: REPO_ROOT, requireMetafiles: true, sourceIdentity: source,
    })
    expect(required.provenance.metafilesRequired).toBe(true)

    const badHash = structuredClone(manifest)
    badHash.packages[0].sha256 = '0'.repeat(64)
    writeFileSync(manifestFile, `${JSON.stringify(badHash, null, 2)}\n`)
    await expect(verifyArtifactPair(scopedTarball, aliasTarball, { root: REPO_ROOT, sourceIdentity: source }))
      .rejects.toThrow(/sha256 .* != actual|artifact provenance verification failed/u)

    const crossIdentity = structuredClone(manifest)
    crossIdentity.provenance.artifacts.scoped.sha256 = '1'.repeat(64)
    writeFileSync(manifestFile, `${JSON.stringify(crossIdentity, null, 2)}\n`)
    await expect(verifyArtifactPair(scopedTarball, aliasTarball, { root: REPO_ROOT, sourceIdentity: source }))
      .rejects.toThrow(/provenance\.artifacts\.scoped\.sha256/u)

    const noProvenance = structuredClone(manifest)
    delete noProvenance.provenance
    writeFileSync(manifestFile, `${JSON.stringify(noProvenance, null, 2)}\n`)
    await expect(verifyArtifactPair(scopedTarball, aliasTarball, {
      root: REPO_ROOT, requireMetafiles: true, sourceIdentity: source,
    }))
      .rejects.toThrow(/provenance is required|build metafiles are required/u)
  }, 60_000)

  it('verifies packed types for the latest retained real alias artifact when present', async () => {
    let pair: ReturnType<typeof findLatestDualArtifacts>
    try {
      pair = findLatestDualArtifacts({ root: REPO_ROOT })
    } catch (error) {
      if (error instanceof Error && /stale dual artifacts/u.test(error.message)) return
      throw error
    }
    if (pair === undefined) return
    const result = await verifyPackedTypes(pair.aliasTarball, { expectedPackageName: ALIAS_PACKAGE_NAME })
    expect(result.packageName).toBe(ALIAS_PACKAGE_NAME)
    expect(result.publicExports).toBeGreaterThan(0)
    expect(result.conditions['./client']).toMatchObject({ types: './lib/types/client/index.d.ts' })
  }, 120_000)
})
