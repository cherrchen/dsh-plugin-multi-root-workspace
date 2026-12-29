import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createPlatformFixture } from '../support/platform-fixture.ts'
import { windowsNative } from '../../packages/adapters/src/platform/windows.ts'
import type { KoffiFunction } from '../../packages/adapters/src/platform/koffi.ts'

it('requests traverse on movable directory pins without listing, writing or sharing delete', async () => {
  const opens: unknown[][] = []
  const closed: number[] = []
  let denyLeaf = false
  let busy = false
  let leaseFile = false
  let group = false
  let invalid = -1
  let inaccessible = false
  let noToken = false
  const files = new Set<string>()
  const inspections: number[] = []
  let failed = -1
  let thrown = -1
  const func = (prototype: string): KoffiFunction => (...args) => {
    if (noToken && prototype.includes('OpenProcessToken')) return 0
    if (busy && prototype.includes('GetLastError')) return 32
    if (prototype.includes('CloseHandle')) {
      const h = Number(args[0])
      closed.push(h)
      if (h === thrown) throw new Error('close threw')
      return Number(h !== failed)
    }
    if (prototype.includes('GetSecurityInfo')) return 0
    if (prototype.includes('GetDriveTypeW')) return 3
    if (prototype.includes('GetVolumeInformationW')) (args[6] as Buffer).write('NTFS', 'utf16le')
    if (prototype.includes('CreateFileW')) {
      opens.push(args.slice(1))
      if (busy && opens.length === 4) return -1
      return denyLeaf && opens.length >= 3 ? -1 : opens.length
    }
    if (prototype.includes('GetFileInformationByHandleEx')) {
      const out = args[2] as Buffer
      if (args[1] === 1) {
        if (group) inspections.push(Number(args[0]))
        if (group && opens[Number(args[0]) - 1]?.[4] === 0x200000) out.writeUInt32LE(args[0] === invalid ? 2 : 1, 16)
        else if (leaseFile && args[0] === 4) out.writeUInt32LE(1, 16)
        else out[21] = 1
      }
      if (args[1] === 18) out[8] = 1
    }
    return prototype.includes('IsTokenRestricted') ? 0 : 1
  }
  const host = { load: () => ({ func }), decode: () => 'S-1-16-8192' }
  const fixture = createPlatformFixture('busy-cleanup')
  vi.resetModules()
  vi.doMock('node:path', async () => (await vi.importActual<typeof import('node:path')>('node:path')).win32)
  vi.doMock('../../packages/adapters/src/platform/koffi.ts', () => ({ loadHostKoffiSync: () => host }))
  vi.doMock('node:fs', async () => ({
    ...await vi.importActual<typeof import('node:fs')>('node:fs'),
    lstatSync: (path: string) => {
      if (inaccessible) throw Object.assign(new Error('inaccessible'), { code: 'EACCES' })
      if (files.has(path)) return {}
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    },
    readdirSync: () => ['store-' + 'a'.repeat(64)],
  }))
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' }, arch: { value: 'x64' } }))
  try {
    const platform = await import('../../packages/adapters/src/platform/windows.ts')
    const win = platform.windowsNative()
    const handles: number[] = []
    expect(win.pin('C:\\parent\\Profile', handles)).toBe(3)
    expect(handles).toEqual([1, 2, 3])
    const flags = [3, null, 3, 0x2200000, 0]
    expect(opens).toEqual([[0x20080, ...flags], [0x200a0, ...flags], [0x200a0, ...flags]])
    for (const handle of handles.reverse()) win.close(handle)
    opens.length = closed.length = 0
    const root = 'C:\\parent\\Profile'
    const layout = { identityDirectory: root + '\\identity', directory: root + '\\stores\\store-' + 'a'.repeat(64) }
    failed = 7
    thrown = 6
    const result = platform.windowsLayout(layout as Parameters<typeof platform.windowsLayout>[0], false)
    expect.soft(opens.slice(2, 7)).toEqual(Array(5).fill([0x200a0, ...flags]))
    expect.soft(closed).toEqual([0, 7, 6, 5, 4, 3, 2, 1])
    expect.soft(JSON.stringify(result)).toContain('CloseHandle')
    opens.length = closed.length = 0
    failed = 2
    thrown = -1
    expect.soft(platform.verifyWindowsObject(root, true).ok).toBe(false)
    expect.soft(closed).toEqual([0, 3, 2, 1])
    opens.length = closed.length = 0
    leaseFile = true
    failed = 4
    thrown = 2
    const lease = platform.windowsLease(root + '\\lease', { store: 'store' as never })
    if (!lease.ok) throw new Error('expected lease')
    expect(lease.value.assertHeld().ok).toBe(true)
    expect(opens[3]).toEqual([0xc0000000, 0, null, 3, 0x200000, 0])
    await expect(lease.value.dispose()).rejects.toThrow('CloseHandle')
    expect(lease.value.assertHeld().ok).toBe(false)
    await expect(lease.value.dispose()).rejects.toThrow('CloseHandle')
    expect(closed).toEqual([0, 4, 3, 2, 1])
    opens.length = closed.length = 0
    thrown = -1
    leaseFile = false
    const rejected = platform.windowsLease(root + '\\lease', { store: 'store' as never })
    expect(JSON.stringify(rejected)).toMatch(/CloseHandle.*unsafe Windows object/u)
    expect(closed).toEqual([0, 4, 3, 2, 1])
    opens.length = closed.length = 0
    failed = -1
    busy = true
    const leases = await import('../../packages/adapters/src/platform/lease.ts')
    const provider = leases.createPlatformLeaseProvider({ directory: root, store: fixture.profile.store })
    for (const failClose of [true, false]) {
      failed = failClose ? 2 : -1
      const result = await provider.acquire(fixture.profile, fixture.budget)
      expect(closed).toEqual([0, 3, 2, 1])
      expect(result).toMatchObject({ ok: false, error: { code: failClose ? 'store-path-unsafe' : 'registry-contended' } })
      expect(leases.consumeLeaseContention(provider, result)).toBe(!failClose)
      expect(leases.consumeLeaseContention(provider, result)).toBe(false)
      opens.length = closed.length = 0
    }
    busy = false
    group = true
    const { verifyDatabaseGroup } = await import('../../packages/adapters/src/sqlite/identity.ts')
    const database = root + '\\identity.sqlite'
    for (const suffix of ['', '-wal', '-shm', '-journal']) files.add(database + suffix)
    expect(verifyDatabaseGroup(database, false)).toEqual({ ok: true, value: 'present' })
    // Keep the same ancestors pinned, re-inspect them for each file.
    expect(opens).toHaveLength(7)
    expect(inspections).toEqual([1, 2, 3, 4, 1, 2, 3, 5, 1, 2, 3, 6, 1, 2, 3, 7])
    expect(closed).toEqual([0, 4, 5, 6, 7, 3, 2, 1])
    opens.length = closed.length = 0
    invalid = 6
    expect(verifyDatabaseGroup(database, false).ok).toBe(false)
    expect(closed).toEqual([0, 4, 5, 6, 3, 2, 1])
    opens.length = closed.length = 0
    invalid = -1
    failed = 2
    expect(verifyDatabaseGroup(database, false).ok).toBe(false)
    expect(closed).toEqual([0, 4, 5, 6, 7, 3, 2, 1])
    failed = -1
    files.delete(database)
    opens.length = closed.length = 0
    expect(verifyDatabaseGroup(database, true)).toMatchObject({ ok: false, error: { code: 'store-file-unsafe' } })
    files.clear()
    expect(verifyDatabaseGroup(database, true)).toEqual({ ok: true, value: 'missing' })
    expect(verifyDatabaseGroup(database, false)).toMatchObject({ ok: false, error: { code: 'store-missing' } })
    inaccessible = true
    expect(verifyDatabaseGroup(database, true)).toMatchObject({ ok: false, error: { code: 'store-file-unsafe' } })
    // Missing files and inspection errors must precede native token acquisition.
    noToken = true
    expect(verifyDatabaseGroup(database, true)).toMatchObject({ ok: false, error: { code: 'store-file-unsafe' } })
    inaccessible = false
    expect(verifyDatabaseGroup(database, true)).toEqual({ ok: true, value: 'missing' })
    expect(verifyDatabaseGroup(database, false)).toMatchObject({ ok: false, error: { code: 'store-missing' } })
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      files.add(database + suffix)
      expect(verifyDatabaseGroup(database, true)).toMatchObject({ ok: false, error: { code: 'store-path-unsafe' } })
      files.clear()
    }
    noToken = group = false
    opens.length = closed.length = 0
    denyLeaf = true
    expect(platform.verifyWindowsObject('C:\\parent\\Profile', true).ok).toBe(false)
    expect(opens).toHaveLength(3)
    expect(closed).toEqual([0, 2, 1]) // token, parent, drive root
  } finally {
    vi.unstubAllGlobals()
    fixture.dispose()
    vi.doUnmock('node:fs')
    vi.doUnmock('node:path')
    vi.doUnmock('../../packages/adapters/src/platform/koffi.ts')
    vi.resetModules()
  }
})

it.runIf(process.platform === 'win32')('blocks rename only while pinned and permits sibling moves', () => {
  const f = createPlatformFixture('win-directory-pin')
  const handles: number[] = []
  const win = windowsNative()
  const parent = join(f.base, 'parent')
  const dir = join(parent, 'Profile')
  const second: number[] = []
  const sibling = join(f.base, 'sibling')
  try {
    mkdirSync(parent)
    mkdirSync(dir)
    mkdirSync(sibling)
    try {
      win.pin(dir, handles)
      win.pin(dir, second)
      expect(() => renameSync(parent, parent + '-moved')).toThrow(/EBUSY|EACCES|EPERM/u)
      renameSync(sibling, sibling + '-moved')
      expect(() => renameSync(dir, dir + '-moved')).toThrow(/EBUSY|EACCES|EPERM/u)
      while (handles.length) expect(win.close(handles.pop()!)).toBeTruthy()
      expect(() => renameSync(dir, dir + '-moved')).toThrow(/EBUSY|EACCES|EPERM/u)
    } finally {
      for (const handle of [...handles, ...second].reverse()) win.close(handle)
    }
    renameSync(dir, dir + '-moved')
    renameSync(parent, parent + '-moved')
  } finally { f.dispose() }
})
