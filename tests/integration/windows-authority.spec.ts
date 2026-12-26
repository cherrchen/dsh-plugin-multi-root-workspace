import { join } from 'node:path'
import { lstatSync, rmdirSync, linkSync, unlinkSync, mkdirSync, renameSync, symlinkSync } from 'node:fs'
import { windowsNative } from '../../packages/adapters/src/platform/windows.ts'
import * as platform from '../../packages/adapters/src/platform/windows.ts'
import { windowsIpc } from '../../packages/adapters/src/ipc/windows.ts'
import { describe, expect, it, vi } from 'vitest'
import { createPhysicalIdentity, createPlatformLeaseProvider, prepareProtectedStore, readInstallKey, verifyProtectedStore } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { openSqliteStore } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import { createNativeTransport } from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import { LocalReferenceTable, ok, type Id, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { attemptLeaseInChild, createPlatformFixture, startLeaseHolder } from '../support/platform-fixture.ts'

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

describe.runIf(process.platform === 'win32')('Windows Authority on NTFS', () => {
  it('rejects a restricted Windows token and denies its write access to private media', async () => {
    const f = createPlatformFixture('win-restricted')
    const win = windowsNative()
    const source = Buffer.alloc(8)
    const result = Buffer.alloc(8)
    const sid = Buffer.alloc(8)
    try {
      const paths = value(await prepareProtectedStore(f))
      expect(win.a('int OpenProcessToken(intptr, uint, void *)')(-1, 10, source)).toBeTruthy()
      // Restricted Code SID. The second access check cannot use the owner's ACE.
      expect(win.a('int ConvertStringSidToSidW(void *, void *)')(Buffer.from('S-1-5-12\0', 'utf16le'), sid)).toBeTruthy()
      const restrict = win.a('int CreateRestrictedToken(intptr, uint, uint, void *, uint, void *, uint, void *, void *)')
      const entry = Buffer.alloc(16)
      sid.copy(entry)
      expect(restrict(Number(source.readBigUInt64LE()), 1, 0, null, 0, null, 1, entry, result)).toBeTruthy()
      const token = Number(result.readBigUInt64LE())
      expect(() => win.tokenSid(token)).toThrow('restricted token')
      const revert = win.a('int RevertToSelf()')
      const impersonate = win.a('int ImpersonateLoggedOnUser(intptr)')
      const path = Buffer.from(paths.database + '\0', 'utf16le')
      const openForWrite = () => win.create(path, 0x40000000, 3, null, 3, 0x200000, 0)
      const control = openForWrite()
      expect(control).not.toBe(-1)
      win.close(control)
      if (!impersonate(token)) throw new Error('restricted impersonation failed')
      let handle: number
      let error: number
      try {
        handle = openForWrite()
        error = win.error()
      } finally { if (!revert()) process.abort() }
      if (handle !== -1) win.close(handle)
      expect(handle).toBe(-1)
      expect(error).toBe(5)
    } finally {
      if (sid.readBigUInt64LE()) win.k('intptr LocalFree(intptr)')(Number(sid.readBigUInt64LE()))
      for (const out of [result, source]) if (out.readBigUInt64LE()) win.close(Number(out.readBigUInt64LE()))
      f.dispose()
    }
  })

  it('rejects NTFS junctions and stale case spellings and withholds changed USN evidence', async () => {
    const f = createPlatformFixture('win-renamed')
    try {
      const refs = new LocalReferenceTable<string>()
      const physical = createPhysicalIdentity({ resolveCandidate: refs })
      const path = join(f.base, 'Original')
      const changed = join(f.base, 'original')
      const link = join(f.base, 'junction')
      mkdirSync(path)
      mkdirSync(join(path, 'nested'))
      symlinkSync(path, link, 'junction')
      for (const candidate of [link, join(link, 'nested')]) {
        expect(await physical.pin(refs.bind(candidate), f.budget)).toMatchObject({ error: { code: 'identity-unverified' } })
      }
      const ref = refs.bind(path)
      const held = value(await physical.pin(ref, f.budget))
      const prior = held.anchor
      await held.dispose()
      renameSync(path, path + '-moved')
      renameSync(path + '-moved', changed)
      expect(await physical.pin(ref, f.budget)).toMatchObject({ error: { code: 'identity-unverified' } })
      const current = value(await physical.pin(refs.bind(changed), f.budget))
      try { expect(value(physical.compareAnchor(current, prior))).toBe('changed') }
      finally { await current.dispose() }
      renameSync(changed, path + '-moved')
      renameSync(path + '-moved', path)
      const restored = value(await physical.pin(ref, f.budget))
      try {
        expect(restored.anchor.object).toBe(prior.object)
        expect(restored.anchor.reuse).not.toBe(prior.reuse)
        expect(value(physical.compareAnchor(restored, prior))).toBe('unprovable')
      } finally { await restored.dispose() }
    } finally { f.dispose() }
  })

  it('binds NTFS volume, full FileIdInfo and USN evidence and detects replacement', async () => {
    const f = createPlatformFixture('win-id')
    try {
      const refs = new LocalReferenceTable<string>()
      const physical = createPhysicalIdentity({ resolveCandidate: refs })
      const path = join(f.base, 'Target')
      mkdirSync(path)
      const ref = refs.bind(path)
      const directory = value(await physical.pin(ref, f.budget))
      const recorded = directory.anchor
      try { expect(value(physical.compareAnchor(directory, recorded))).toBe('same') }
      finally { await directory.dispose() }
      renameSync(path, path + '-old')
      mkdirSync(path)
      const other = value(await physical.pin(ref, f.budget))
      try { expect(value(physical.compareAnchor(other, recorded))).toBe('changed') }
      finally { await other.dispose() }
      const removed = other.anchor
      rmdirSync(path)
      expect((await physical.pin(ref, f.budget)).ok).toBe(false)
      mkdirSync(path)
      const recreated = value(await physical.pin(ref, f.budget))
      try { expect(value(physical.compareAnchor(recreated, removed))).toBe('changed') }
      finally { await recreated.dispose() }
    } finally { f.dispose() }
  })

  it('creates private media and detects an added hard link', async () => {
    const f = createPlatformFixture('win-files')
    try {
      const paths = value(await prepareProtectedStore(f))
      expect(value(verifyProtectedStore(paths))).toBe(true)
      const original = value(readInstallKey(paths.installKey))
      expect(original.length).toBe(32)
      expect(value(readInstallKey(value(await prepareProtectedStore(f)).installKey)).equals(original)).toBe(true)
      const other = paths.database + '.alias'
      linkSync(paths.database, other)
      try { expect(verifyProtectedStore(paths).ok).toBe(false) } finally { unlinkSync(other) }
    } finally { f.dispose() }
  })

  it('retains a failed CloseHandle result without retrying the released listener', () => {
    const win = windowsNative()
    let released = false
    const close = vi.fn((handle: number) => {
      released = Boolean(win.close(handle))
      return 0
    })
    const selected = vi.spyOn(platform, 'windowsNative').mockReturnValueOnce({ ...win, close })
    try {
      const pipe = windowsIpc()
      const fd = pipe.open()
      expect(pipe.listen(fd, String.raw`\\.\pipe\mrw-close-${process.pid}`, 1)).toBe(true)
      pipe.closeFd(fd)
      expect(pipe.assertCleanup).toThrow('Windows IPC handle cleanup incomplete')
      pipe.closeFd(fd)
      expect(close).toHaveBeenCalledTimes(1)
      expect(released).toBe(true)
      expect(pipe.assertCleanup).toThrow('Windows IPC handle cleanup incomplete')
    } finally { selected.mockRestore() }
  })

  it('attests both Windows pipe peers before an authenticated exchange', async () => {
    const f = createPlatformFixture('win-pipe')
    try {
      const paths = value(await prepareProtectedStore(f))
      const provider = createPlatformLeaseProvider({ store: f.store, directory: paths.directory })
      const lease = value(await provider.acquire(f.profile, f.budget))
      try {
        const b = { ...f.budget, deadlineMonoMs: performance.now() + 5000 }
        const transport = createNativeTransport({ store: f.store, endpointDirectory: f.root, installKey: paths.installKey,
          generation: () => f.profile.bindingEpoch, bindingEpoch: () => f.profile.bindingEpoch, hostRun: () => f.profile.run })
        const listener = value(await transport.listen(lease, peer => {
          peer.serve!(async msg => ok({ request: msg.id, body: msg.body }))
        }, b))
        try {
          const client = value(await transport.attach(f.profile, f.profile.anchor, b))
          try {
            expect(value(await client.request({ id: 'ping' as Id, kind: 'echo', body: 'roundtrip' }, b)).body).toBe('roundtrip')
          } finally { await client.dispose() }
        } finally { await listener.dispose() }
      } finally { await lease.dispose() }
    } finally { f.dispose() }
  })

  it('keeps an exclusive lease until the holding process exits', async () => {
    const f = createPlatformFixture('win-child')
    try {
      value(await prepareProtectedStore(f))
      const holder = await startLeaseHolder(f)
      try {
        expect(holder.state).toMatchObject({ status: 'ready', hold: true })
        expect(await attemptLeaseInChild(f)).toMatchObject({ status: 'refused', code: 'registry-contended' })
      } finally {
        holder.child.kill('SIGKILL')
        await holder.wait()
      }
      expect(await attemptLeaseInChild(f)).toMatchObject({ status: 'acquired' })
    } finally { f.dispose() }
  })

  it('excludes concurrent holders and verifies SQLite sidecars through recovery and reopen', async () => {
    // An elevated broker lane may default new objects to the Administrators
    // group. Exercise refusal first, then use the actual user as default owner
    // in this isolated Vitest worker. Never change an existing file's ACL.
    const win = windowsNative()
    const tokenOut = Buffer.alloc(8)
    expect(win.a('int OpenProcessToken(intptr, uint, void *)')(-1, 0x88, tokenOut)).toBeTruthy()
    const token = Number(tokenOut.readBigUInt64LE())
    const owner = Buffer.alloc(1024)
    const user = Buffer.alloc(1024)
    const size = Buffer.alloc(4)
    const get = win.a('int GetTokenInformation(intptr, int, void *, uint, void *)')
    const set = win.a('int SetTokenInformation(intptr, int, void *, uint)')
    const equal = win.a('int EqualSid(intptr, intptr)')
    let changed = false
    const f = createPlatformFixture('win-lease')
    try {
      const paths = value(await prepareProtectedStore(f))
      expect(get(token, 4, owner, owner.length, size)).toBeTruthy()
      expect(get(token, 1, user, user.length, size)).toBeTruthy()
      if (!equal(Number(owner.readBigUInt64LE()), Number(user.readBigUInt64LE()))) {
        const refused = await openSqliteStore({ ...paths, store: f.store, resolveProof: () => undefined })
        expect(refused).toMatchObject({ ok: false, error: { code: 'store-path-unsafe' } })
        expect(lstatSync(paths.database).size).toBe(0)
        expect(lstatSync(paths.identityDatabase).size).toBe(0)
        expect(set(token, 4, user, 8)).toBeTruthy()
        changed = true
      }
      const provider = createPlatformLeaseProvider({ store: f.store, directory: paths.directory })
      for (const gen of ['1', '2']) {
        const lease = value(await provider.acquire(f.profile, f.budget))
        try {
          expect(value(lease.assertHeld())).toBe(true)
          expect(await provider.acquire(f.profile, f.budget)).toMatchObject({ error: { code: 'registry-contended' } })
          expect(() => unlinkSync(paths.lease)).toThrow()
          const db = value(await openSqliteStore({ ...paths, store: f.store, resolveProof: () => undefined }))
          try {
            expect(value(await db.recover(lease, f.budget)).gen).toBe(gen)
            value(db.identity.highWater(f.store))
            for (const file of [paths.identityDatabase, paths.database]) {
              for (const suffix of ['-wal', '-shm']) {
                const sidecar = lstatSync(file + suffix)
                expect(sidecar.isFile()).toBe(true)
                expect(sidecar.nlink).toBe(1)
              }
            }
            expect(value(verifyProtectedStore(paths))).toBe(true)
          } finally { await db.dispose() }
        } finally { await lease.dispose() }
        expect(lease.assertHeld().ok).toBe(false)
      }
    } finally {
      try {
        if (changed) expect(set(token, 4, owner, 8)).toBeTruthy()
      } finally {
        win.close(token)
        f.dispose()
      }
    }
  })
})
