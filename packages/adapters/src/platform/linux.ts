/** Local ext4 identity. Mount IDs locate evidence, never identify a persistent object. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { fail, ok, type Anchored, type PhysicalAnchor, type Relative, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { physicalAnchorDigest, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Opaque } from '@dsh-plugin-multi-root-workspace/domain'
import type { CandidateResolver, PhysicalIdentityAdapter } from './darwin.ts'
import { loadHostKoffiSync } from './koffi.ts'
import { describeError, errorCodeOf, platformBudgetDenial } from './shared.ts'

const proof = { platform: 'linux', proofKind: 'ext4-export', format: 'file_handle', method: 'name_to_handle_at', version: '1' } as const
const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | 0x80000
function namespace(): string {
  const current = readlinkSync('/proc/thread-self/ns/mnt')
  if (current !== readlinkSync('/proc/self/ns/mnt')) throw new Error('mount namespace differs from process')
  return current
}

function trusted(path: string): void {
  const stat = lstatSync(path)
  if (stat.uid !== 0 || stat.isSymbolicLink() || (stat.mode & 0o022)) throw new Error('untrusted volume metadata')
}

function volumeFor(mount: number): string {
  const line = readFileSync('/proc/thread-self/mountinfo', 'utf8').split('\n').find(row => row.startsWith(String(mount) + ' '))
  if (!line?.includes(' - ext4 ')) throw new Error('requires a local ext4 export handle')
  const device = line.split(' ')[2]
  if (!device || !/^\d+:\d+$/u.test(device)) throw new Error('unknown mount device')
  const base = '/run/udev/data'
  for (const dir of ['/run', '/run/udev', base]) trusted(dir)
  const counts = new Map<string, number>()
  let uuid: string | undefined
  for (const entry of readdirSync(base)) {
    if (!/^b\d+:\d+$/u.test(entry)) continue
    const file = join(base, entry)
    trusted(file)
    const data = readFileSync(file, 'utf8')
    const observed = /^E:ID_FS_UUID=([\da-f-]+)$/mu.exec(data)?.[1]
    if (!observed) continue
    counts.set(observed, (counts.get(observed) ?? 0) + 1)
    if (entry.slice(1) === device) uuid = observed
  }
  if (!uuid || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(uuid) || !/[1-9a-f]/u.test(uuid)) throw new Error('unknown filesystem UUID')
  if (counts.get(uuid) !== 1) throw new Error('duplicate filesystem UUID')
  const block = statSync('/dev/disk/by-uuid/' + uuid, { bigint: true })
  const major = (block.rdev >> 8n & 4095n) | (block.rdev >> 32n & ~4095n)
  const minor = (block.rdev & 255n) | (block.rdev >> 12n & ~255n)
  if (!block.isBlockDevice() || major + ':' + minor !== device) throw new Error('filesystem mapping changed')
  return uuid
}

function observe(fd: number, original: string, ns: string): PhysicalAnchor {
  const canonical = realpathSync.native(original)
  const handle = Buffer.alloc(136)
  handle.writeUInt32LE(128)
  const mount = Buffer.alloc(4)
  const native = loadHostKoffiSync().load('libc.so.6')
  const nameToHandle = native.func('int name_to_handle_at(int, const char *, void *, void *, int)')
  if (nameToHandle(-100, canonical, handle, mount, 0) !== 0 || handle.readUInt32LE() !== 8 || handle.readInt32LE(4) !== 1) {
    throw new Error('unverified ext4 export handle format')
  }
  const uuid = volumeFor(mount.readInt32LE())
  const confirmed = Buffer.alloc(136)
  confirmed.writeUInt32LE(128)
  const currentMount = Buffer.alloc(4)
  if (nameToHandle(-100, canonical, confirmed, currentMount, 0) !== 0 || !confirmed.equals(handle) || !mount.equals(currentMount)) {
    throw new Error('export handle changed during volume lookup')
  }
  const current = lstatSync(canonical, { bigint: true })
  const held = fstatSync(fd, { bigint: true })
  const fdMount = /^mnt_id:\s+(\d+)$/mu.exec(readFileSync('/proc/thread-self/fdinfo/' + fd, 'utf8'))?.[1]
  if (fdMount !== String(mount.readInt32LE()) || !current.isDirectory() || current.dev !== held.dev || current.ino !== held.ino ||
    realpathSync.native(original) !== canonical || readlinkSync('/proc/thread-self/fd/' + fd) !== canonical || ns !== namespace()) {
    throw new Error('directory or namespace changed')
  }
  const bytes = handle.subarray(0, 16).toString('hex')
  return { ...proof, canonical, volume: sha256Hex('ext4:' + uuid), object: sha256Hex(bytes), reuse: sha256Hex(uuid + ':' + bytes) }
}

/**
 * Bind an adapter to one mount namespace and re-sample the original spelling on every comparison.
 * @param resolve resolve caller references
 * @param components validate relative components
 * @returns an ext4-only physical identity provider
 */
export function linuxIdentity(resolve: CandidateResolver, components: (relative: Relative) => Result<readonly string[]>): PhysicalIdentityAdapter {
  const ns = namespace()
  const handles = new WeakMap<Anchored, { fd: number; original: string }>()
  const refs = new Map<Opaque, string>()
  const compare: PhysicalIdentityAdapter['compare'] = (anchor, digest) => {
    const held = handles.get(anchor)
    if (!held || !/^[0-9a-f]{64}$/u.test(digest)) return ok('unprovable')
    try {
      if (ns !== namespace()) return ok('unprovable')
      if (realpathSync.native(held.original) !== anchor.canonical) return ok('changed')
      const named = lstatSync(anchor.canonical, { bigint: true })
      const prior = fstatSync(held.fd, { bigint: true })
      if (prior.dev !== named.dev || prior.ino !== named.ino) return ok('changed')
    } catch (error) {
      return ok(errorCodeOf(error) === 'ENOENT' ? 'missing' : 'unprovable')
    }
    try {
      return ok(physicalAnchorDigest(observe(held.fd, held.original, ns)) === digest ? 'same' : 'changed')
    } catch { return ok('unprovable') }
  }
  return {
    platform: 'linux', compare,
    compareAnchor(anchor, recorded) {
      if (recorded.platform !== proof.platform || recorded.format !== proof.format || recorded.method !== proof.method ||
        recorded.proofKind !== proof.proofKind || recorded.version !== proof.version) return ok('unprovable')
      return compare(anchor, physicalAnchorDigest(recorded))
    },
    async pin(candidate, budget) {
      const denied = platformBudgetDenial(budget)
      if (denied) return denied
      const original = refs.get(candidate) ?? resolve(candidate)
      if (!original || !isAbsolute(original)) return fail('identity-unverified', 'absolute directory required')
      let fd: number
      try {
        if (ns !== namespace()) return fail('identity-unverified', 'mount namespace changed')
        fd = openSync(realpathSync.native(original), flags)
      } catch (error) {
        return fail(errorCodeOf(error) === 'ENOENT' ? 'root-missing' : 'identity-unverified', describeError(error))
      }
      try {
        const anchor = Object.freeze(observe(fd, original, ns))
        const result: Anchored = Object.freeze({ ...anchor, anchor, async dispose() {
          if (handles.delete(result)) closeSync(fd)
        } })
        handles.set(result, { fd, original })
        return ok(result)
      } catch (error) {
        closeSync(fd)
        return fail('identity-unverified', describeError(error))
      }
    },
    beneath(anchor, relative) {
      const parts = components(relative)
      if (!parts.ok) return parts
      const held = handles.get(anchor)
      const verdict = compare(anchor, physicalAnchorDigest(anchor.anchor))
      if (!held || !verdict.ok || verdict.value !== 'same') return fail('identity-unverified', 'anchor no longer verified')
      let path = anchor.canonical
      const opened: number[] = []
      try {
        const openAt = loadHostKoffiSync().load('libc.so.6').func('int openat(int, const char *, int, ...)')
        for (const name of parts.value) {
          const fd = openAt(opened.at(-1) ?? held.fd, name, constants.O_NOFOLLOW | 0x280000)
          if (fd < 0) throw new Error('child unavailable')
          opened.push(fd)
          const info = fstatSync(fd)
          path = join(path, name)
          if ((!info.isFile() && !info.isDirectory()) || readlinkSync('/proc/thread-self/fd/' + fd) !== path) throw new Error('unsafe child')
        }
        const ref = randomUUID() as Opaque
        if (refs.size >= 4096) refs.delete(refs.keys().next().value!)
        refs.set(ref, path)
        return ok(ref)
      } catch (error) { return fail('relative-path-rejected', describeError(error)) }
      finally { for (const fd of opened) closeSync(fd) }
    },
    resolve: ref => refs.get(ref),
  }
}
