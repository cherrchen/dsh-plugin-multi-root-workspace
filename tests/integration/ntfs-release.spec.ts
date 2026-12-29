import { expect, it, vi } from 'vitest'
import type { Opaque } from '@dsh-plugin-multi-root-workspace/domain'
import type { KoffiFunction } from '../../packages/adapters/src/platform/koffi.ts'
import * as platform from '../../packages/adapters/src/platform/windows.ts'
import { ntfsIdentity } from '../../packages/adapters/src/platform/ntfs.ts'

it('withholds NTFS reuse on close failure and retires a failed pin without retry', async () => {
  const path = process.cwd()
  const closed: number[] = []
  let failed = false
  let invalid = false
  const k = (prototype: string): KoffiFunction => (...args) => {
    if (prototype.includes('GetFinalPathName')) {
      const name = args[3] ? '\\\\?\\Volume{' + 'a'.repeat(36) + '}\\' : '\\\\?\\' + path
      return (args[1] as Buffer).write(name, 'utf16le') / 2
    }
    const out = args[4] as Buffer
    ;(args[6] as Buffer).writeUInt32LE(60)
    if (args[1] === 0x900eb) {
      out.writeUInt16LE(invalid ? 3 : 2, 4)
      out.writeBigInt64LE(1n, 24)
    } else {
      out.writeBigUInt64LE(1n)
      out.writeBigInt64LE(2n, 16)
    }
    return 1
  }
  const host = vi.spyOn(platform, 'windowsNative').mockReturnValue({
    k, pin: (_path: string, handles: number[]) => { handles.push(1, 2); return 2 },
    inspect: () => '0'.repeat(48), create: () => 3,
    close: (h: number) => { closed.push(h); return Number(!failed || h !== 3) },
  } as unknown as ReturnType<typeof platform.windowsNative>)
  try {
    const ntfs = ntfsIdentity(() => path, () => ({ ok: true, value: [] }))
    const pin = () => ntfs.pin('candidate' as Opaque, { signal: new AbortController().signal, deadlineMonoMs: Infinity })
    const result = await pin()
    if (!result.ok) throw new Error(result.error.code)
    const held = result.value
    const compare = () => ntfs.compareAnchor(held, held.anchor)
    expect(compare()).toEqual({ ok: true, value: 'same' })
    failed = true
    expect(compare()).toEqual({ ok: true, value: 'unprovable' })
    await expect(held.dispose()).rejects.toThrow('CloseHandle')
    await expect(held.dispose()).rejects.toThrow('CloseHandle')
    expect(compare()).toEqual({ ok: true, value: 'unprovable' })
    expect(closed).toEqual([3, 2, 1, 3, 2, 1, 3, 2, 1])
    invalid = true
    expect(JSON.stringify(await pin())).toMatch(/CloseHandle.*invalid journal continuity/u)
    expect(closed.slice(9)).toEqual([3, 2, 1])
  } finally { host.mockRestore() }
})
