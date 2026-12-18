/**
 * Darwin physical identity: real APFS temp directories observe volume UUID,
 * FileID, VOL_CAP_FMT_PATH_FROM_ID evidence and mount ownership; pin fields,
 * stable anchors, rename/replacement/symlink redirects, deletion, compare
 * classification, dispose close of the directory descriptor, relative child
 * resolution and honest non-Darwin capability reports.
 */

import { execFileSync } from 'node:child_process'
import {
  readlinkSync,
  chmodSync,
  fstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LocalReferenceTable } from '@dsh-plugin-multi-root-workspace/application/ports'
import { physicalAnchorDigest } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Platform, Relative } from '@dsh-plugin-multi-root-workspace/domain'
import {
  AnchoredDirectory,
  createPhysicalIdentity,
  DARWIN_PHYSICAL_PROOF,
  platformAvailability,
  PLATFORM_ERROR_CODES,
  type PhysicalIdentityAdapter,
} from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { NODE_SOURCE_ARGS } from '../support/node-ts.ts'
import { createPlatformFixture, IS_DARWIN, type PlatformFixture } from '../support/platform-fixture.ts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const sha256 = /^[0-9a-f]{64}$/u
const budget = { signal: new AbortController().signal, deadlineMonoMs: Number.POSITIVE_INFINITY }
const WAL = 0x00004000
const SIXTY_FOUR_BIT = 0x00020000

type Result<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error('expected ok, got ' + result.error.code + ': ' + result.error.message)
  return result.value
}

function expectFailure<T>(result: Result<T>, code: string): string {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('expected failure ' + code)
  expect(result.error.code).toBe(code)
  return result.error.message
}

interface PhysicalHarness {
  readonly fixture: PlatformFixture
  readonly refs: LocalReferenceTable<string>
  readonly identity: PhysicalIdentityAdapter
  bind(path: string): ReturnType<LocalReferenceTable<string>['bind']>
  dir(name: string): string
  dispose(): void
}

function harness(label: string): PhysicalHarness {
  const fixture = createPlatformFixture('identity-' + label)
  const refs = new LocalReferenceTable<string>()
  const identity = createPhysicalIdentity({ resolveCandidate: refs })
  return {
    fixture,
    refs,
    identity,
    bind: path => refs.bind(path, 'cand'),
    dir: (name: string) => {
      const path = join(fixture.base, name)
      mkdirSync(path, { mode: 0o700 })
      return path
    },
    dispose: () => fixture.dispose(),
  }
}

function withHarness(label: string, body: (world: PhysicalHarness) => Promise<void>): () => Promise<void> {
  return async () => {
    const world = harness(label)
    try {
      await body(world)
    } finally {
      world.dispose()
    }
  }
}

function relative(...components: string[]): Relative {
  return { member: 'member-1' as never, components }
}

function childOf(path: string, ...parts: readonly string[]): string {
  return join(path, ...parts)
}

describe('physical identity', () => {
  it.skipIf(!IS_DARWIN)('pins a real APFS directory with canonical path, volume UUID, FileID and capability evidence', withHarness('fields', async (world) => {
    const root = world.dir('root')
    const second = world.dir('second')
    const pinned = await world.identity.pin(world.bind(root), budget)
    const anchored = unwrap(pinned)
    expect(anchored).toBeInstanceOf(AnchoredDirectory)
    const canonical = statSync(root, { bigint: true })
    expect(anchored.canonical).toBe(root)
    expect(anchored.platform).toBe('darwin')
    expect(anchored.volume).toMatch(sha256)
    const recordedDigest = physicalAnchorDigest(anchored.anchor)
    expect(world.identity.compare(anchored, recordedDigest)).toEqual({ ok: true, value: 'same' })
    expect(world.identity.compare(anchored, 'f'.repeat(64))).toEqual({ ok: true, value: 'changed' })
    expect(anchored.object).toMatch(sha256)
    expect(anchored.reuse).toMatch(sha256)
    expect(anchored.volumeUuid).toMatch(uuid)
    expect(anchored.volumeUuid).not.toBe('00000000-0000-0000-0000-000000000000')
    expect(anchored.fileId).toBeGreaterThan(0n)
    expect(anchored.fileId).toBe(canonical.ino)
    expect(typeof anchored.generation).toBe('number')
    expect(anchored.mountPoint.startsWith('/')).toBe(true)
    expect(anchored.filesystemType).toBe('apfs')
    expect(anchored.formatValid & WAL).toBe(WAL)
    expect(anchored.formatValid & SIXTY_FOUR_BIT).toBe(SIXTY_FOUR_BIT)
    expect(anchored.formatCapabilities & WAL).toBe(WAL)
    expect(anchored.formatCapabilities & SIXTY_FOUR_BIT).toBe(SIXTY_FOUR_BIT)
    expect(anchored.anchor).toEqual({
      platform: 'darwin',
      proofKind: DARWIN_PHYSICAL_PROOF.proofKind,
      format: DARWIN_PHYSICAL_PROOF.format,
      method: DARWIN_PHYSICAL_PROOF.method,
      version: DARWIN_PHYSICAL_PROOF.version,
      canonical: anchored.canonical,
      volume: anchored.volume,
      object: anchored.object,
      reuse: anchored.reuse,
    })
    expect(DARWIN_PHYSICAL_PROOF.proofKind).toMatch(/darwin/u)

    const other = unwrap(await world.identity.pin(world.bind(second), budget))
    expect(other.volumeUuid).toBe(anchored.volumeUuid)
    expect(other.volume).toBe(anchored.volume)
    expect(other.canonical).not.toBe(anchored.canonical)
    expect(other.fileId).not.toBe(anchored.fileId)
    expect(other.object).not.toBe(anchored.object)
    expect(other.reuse).not.toBe(anchored.reuse)

    // A resolver function is accepted as well as a LocalReferenceTable.
    const lambdaIdentity = createPhysicalIdentity({ resolveCandidate: candidate => world.refs.resolve(candidate) })
    const viaLambda = unwrap(await lambdaIdentity.pin(world.bind(root), budget))
    expect(viaLambda.anchor).toEqual(anchored.anchor)
    await viaLambda.dispose()
    await anchored.dispose()
    await other.dispose()
  }))

  it.skipIf(!IS_DARWIN)('pins a root-owned sticky directory such as /private/tmp as trusted evidence', withHarness('sticky', async (world) => {
    const ancestor = statSync('/private/tmp', { bigint: true })
    expect(ancestor.uid).toBe(0n)
    expect(Number(ancestor.mode) & 0o1000).not.toBe(0)
    const pinned = unwrap(await world.identity.pin(world.bind('/private/tmp'), budget))
    expect(pinned.canonical).toBe('/private/tmp')
    expect(pinned.volumeUuid).toMatch(uuid)
    expect(pinned.object).toMatch(sha256)
    expect(world.identity.compareAnchor(pinned, pinned.anchor)).toEqual({ ok: true, value: 'same' })
    await pinned.dispose()
  }))

  it.skipIf(!IS_DARWIN)('returns stable volume and object anchors across repeated pins with independent descriptors', withHarness('stable', async (world) => {
    const root = world.dir('root')
    const reference = world.bind(root)
    const first = unwrap(await world.identity.pin(reference, budget))
    const second = unwrap(await world.identity.pin(reference, budget))
    expect(second.volume).toBe(first.volume)
    expect(second.object).toBe(first.object)
    expect(second.reuse).toBe(first.reuse)
    expect(second.canonical).toBe(first.canonical)
    expect(second.fd).not.toBe(first.fd)
    expect(second.anchor).toEqual(first.anchor)

    await first.dispose()
    await first.dispose()
    expect(first.closed).toBe(true)
    expect(second.closed).toBe(false)
    expect(() => fstatSync(first.fd)).toThrow()
    expect(fstatSync(second.fd).isDirectory()).toBe(true)
    expect(world.identity.compareAnchor(second, first.anchor)).toEqual({ ok: true, value: 'same' })
    await second.dispose()
    expect(second.closed).toBe(true)
    expect(world.identity.compareAnchor(second, second.anchor)).toEqual({ ok: true, value: 'unprovable' })
  }))

  it.skipIf(!IS_DARWIN)('reports root-missing after deletion and missing from a held descriptor', withHarness('missing', async (world) => {
    const root = world.dir('root')
    const reference = world.bind(root)
    const anchored = unwrap(await world.identity.pin(reference, budget))
    rmSync(root, { recursive: true, force: true })
    const missing = await world.identity.pin(reference, budget)
    const message = expectFailure(missing, 'root-missing')
    expect(message).toMatch(/does not exist/)
    expect(world.identity.compareAnchor(anchored, anchored.anchor)).toEqual({ ok: true, value: 'missing' })
    expect(existsIn(world.fixture.base, 'root')).toBe(false)
    await anchored.dispose()
    expect(world.identity.compareAnchor(anchored, anchored.anchor)).toEqual({ ok: true, value: 'unprovable' })
  }))

  it.skipIf(!IS_DARWIN)('reports changed evidence after rename, replacement and symlink retargeting', withHarness('changed', async (world) => {
    const root = world.dir('root')
    const reference = world.bind(root)
    const original = unwrap(await world.identity.pin(reference, budget))
    const originalAnchor = original.anchor

    renameSync(root, childOf(world.fixture.base, 'renamed'))
    const renamed = unwrap(await world.identity.pin(world.bind(childOf(world.fixture.base, 'renamed')), budget))
    expect(renamed.canonical).not.toBe(original.canonical)
    expect(renamed.object).toBe(original.object)
    expect(renamed.volume).toBe(original.volume)
    expect(world.identity.compareAnchor(renamed, originalAnchor)).toEqual({ ok: true, value: 'changed' })
    await renamed.dispose()

    mkdirSync(root, { mode: 0o700 })
    const replacement = unwrap(await world.identity.pin(reference, budget))
    expect(replacement.canonical).toBe(original.canonical)
    expect(replacement.object).not.toBe(original.object)
    expect(world.identity.compareAnchor(replacement, originalAnchor)).toEqual({ ok: true, value: 'changed' })
    await replacement.dispose()

    const left = world.dir('left')
    const right = world.dir('right')
    const link = join(world.fixture.base, 'link')
    symlinkSync(left, link)
    const linkedLeft = unwrap(await world.identity.pin(world.bind(link), budget))
    expect(linkedLeft.canonical).toBe(left)
    symlinkSync(right, join(world.fixture.base, 'link-new'))
    // Node 24.9's rmSync rejects a symlink to a directory with EISDIR; unlink
    // removes the link itself on every supported Node line.
    unlinkSync(link)
    renameSync(join(world.fixture.base, 'link-new'), link)
    const linkedRight = unwrap(await world.identity.pin(world.bind(link), budget))
    expect(linkedRight.canonical).toBe(right)
    expect(linkedRight.canonical).not.toBe(linkedLeft.canonical)
    expect(world.identity.compareAnchor(linkedRight, linkedLeft.anchor)).toEqual({ ok: true, value: 'changed' })
    await linkedLeft.dispose()
    await linkedRight.dispose()
    await original.dispose()
  }))

  it.skipIf(!IS_DARWIN)('rejects missing, non-directory and untrusted candidates with structured denials', withHarness('denials', async (world) => {
    const root = world.dir('root')
    const file = childOf(world.fixture.base, 'plain.txt')
    writeFileSync(file, 'not a directory', { mode: 0o600 })
    const linkToFile = join(world.fixture.base, 'link-to-file')
    symlinkSync(file, linkToFile)

    expectFailure(await world.identity.pin(world.bind(childOf(world.fixture.base, 'absent')), budget), 'root-missing')
    const unresolved = world.bind(childOf(world.fixture.base, 'absent-unresolved'))
    world.refs.release(unresolved)
    expectFailure(await world.identity.pin(unresolved, budget), 'root-missing')
    expectFailure(await world.identity.pin(world.bind(file), budget), 'not-a-directory')
    expectFailure(await world.identity.pin(world.bind(linkToFile), budget), 'not-a-directory')

    const open = childOf(world.fixture.base, 'open')
    mkdirSync(open, { mode: 0o700 })
    chmodSync(open, 0o777)
    const insideOpen = childOf(open, 'target')
    mkdirSync(insideOpen, { mode: 0o700 })
    const replaced = expectFailure(await world.identity.pin(world.bind(insideOpen), budget), 'identity-unverified')
    expect(replaced).toMatch(/replaceable|group or other writable/)

    const worldWritable = world.dir('world-writable')
    chmodSync(worldWritable, 0o777)
    const replaceable = expectFailure(await world.identity.pin(world.bind(worldWritable), budget), 'identity-unverified')
    expect(replaceable).toMatch(/replaceable|group or other writable/)

    const wrongUid = createPhysicalIdentity({ resolveCandidate: world.refs, uid: process.getuid!() + 1 })
    const foreign = expectFailure(await wrongUid.pin(world.bind(root), budget), 'identity-unverified')
    expect(foreign).toMatch(/untrusted uid|expected/)

    const controller = new AbortController()
    controller.abort()
    expectFailure(await world.identity.pin(world.bind(root), { signal: controller.signal, deadlineMonoMs: Number.POSITIVE_INFINITY }), 'cancelled')
    expectFailure(await world.identity.pin(world.bind(root), { signal: new AbortController().signal, deadlineMonoMs: -1 }), 'timeout')
  }))

  it.skipIf(!IS_DARWIN)('compares recorded anchors as same, changed or unprovable only on matching proof fields', withHarness('compare', async (world) => {
    const root = world.dir('root')
    const other = world.dir('other')
    const reference = world.bind(root)
    const anchored = unwrap(await world.identity.pin(reference, budget))
    const anchor = anchored.anchor
    expect(world.identity.compareAnchor(anchored, anchor)).toEqual({ ok: true, value: 'same' })

    for (const mutated of [
      { ...anchor, platform: 'linux' as Platform },
      { ...anchor, proofKind: 'dev-ino' },
      { ...anchor, format: 'darwin-attrlist-v2' },
      { ...anchor, method: 'stat' },
      { ...anchor, version: '2' },
      { ...anchor, volume: 'not-a-hash' },
      { ...anchor, object: 'abc' },
      { ...anchor, reuse: '0'.repeat(63) },
      { ...anchor, canonical: 'relative/path' },
      { ...anchor, canonical: '' },
    ]) {
      expect(world.identity.compareAnchor(anchored, mutated), JSON.stringify(mutated)).toEqual({ ok: true, value: 'unprovable' })
    }

    expect(world.identity.compareAnchor(anchored, { ...anchor, volume: '0'.repeat(64) })).toEqual({ ok: true, value: 'changed' })
    expect(world.identity.compareAnchor(anchored, { ...anchor, object: '1'.repeat(64) })).toEqual({ ok: true, value: 'changed' })
    expect(world.identity.compareAnchor(anchored, { ...anchor, canonical: anchor.canonical + '/nested' })).toEqual({ ok: true, value: 'changed' })
    expect(world.identity.compareAnchor(anchored, { ...anchor, reuse: '2'.repeat(64) })).toEqual({ ok: true, value: 'unprovable' })

    const otherPinned = unwrap(await world.identity.pin(world.bind(other), budget))
    expect(world.identity.compareAnchor(otherPinned, anchor)).toEqual({ ok: true, value: 'changed' })

    const foreign = {
      canonical: anchored.canonical,
      volume: anchored.volume,
      object: anchored.object,
      reuse: anchored.reuse,
      anchor: anchored.anchor,
      dispose: async () => {},
    }
    expect(world.identity.compareAnchor(foreign, anchor)).toEqual({ ok: true, value: 'unprovable' })

    await otherPinned.dispose()
    await anchored.dispose()
    expect(world.identity.compareAnchor(anchored, anchor)).toEqual({ ok: true, value: 'unprovable' })
  }))

  it.skipIf(!IS_DARWIN)('resolves relative children through the anchored descriptor and rejects escapes and links', withHarness('beneath', async (world) => {
    const root = world.dir('root')
    mkdirSync(childOf(root, 'sub'), { mode: 0o700 })
    writeFileSync(childOf(root, 'sub', 'leaf.txt'), 'leaf', { mode: 0o600 })
    symlinkSync(childOf(root, 'sub'), childOf(root, 'link-dir'))
    symlinkSync(childOf(root, 'sub', 'leaf.txt'), childOf(root, 'link-file'))
    const outside = world.dir('outside')
    writeFileSync(childOf(outside, 'secret.txt'), 'outside', { mode: 0o600 })
    const anchored = unwrap(await world.identity.pin(world.bind(root), budget))

    const leafRef = unwrap(world.identity.beneath(anchored, relative('sub', 'leaf.txt')))
    expect(world.identity.resolve(leafRef)).toBe(childOf(anchored.canonical, 'sub', 'leaf.txt'))
    const secondLeaf = unwrap(world.identity.beneath(anchored, relative('sub', 'leaf.txt')))
    expect(secondLeaf).not.toBe(leafRef)
    expect(world.identity.resolve(secondLeaf)).toBe(childOf(anchored.canonical, 'sub', 'leaf.txt'))

    const dirRef = unwrap(world.identity.beneath(anchored, relative('sub')))
    expect(world.identity.resolve(dirRef)).toBe(childOf(anchored.canonical, 'sub'))
    const pinnedChild = unwrap(await world.identity.pin(dirRef, budget))
    expect(pinnedChild.canonical).toBe(childOf(anchored.canonical, 'sub'))
    await pinnedChild.dispose()
    expectFailure(await world.identity.pin(leafRef, budget), 'not-a-directory')

    for (const bad of [
      relative(),
      relative(''),
      relative('.'),
      relative('..'),
      relative('sub', '..'),
      relative('sub/leaf.txt'),
      relative('sub\\leaf.txt'),
      relative('sub\u0000leaf'),
      relative('C:'),
      relative('CON'),
      relative('nul'),
      relative('..\\outside'),
    ]) {
      const result = world.identity.beneath(anchored, bad)
      expect(result.ok, JSON.stringify(bad.components)).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('relative-path-rejected')
    }
    expectFailure(world.identity.beneath(anchored, relative('nope')), 'relative-missing')
    expectFailure(world.identity.beneath(anchored, relative('sub', 'leaf.txt', 'child')), 'not-a-directory')
    // A symlinked intermediate is refused: O_NOFOLLOW|O_DIRECTORY reports ENOTDIR; a final symlink reports ELOOP.
    expectFailure(world.identity.beneath(anchored, relative('link-dir', 'leaf.txt')), 'not-a-directory')
    expectFailure(world.identity.beneath(anchored, relative('link-dir')), 'relative-path-rejected')
    expectFailure(world.identity.beneath(anchored, relative('link-file')), 'relative-path-rejected')
    expectFailure(world.identity.beneath(anchored, relative('nope', 'deeper')), 'relative-missing')

    await anchored.dispose()
    expectFailure(world.identity.beneath(anchored, relative('sub')), 'relative-path-rejected')
  }))

  it.skipIf(process.platform !== 'linux' || process.env.DSH_EXT4_ACCEPTANCE !== '1')('pins ext4 export handles and detects directory replacement', withHarness('ext4', async world => {
    const path = world.dir('root')
    const ref = world.bind(path)
    const held = unwrap(await world.identity.pin(ref, budget))
    try {
      expect(held.anchor.platform).toBe('linux')
      expect(unwrap(world.identity.compareAnchor(held, held.anchor))).toBe('same')
      mkdirSync(join(path, 'child'))
      expect(world.identity.resolve(unwrap(world.identity.beneath(held, relative('child'))))).toBe(join(path, 'child'))
      const child = world.bind(join(path, 'child'))
      const pinnedChild = unwrap(await world.identity.pin(child, budget))
      try {
        chmodSync(path, 0o000)
        expect(await world.identity.pin(child, budget)).toMatchObject({ error: { code: 'identity-unverified' } })
        expect(unwrap(world.identity.compareAnchor(pinnedChild, pinnedChild.anchor))).toBe('unprovable')
      } finally {
        chmodSync(path, 0o700)
        await pinnedChild.dispose()
      }
      renameSync(path, path + '-old')
      expect(unwrap(world.identity.compareAnchor(held, held.anchor))).toBe('missing')
      mkdirSync(path)
      expect(unwrap(world.identity.compareAnchor(held, held.anchor))).toBe('changed')
      const fresh = unwrap(await world.identity.pin(ref, budget))
      try { expect(unwrap(world.identity.compareAnchor(fresh, held.anchor))).toBe('changed') }
      finally { await fresh.dispose() }
    } finally { await held.dispose() }
  }))

  it.runIf(process.platform === 'linux' && !!process.env.DSH_DUPLICATE_EXT4)(
    'revalidates ext4 after a remount in a private namespace and rejects a duplicate UUID',
    withHarness('remount', async world => {
      const duplicate = world.bind(process.env.DSH_DUPLICATE_EXT4!)
      expect(expectFailure(await world.identity.pin(duplicate, budget), 'identity-unverified')).toContain('duplicate filesystem UUID')
      const target = world.dir('stable')
      const held = unwrap(await world.identity.pin(world.bind(target), budget))
      try {
        const volume = process.env.TMPDIR!
        expect(process.env.GITHUB_ACTIONS).toBe('true')
        expect(volume).toMatch(/^\/tmp\/m\.[a-zA-Z0-9]{6}$/u)
        const mountId = () => execFileSync('findmnt', ['-n', '-o', 'ID', '--target', target], { encoding: 'utf8' }).trim()
        const original = mountId()
        const namespace = readlinkSync('/proc/self/ns/mnt')
        // Mount a second view of the same device privately. Drop privileges
        // before loading any project code. The parent mount remains live.
        const child = `
          import { readlinkSync } from 'node:fs'
          import { execFileSync } from 'node:child_process'
          import { LocalReferenceTable } from '@dsh-plugin-multi-root-workspace/application/ports'
          import { createPhysicalIdentity } from '@dsh-plugin-multi-root-workspace/adapters/platform'
          const refs = new LocalReferenceTable()
          const physical = createPhysicalIdentity({ resolveCandidate: refs })
          const path = process.argv[1]
          const result = await physical.pin(refs.bind(path), { deadlineMonoMs: Infinity, signal: new AbortController().signal })
          if (!result.ok) throw new Error(result.error.message)
          const mount = execFileSync('findmnt', ['-n', '-o', 'ID', '--target', path], { encoding: 'utf8' }).trim()
          const ns = readlinkSync('/proc/self/ns/mnt')
          console.log(JSON.stringify({ mount, ns, anchor: result.value.anchor }))
          await result.value.dispose()
        `
        const output = execFileSync('sudo', [
          '-n', 'unshare', '--mount', '--propagation', 'private', '--', '/bin/bash', '-ec',
          'device=$(findmnt -n -o SOURCE --mountpoint "$1"); [[ "$device" =~ ^/dev/loop[0-9]+$ ]]; umount "$1"; mount -t ext4 -o nodev,nosuid "$device" "$1"; shift; exec "$@"',
          'remount', volume, 'setpriv', '--reuid', String(process.getuid!()), '--regid', String(process.getgid!()), '--clear-groups',
          process.execPath, ...NODE_SOURCE_ARGS, '--input-type=module', '-e', child, target,
        ], { encoding: 'utf8', timeout: 15000 })
        const observed = JSON.parse(output) as { mount: string; ns: string; anchor: unknown }
        expect(observed.mount).toMatch(/^\d+$/u)
        expect(observed.mount).not.toBe(original)
        expect(observed.ns).not.toBe(namespace)
        expect(observed.anchor).toEqual(held.anchor)
        expect(mountId()).toBe(original)
        expect(unwrap(world.identity.compareAnchor(held, held.anchor))).toBe('same')
      } finally { await held.dispose() }
    }), 20000,
  )

  it('reports unrun non-Darwin platforms honestly without simulated evidence', async () => {
    const host: Platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'win32'
    const current = platformAvailability().find(entry => entry.feature === 'physical-identity')
    expect(current).toBeDefined()
    if (host === 'darwin') {
      expect(current).toMatchObject({ status: 'available', verifiedOnHost: true })
    } else if (host === 'linux') {
      expect(current!.status).toBe('unavailable')
      expect(current!.reason).toMatch(/NOT_RUN|not implemented/)
    } else {
      expect(current!.status).toBe('unavailable')
      expect(current!.reason).toMatch(/NOT_RUN|not implemented/)
    }
    const linux = platformAvailability('linux').find(entry => entry.feature === 'physical-identity')
    expect(linux).toMatchObject({ status: 'unavailable', verifiedOnHost: false })
    expect(linux!.reason).toMatch(/NOT_RUN|not implemented/)
    const windows = platformAvailability('win32').find(entry => entry.feature === 'physical-identity')
    expect(windows).toMatchObject({ status: 'unavailable', verifiedOnHost: false })
    expect(windows!.reason).toMatch(/NOT_RUN|not implemented/)

    const refs = new LocalReferenceTable<string>()
    const target: Platform = host === 'darwin' ? 'linux' : 'darwin'
    const unsupported = createPhysicalIdentity({ resolveCandidate: refs, platform: target })
    const reference = refs.bind('/tmp', 'cand')
    const pinned = await unsupported.pin(reference, budget)
    const message = expectFailure(pinned, 'capability-missing')
    expect(message).toMatch(/NOT_RUN|cannot be executed or verified|not implemented/)
    expect(unsupported.compare({ canonical: '/tmp', volume: '0'.repeat(64), object: '0'.repeat(64), reuse: '0'.repeat(64), anchor: { platform: 'darwin', proofKind: 'x', format: 'x', method: 'x', version: '1', canonical: '/tmp', volume: '0'.repeat(64), object: '0'.repeat(64), reuse: '0'.repeat(64) }, dispose: async () => {} }, {
      platform: 'darwin', proofKind: 'x', format: 'x', method: 'x', version: '1', canonical: '/tmp', volume: '0'.repeat(64), object: '0'.repeat(64), reuse: '0'.repeat(64),
    })).toEqual({ ok: true, value: 'unprovable' })
    expectFailure(unsupported.beneath({ canonical: '/tmp', volume: '0'.repeat(64), object: '0'.repeat(64), reuse: '0'.repeat(64), anchor: { platform: 'darwin', proofKind: 'x', format: 'x', method: 'x', version: '1', canonical: '/tmp', volume: '0'.repeat(64), object: '0'.repeat(64), reuse: '0'.repeat(64) }, dispose: async () => {} }, relative('tmp')), 'capability-missing')
    expect(unsupported.resolve(reference)).toBeUndefined()
    expect(PLATFORM_ERROR_CODES.identityUnverified).toBe('identity-unverified')
    expect(PLATFORM_ERROR_CODES.rootMissing).toBe('root-missing')
    expect(PLATFORM_ERROR_CODES.notADirectory).toBe('not-a-directory')
  })
})

function existsIn(directory: string, name: string): boolean {
  return readdirSync(directory).includes(name)
}
