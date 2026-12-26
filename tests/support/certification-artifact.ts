import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { artifactKey } from '../../scripts/lib/artifact-store.mjs'
import { artifactFlagsDigest } from '../../scripts/lib/certification-artifact.mjs'
import { gitIdentity } from '../../scripts/lib/certification.mjs'

const lockfile = 'fixture lockfile\n'
const compiler = '6.0.3'
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

interface PackageFixture {
  name: string
  version: string
  tarball: string
  sha256: string
  bytes: number
}

/** Synthetic dual-writer input for local identity tests only. */
export function dualFixture(
  commit: string, tree: string, entries: PackageFixture[],
  options: {
    core?: string; scoped?: string; alias?: string; inputDigest?: string; libDigest?: string
    lockfileSha256?: string; memberCount?: number
  } = {},
) {
  const platform = 'linux'
  const arch = 'x64'
  const node = '24.22.3'
  const inputDigest = options.inputDigest ?? '1'.repeat(64)
  const key = artifactKey(inputDigest, { platform, arch, node: '24.22' })
  const build = { key, inputDigest, libDigest: options.libDigest ?? '0'.repeat(64), platform, arch, node }
  const runtime = { node, abi: '137', platform, arch }
  const core = options.core ?? 'b'.repeat(64)
  const normalized = {
    memberCount: options.memberCount ?? 4, comparisonDigest: core, normalizedDigest: core,
    scopedDigest: options.scoped ?? 'c'.repeat(64), aliasDigest: options.alias ?? 'd'.repeat(64),
  }
  function sealed(tarball: string) {
    const { name, version, sha256, bytes } = entries.find(entry => entry.tarball === tarball)!
    return { name, version, sha256, bytes }
  }
  return {
    schema: 1, build, packages: entries, normalized,
    provenance: {
      schema: 1,
      source: {
        version: 1, commit, tree, dirty: false, complete: true,
        sourceDigest: sha256(`snapshot-v1\0${commit}\0${tree}\0diff\0`),
      },
      build: { ...build },
      toolchain: {
        ...runtime, flagsDigest: artifactFlagsDigest(key, runtime), inputDigest, libDigest: build.libDigest,
        compiler, lockfileSha256: options.lockfileSha256 ?? sha256(lockfile),
      },
      artifacts: { scoped: sealed('scoped.tgz'), alias: sealed('alias.tgz') },
      normalized: { ...normalized, coreDigest: core }, normalizedDigest: core,
    },
  }
}

export function installFixtureToolchain(root: string) {
  writeFileSync(join(root, 'pnpm-lock.yaml'), lockfile)
  mkdirSync(join(root, 'node_modules/typescript'), { recursive: true })
  writeFileSync(join(root, 'node_modules/typescript/package.json'), JSON.stringify({ version: compiler }))
}

export function stageFixture(root: string, entries: PackageFixture[], archives: Buffer[]) {
  const { testedCommit, testedTree } = gitIdentity(root)
  const raw = dualFixture(testedCommit, testedTree, entries)
  const directory = join(root, '.engineering/artifacts/dual', raw.build.key)
  mkdirSync(directory, { recursive: true })
  for (const [i, entry] of entries.entries()) writeFileSync(join(directory, entry.tarball), archives[i]!)
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(raw))
  writeFileSync(join(root, '.engineering/build.json'), JSON.stringify(raw.build))
  return { raw, directory }
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.fill(0x20, 148, 156)
  header.write('0', 156, 'ascii')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return header
}

export function archiveFixture(files: Record<string, string>): Buffer {
  const parts = Object.entries(files).flatMap(([name, text]) => {
    const content = Buffer.from(text)
    const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512)
    content.copy(padded)
    return [tarHeader(name, content.length), padded]
  })
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
}
