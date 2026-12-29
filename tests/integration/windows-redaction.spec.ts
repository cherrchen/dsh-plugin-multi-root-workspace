import { expect, it, vi } from 'vitest'
import type { Opaque } from '@dsh-plugin-multi-root-workspace/domain'
import * as platform from '../../packages/adapters/src/platform/windows.ts'
import { ntfsIdentity } from '../../packages/adapters/src/platform/ntfs.ts'
import { describeError } from '../../packages/adapters/src/platform/shared.ts'

it('keeps primary and reverse cleanup details private', () => {
  const primary = new Error('synthetic-private-location')
  const secondary = new Error('private-close')
  const closed: unknown[] = []
  try {
    platform.withHandles(h => {
      closed.push(h)
      if (h === 2) throw secondary
      return 0
    }, [1, 2], () => { throw primary })
  } catch (error) {
    expect(closed).toEqual([2, 1])
    const errors = (error as AggregateError).errors
    expect(errors).toHaveLength(3)
    expect(errors[0]).toBe(primary)
    expect(errors[1]).toBe(secondary)
    expect(errors[2]).toMatchObject({ message: 'CloseHandle returned FALSE' })
    expect(describeError(error)).toBe('Windows CloseHandle cleanup incomplete')
    return
  }
  throw new Error('unexpected success')
})

it.each([true, false])('redacts NTFS pin failures with successful close = %s', async success => {
  const closed: number[] = []
  const host = vi.spyOn(platform, 'windowsNative').mockReturnValue({
    pin(_path: string, handles: number[]) {
      handles.push(1, 2)
      throw Object.assign(new Error('invalid journal continuity synthetic-private-location'), { code: 'ENOENT' })
    },
    close(h: number) { closed.push(h); return Number(success) },
  } as unknown as ReturnType<typeof platform.windowsNative>)
  try {
    const ntfs = ntfsIdentity(() => process.cwd(), () => ({ ok: true, value: [] }))
    const result = await ntfs.pin('candidate' as Opaque, {
      signal: new AbortController().signal, deadlineMonoMs: Infinity,
    })
    expect(closed).toEqual([2, 1])
    expect(result).toMatchObject({ ok: false, error: { code: success ? 'root-missing' : 'identity-unverified' } })
    expect(JSON.stringify(result)).not.toMatch(/synthetic-private-location|invalid journal continuity/u)
  } finally { host.mockRestore() }
})
