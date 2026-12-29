/** NTFS identity for local volumes with a readable, continuous USN journal. */
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join, parse, resolve } from 'node:path'
import { fail, ok, type Anchored, type PhysicalAnchor, type Relative, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { physicalAnchorDigest, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Opaque } from '@dsh-plugin-multi-root-workspace/domain'
import type { CandidateResolver, PhysicalIdentityAdapter } from './darwin.ts'
import { inspectionFailure, releaseOnce, windowsDiagnostic, windowsNative, withHandles } from './windows.ts'
import { errorCodeOf, platformBudgetDenial } from './shared.ts'

const proof = { platform: 'win32', proofKind: 'ntfs-usn', format: 'FileIdInfo+USN_RECORD_V2', method: 'DeviceIoControl', version: '1' } as const
const wide = (value: string) => Buffer.from(value + '\0', 'utf16le')
type Win = ReturnType<typeof windowsNative>

function finalPath(win: Win, handle: number, flags: number) {
  const path = Buffer.alloc(65536)
  const size = win.k('uint GetFinalPathNameByHandleW(intptr, void *, uint, uint)')(handle, path, path.length / 2, flags)
  if (!size || size >= path.length / 2) throw new Error('unverified final path')
  return path.toString('utf16le', 0, size * 2)
}

function sample(win: Win, original: string, handles: number[]): PhysicalAnchor {
  const h = win.pin(original, handles)
  const id = win.inspect(h, true, false)
  const canonical = finalPath(win, h, 0).slice(4)
  if (canonical !== original) throw new Error('non-canonical Windows path')
  const guid = finalPath(win, h, 1).split('\\')[3]
  if (!guid || !/^Volume\{[\da-f-]{36}\}$/iu.test(guid)) throw new Error('volume GUID unavailable')
  const volume = win.create(wide('\\\\.\\' + parse(original).root.slice(0, 2)), 0x80000000, 7, null, 3, 0, 0)
  if (volume === -1 || !volume) throw new Error('journal volume unavailable')
  handles.push(volume)
  const control = win.k('int DeviceIoControl(intptr, uint, void *, uint, void *, uint, void *, void *)')
  function query(handle: number, code: number, min: number) {
    const out = Buffer.alloc(4096)
    const size = Buffer.alloc(4)
    if (!control(handle, code, null, 0, out, out.length, size, null) || size.readUInt32LE() < min) {
      throw new Error('NTFS journal evidence unavailable ' + code + ' ' + win.error())
    }
    return out
  }
  const journal = query(volume, 0x900f4, 56)
  const record = query(h, 0x900eb, 60)
  const after = query(volume, 0x900f4, 56)
  const usn = record.readBigInt64LE(24)
  if (journal.readBigUInt64LE() === 0n || journal.readBigUInt64LE() !== after.readBigUInt64LE() ||
    record.readUInt16LE(4) !== 2 || usn <= 0n || usn < after.readBigInt64LE(24) || usn >= after.readBigInt64LE(16) ||
    record.subarray(8, 16).toString('hex') !== id.slice(16, 32)) throw inspectionFailure('invalid journal continuity')
  return { ...proof, canonical, volume: sha256Hex(guid + id.slice(0, 16)), object: sha256Hex(id),
    reuse: sha256Hex(journal.subarray(0, 8).toString('hex') + ':' + usn.toString()) }
}

/** Bind local directory handles and require independent evidence for a persistent match. */
export function ntfsIdentity(resolveRef: CandidateResolver, components: (relative: Relative) => Result<readonly string[]>): PhysicalIdentityAdapter {
  const win = windowsNative()
  const refs = new Map<Opaque, string>()
  const live = new WeakSet<Anchored>()
  const compare: PhysicalIdentityAdapter['compareAnchor'] = (anchor, prior) => {
    if (!live.has(anchor) || prior.platform !== proof.platform || prior.method !== proof.method ||
        prior.version !== proof.version || prior.format !== proof.format || prior.proofKind !== proof.proofKind) return ok('unprovable')
    const handles: number[] = []
    try {
      return withHandles(win.close, handles, () => {
        const current = sample(win, anchor.canonical, handles)
        if (current.volume !== prior.volume || current.object !== prior.object || current.canonical !== prior.canonical) return ok('changed')
        return ok(current.reuse === prior.reuse ? 'same' : 'unprovable')
      })
    } catch { return ok('unprovable') }
  }
  return {
    platform: 'win32', compareAnchor: compare,
    compare(anchor, digest) {
      const current = compare(anchor, anchor.anchor)
      if (!current.ok || current.value !== 'same') return current
      return ok(physicalAnchorDigest(anchor.anchor) === digest ? 'same' : 'unprovable')
    },
    async pin(ref, budget) {
      const denied = platformBudgetDenial(budget)
      if (denied) return denied
      const path = refs.get(ref) ?? resolveRef(ref)
      if (!path || resolve(path) !== path) return fail('identity-unverified', 'canonical absolute path required')
      const handles: number[] = []
      try {
        return withHandles(win.close, handles, () => {
          lstatSync(path)
          const anchor = Object.freeze(sample(win, path, handles))
          const release = releaseOnce(win.close, handles.slice())
          const held: Anchored = Object.freeze({ ...anchor, anchor, async dispose() {
            live.delete(held)
            release()
          } })
          live.add(held)
          handles.length = 0
          return ok(held)
        })
      } catch (error) {
        return fail(errorCodeOf(error) === 'ENOENT' ? 'root-missing' : 'identity-unverified', windowsDiagnostic(error, 'NTFS identity verification failed'))
      }
    },
    beneath(anchor, relative) {
      const parts = components(relative)
      if (!parts.ok) return parts
      const verdict = compare(anchor, anchor.anchor)
      if (!verdict.ok || verdict.value !== 'same') return fail('identity-unverified', 'stale anchor')
      const handles: number[] = []
      try {
        const path = withHandles(win.close, handles, () => {
          const path = join(anchor.canonical, ...parts.value)
          if (parts.value.some(part => part.includes(':') || /[. ]$/u.test(part))) throw new Error('unsafe component')
          const dir = lstatSync(path).isDirectory()
          win.pin(dir ? path : parse(path).dir, handles)
          if (!dir) {
            const file = win.open(path, false)
            handles.push(file)
            win.inspect(file, false, false)
          }
          if (finalPath(win, handles.at(-1)!, 0).slice(4) !== path) throw new Error('child path changed')
          return path
        })
        const ref = randomUUID() as Opaque
        if (refs.size >= 4096) refs.delete(refs.keys().next().value!)
        refs.set(ref, path)
        return ok(ref)
      } catch (error) { return fail('relative-path-rejected', windowsDiagnostic(error, 'NTFS relative path rejected')) }
    },
    resolve: ref => refs.get(ref),
  }
}
