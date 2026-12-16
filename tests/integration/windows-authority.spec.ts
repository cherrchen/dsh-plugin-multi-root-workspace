import { join } from 'node:path'
import { linkSync, unlinkSync, mkdirSync, renameSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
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
    const f = createPlatformFixture('win-lease')
    try {
      const paths = value(await prepareProtectedStore(f))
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
            expect(value(verifyProtectedStore(paths))).toBe(true)
          } finally { await db.dispose() }
        } finally { await lease.dispose() }
        expect(lease.assertHeld().ok).toBe(false)
      }
    } finally { f.dispose() }
  })
})
