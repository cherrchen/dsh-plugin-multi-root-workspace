/**
 * Protected Store creation: dedicated umask-077 child creation under hostile
 * parent umasks, private modes and link counts, 32-byte installation key,
 * idempotence, fail-closed partial/mixed layouts, dangerous old files,
 * Darwin ACL rejection, read-only path derivation and honest platform limits.
 */

import { openSqliteStore } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import { createPlatformLeaseProvider } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import {
  PLATFORM_ERROR_CODES,
  platformAvailability,
  prepareProtectedStore,
  protectedStorePaths,
  readInstallKey,
  verifyProtectedStore,
  type ProtectedStorePaths,
} from '@dsh-plugin-multi-root-workspace/adapters/platform'
import {
  canonicalTmpdir,
  createPlatformFixture,
  IS_DARWIN,
  withParentUmask,
  type PlatformFixture,
} from '../support/platform-fixture.ts'

const posixIt = it.skipIf(process.platform === 'win32')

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

function withFixture(label: string, body: (fixture: PlatformFixture) => Promise<void>): () => Promise<void> {
  return async () => {
    const fixture = createPlatformFixture(label)
    try {
      await body(fixture)
    } finally {
      fixture.dispose()
    }
  }
}

function modeOf(path: string): number {
  return Number(statSync(path, { bigint: true }).mode) & 0o777
}

function inodeOf(path: string): bigint {
  return lstatSync(path, { bigint: true }).ino
}

function createPartialTree(fixture: PlatformFixture, options: { readonly rootMode?: number; readonly stores?: boolean; readonly storeDir?: boolean } = {}): ProtectedStorePaths {
  const paths = fixture.paths()
  mkdirSync(fixture.root, { mode: 0o700 })
  if (options.rootMode !== undefined) chmodSync(fixture.root, options.rootMode)
  if (options.stores !== false) mkdirSync(join(fixture.root, 'stores'), { mode: 0o700 })
  if (options.storeDir !== false) mkdirSync(paths.directory, { mode: 0o700 })
  return paths
}

function aclLines(path: string): string[] {
  const output = execFileSync('/bin/ls', ['-lde', path], { encoding: 'utf8', env: { LC_ALL: 'C', LANG: 'C', PATH: '/usr/bin:/bin' } })
  return output.split('\n').slice(1).filter(line => line.trim() !== '')
}

function addAcl(path: string, entry: string): void {
  execFileSync('/bin/chmod', ['+a', entry, path], { env: { LC_ALL: 'C', LANG: 'C', PATH: '/usr/bin:/bin' } })
}

describe('protected Store creation', () => {
  posixIt('observes private automatic SQLite sidecars on initial recovery and reopen under three parent umasks', async () => {
    for (const mask of [0o000, 0o022, 0o077]) {
      const f = createPlatformFixture('sidecars-' + mask)
      try {
        const observed = await withParentUmask(mask, async () => {
          const paths = unwrap(await prepareProtectedStore(f))
          const provider = createPlatformLeaseProvider({ store: f.store, directory: paths.directory })
          for (const generation of ['1', '2']) {
            const lease = unwrap(await provider.acquire(f.profile, f.budget))
            try {
              const db = unwrap(await openSqliteStore({ ...paths, store: f.store, resolveProof: () => undefined }))
              try {
                expect(unwrap(await db.recover(lease, f.budget)).gen).toBe(generation)
                unwrap(db.identity.highWater(f.store))
                for (const file of [paths.database, paths.identityDatabase]) {
                  for (const suffix of ['', '-wal', '-shm']) {
                    const stat = lstatSync(file + suffix)
                    expect(stat.isFile()).toBe(true)
                    expect(stat.uid).toBe(process.getuid!())
                    expect(stat.mode & 0o777).toBe(0o600)
                    expect(stat.nlink).toBe(1)
                    if (IS_DARWIN) expect(aclLines(file + suffix)).toEqual([])
                  }
                }
              } finally { await db.dispose() }
            } finally { await lease.dispose() }
            for (const file of [paths.database, paths.identityDatabase]) {
              expect(existsSync(file + '-wal')).toBe(false)
              expect(existsSync(file + '-shm')).toBe(false)
            }
          }
        })
        expect(observed.after).toBe(mask)
        expect(process.umask()).toBe(observed.before)
      } finally { f.dispose() }
    }
  })

  posixIt('creates 0700 directories and 0600 files under parent umasks 000, 022 and 077 without changing the parent umask', async () => {
    for (const umask of [0o000, 0o022, 0o077]) {
      const fixture = createPlatformFixture('create-umask-' + umask.toString(8))
      try {
        const expected = protectedStorePaths({ root: fixture.root, store: fixture.store })
        expect(existsSync(fixture.root)).toBe(false)
        const observed = await withParentUmask(umask, () => prepareProtectedStore({ root: fixture.root, store: fixture.store }))
        expect(observed.during).toBe(umask)
        // The helper child must not change the parent process umask while it runs.
        expect(observed.after).toBe(umask)
        expect(process.umask()).toBe(observed.before)
        const paths = unwrap(observed.result)
        expect(paths).toEqual(expected)
        const uid = BigInt(process.getuid!())
        for (const directory of [fixture.root, join(fixture.root, 'stores'), paths.directory, paths.identityDirectory]) {
          const info = lstatSync(directory, { bigint: true })
          expect(info.isDirectory()).toBe(true)
          expect(info.isSymbolicLink()).toBe(false)
          expect(Number(info.mode) & 0o7777).toBe(0o700)
          expect(info.uid).toBe(uid)
        }
        for (const file of [paths.database, paths.lease, paths.identityDatabase, paths.installKey]) {
          const info = lstatSync(file, { bigint: true })
          expect(info.isFile()).toBe(true)
          expect(info.nlink).toBe(1n)
          expect(Number(info.mode) & 0o777).toBe(0o600)
          expect(info.uid).toBe(uid)
        }
        expect(statSync(paths.installKey).size).toBe(32)
        expect(statSync(paths.database).size).toBe(0)
        expect(statSync(paths.lease).size).toBe(0)
        expect(statSync(paths.identityDatabase).size).toBe(0)
        const key = unwrap(readInstallKey(paths.installKey))
        expect(key).toHaveLength(32)
        expect(Buffer.from(key).equals(readFileSync(paths.installKey))).toBe(true)
        expect(key.some(byte => byte !== 0)).toBe(true)
        expect(unwrap(verifyProtectedStore(paths))).toBe(true)
      } finally {
        fixture.dispose()
      }
    }
  })

  posixIt('is idempotent for a fully private existing store and preserves the installation key and inodes', withFixture('create-idempotent', async (fixture) => {
    const first = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    const key = readFileSync(first.installKey)
    const inodes = new Map<string, bigint>()
    for (const path of [first.database, first.lease, first.identityDatabase, first.installKey]) inodes.set(path, inodeOf(path))
    const rootInode = inodeOf(fixture.root)

    const again = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    expect(again).toEqual(first)
    expect(inodeOf(fixture.root)).toBe(rootInode)
    for (const [path, inode] of inodes) expect(inodeOf(path)).toBe(inode)
    expect(readFileSync(first.installKey).equals(key)).toBe(true)
    expect(unwrap(verifyProtectedStore(first))).toBe(true)

    const secondStore = 'store-second' as StoreId
    const second = unwrap(await prepareProtectedStore({ root: fixture.root, store: secondStore }))
    expect(second.directory).not.toBe(first.directory)
    expect(second.identityDirectory).toBe(first.identityDirectory)
    expect(second.installKey).toBe(first.installKey)
    expect(readFileSync(second.installKey).equals(key)).toBe(true)
    expect(inodeOf(first.installKey)).toBe(inodes.get(first.installKey))
    expect(unwrap(verifyProtectedStore(first))).toBe(true)
    expect(unwrap(verifyProtectedStore(second))).toBe(true)
    expect(readdirSync(join(fixture.root, 'stores')).sort()).toEqual([first.directory, second.directory].map(path => path.split('/').at(-1)).sort())
  }))

  posixIt('rejects a partial store directory and leaves the missing files absent', withFixture('create-partial-store', async (fixture) => {
    const valid = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    rmSync(valid.lease)
    const databaseInode = inodeOf(valid.database)
    const failure = await prepareProtectedStore({ root: fixture.root, store: fixture.store })
    const message = expectFailure(failure, 'store-missing')
    expect(message).toMatch(/partial|missing/)
    expect(existsSync(valid.lease)).toBe(false)
    expect(existsSync(valid.database)).toBe(true)
    expect(inodeOf(valid.database)).toBe(databaseInode)
    expect(existsSync(valid.identityDatabase)).toBe(true)
    expect(existsSync(valid.installKey)).toBe(true)
    expectFailure(verifyProtectedStore(valid), 'store-missing')
  }))

  posixIt('rejects a partial identity directory and a partial protected root without recreating missing paths', withFixture('create-partial-identity', async (fixture) => {
    const valid = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    rmSync(valid.installKey)
    const keyFailure = expectFailure(await prepareProtectedStore({ root: fixture.root, store: fixture.store }), 'store-missing')
    expect(keyFailure).toMatch(/install key|partial/)
    expect(existsSync(valid.installKey)).toBe(false)
    expect(existsSync(valid.identityDatabase)).toBe(true)

    const second = createPlatformFixture('create-partial-root')
    try {
      const paths = unwrap(await prepareProtectedStore({ root: second.root, store: second.store }))
      rmSync(paths.identityDirectory, { recursive: true })
      const message = expectFailure(await prepareProtectedStore({ root: second.root, store: second.store }), 'store-dir-unsafe')
      expect(message).toMatch(/partial protected root|identity directory/)
      expect(existsSync(paths.identityDirectory)).toBe(false)
      expect(existsSync(paths.database)).toBe(true)
      expectFailure(verifyProtectedStore(paths), 'store-missing')
    } finally {
      second.dispose()
    }

    const third = createPlatformFixture('create-partial-both')
    try {
      const paths = third.paths()
      createPartialTree(third)
      writeFileSync(paths.database, 'partial', { mode: 0o600 })
      const message = expectFailure(await prepareProtectedStore({ root: third.root, store: third.store }), 'store-missing')
      expect(message).toMatch(/partial store directory/)
      expect(existsSync(paths.lease)).toBe(false)
      expect(existsSync(paths.identityDirectory)).toBe(false)
      expect(readFileSync(paths.database, 'utf8')).toBe('partial')
    } finally {
      third.dispose()
    }
  }))

  posixIt('rejects a mixed store directory with an unexpected entry without removing it', withFixture('create-mixed', async (fixture) => {
    const valid = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    const intruder = join(valid.directory, 'intruder.txt')
    writeFileSync(intruder, 'unexpected', { mode: 0o600 })
    const message = expectFailure(await prepareProtectedStore({ root: fixture.root, store: fixture.store }), 'store-dir-unsafe')
    expect(message).toMatch(/unexpected entry/)
    expect(existsSync(intruder)).toBe(true)
    expect(readFileSync(intruder, 'utf8')).toBe('unexpected')
    expectFailure(verifyProtectedStore(valid), 'store-dir-unsafe')
    rmSync(intruder)
    expect(unwrap(verifyProtectedStore(valid))).toBe(true)
  }))

  posixIt('rejects a wrong-mode, symlinked, hard-linked or non-regular database without chmod or write', withFixture('create-dangerous-files', async (_fixture) => {
    const cases: readonly ('mode' | 'symlink' | 'hardlink' | 'directory')[] = ['mode', 'symlink', 'hardlink', 'directory']
    for (const kind of cases) {
      const inner = createPlatformFixture('danger-' + kind)
      try {
        const paths = createPartialTree(inner)
        const target = join(inner.base, 'target.sqlite')
        writeFileSync(target, 'target-content', { mode: 0o600 })
        if (kind === 'mode') {
          writeFileSync(paths.database, 'old-registry', { mode: 0o600 })
          chmodSync(paths.database, 0o644)
        } else if (kind === 'symlink') {
          symlinkSync(target, paths.database)
        } else if (kind === 'hardlink') {
          writeFileSync(paths.database, 'linked-registry', { mode: 0o600 })
          linkSync(paths.database, join(inner.base, 'outside-link'))
        } else {
          mkdirSync(paths.database, { mode: 0o700 })
        }
        const result = await prepareProtectedStore({ root: inner.root, store: inner.store })
        expectFailure(result, 'store-file-unsafe')
        expect(existsSync(paths.lease)).toBe(false)
        expect(existsSync(paths.identityDirectory)).toBe(false)
        expect(readFileSync(target, 'utf8')).toBe('target-content')
        if (kind === 'mode') {
          expect(modeOf(paths.database)).toBe(0o644)
          expect(readFileSync(paths.database, 'utf8')).toBe('old-registry')
        } else if (kind === 'symlink') {
          expect(lstatSync(paths.database).isSymbolicLink()).toBe(true)
          expect(readFileSync(paths.database, 'utf8')).toBe('target-content')
        } else if (kind === 'hardlink') {
          expect(lstatSync(paths.database, { bigint: true }).nlink).toBe(2n)
          expect(readFileSync(paths.database, 'utf8')).toBe('linked-registry')
        } else {
          expect(lstatSync(paths.database).isDirectory()).toBe(true)
        }
      } finally {
        inner.dispose()
      }
    }
  }))

  posixIt('rejects unsafe root, store and identity directories and replaceable ancestors without chmod', withFixture('create-dangerous-dirs', async (_fixture) => {
    const rootWide = createPlatformFixture('danger-root')
    try {
      mkdirSync(rootWide.root, { mode: 0o700 })
      chmodSync(rootWide.root, 0o755)
      const message = expectFailure(await prepareProtectedStore({ root: rootWide.root, store: rootWide.store }), 'store-dir-unsafe')
      expect(message).toMatch(/mode 0755|expected 0700/)
      expect(modeOf(rootWide.root)).toBe(0o755)
      expect(existsSync(join(rootWide.root, 'stores'))).toBe(false)
      expect(existsSync(join(rootWide.root, 'identity'))).toBe(false)
    } finally {
      rootWide.dispose()
    }

    const storeWide = createPlatformFixture('danger-storedir')
    try {
      const paths = createPartialTree(storeWide, { storeDir: false })
      mkdirSync(paths.directory, { mode: 0o700 })
      chmodSync(paths.directory, 0o750)
      const message = expectFailure(await prepareProtectedStore({ root: storeWide.root, store: storeWide.store }), 'store-dir-unsafe')
      expect(message).toMatch(/0750|expected 0700/)
      expect(modeOf(paths.directory)).toBe(0o750)
      expect(existsSync(paths.database)).toBe(false)
      expect(existsSync(paths.lease)).toBe(false)
    } finally {
      storeWide.dispose()
    }

    const identityWide = createPlatformFixture('danger-identitydir')
    try {
      const valid = unwrap(await prepareProtectedStore({ root: identityWide.root, store: identityWide.store }))
      chmodSync(valid.identityDirectory, 0o755)
      const message = expectFailure(await prepareProtectedStore({ root: identityWide.root, store: identityWide.store }), 'store-dir-unsafe')
      expect(message).toMatch(/0755|expected 0700/)
      expect(modeOf(valid.identityDirectory)).toBe(0o755)
      expect(modeOf(valid.installKey)).toBe(0o600)
      chmodSync(valid.identityDirectory, 0o700)
    } finally {
      identityWide.dispose()
    }

    const replaceable = createPlatformFixture('danger-ancestor')
    try {
      const open = join(replaceable.base, 'open')
      mkdirSync(open, { mode: 0o700 })
      chmodSync(open, 0o777)
      const message = expectFailure(await prepareProtectedStore({ root: join(open, 'protected'), store: replaceable.store }), 'store-path-unsafe')
      expect(message).toMatch(/replaceable|group or other writable/)
      expect(modeOf(open)).toBe(0o777)
      expect(readdirSync(open)).toEqual([])
    } finally {
      replaceable.dispose()
    }
  }))

  posixIt('accepts a private root beneath a root-owned sticky /tmp ancestor', async () => {
    const stickyBase = process.platform === 'darwin' ? '/private/tmp' : '/tmp'
    const ancestor = statSync(stickyBase, { bigint: true })
    expect(ancestor.uid).toBe(0n)
    expect(Number(ancestor.mode) & 0o1000).not.toBe(0)
    const base = mkdtempSync(join(stickyBase, 'mrw-platform-sticky-'))
    try {
      const root = join(base, 'protected')
      const prepared = unwrap(await prepareProtectedStore({ root, store: 'store-sticky-1' as StoreId }))
      expect(prepared.directory.startsWith(join(base, 'protected', 'stores', 'store-'))).toBe(true)
      expect(unwrap(verifyProtectedStore(prepared))).toBe(true)
      expect(modeOf(prepared.directory)).toBe(0o700)
      expect(modeOf(prepared.installKey)).toBe(0o600)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  posixIt('rejects a replaceable ancestor during verification without changing modes', withFixture('create-ancestor-verify', async (fixture) => {
    const valid = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    chmodSync(fixture.base, 0o777)
    try {
      const verifyMessage = expectFailure(verifyProtectedStore(valid), 'store-path-unsafe')
      expect(verifyMessage).toMatch(/replaceable|group or other writable/)
      expect(modeOf(fixture.base)).toBe(0o777)
      expectFailure(await prepareProtectedStore({ root: fixture.root, store: fixture.store }), 'store-path-unsafe')
      expect(modeOf(fixture.root)).toBe(0o700)
      expect(modeOf(valid.database)).toBe(0o600)
    } finally {
      chmodSync(fixture.base, 0o700)
    }
    expect(unwrap(verifyProtectedStore(valid))).toBe(true)
  }))

  posixIt('rejects a malformed installation key without overwriting it', withFixture('create-bad-key', async (fixture) => {
    const valid = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    writeFileSync(valid.installKey, Buffer.alloc(16, 7), { mode: 0o600 })
    const keyInode = inodeOf(valid.installKey)
    const message = expectFailure(await prepareProtectedStore({ root: fixture.root, store: fixture.store }), 'store-file-unsafe')
    expect(message).toMatch(/size 16|expected 32/)
    expect(statSync(valid.installKey).size).toBe(16)
    expect(readFileSync(valid.installKey).equals(Buffer.alloc(16, 7))).toBe(true)
    expect(inodeOf(valid.installKey)).toBe(keyInode)
    expectFailure(verifyProtectedStore(valid), 'store-file-unsafe')
    expectFailure(readInstallKey(valid.installKey), 'store-file-unsafe')
  }))

  it.skipIf(!IS_DARWIN)('rejects Darwin ACL-widened protected directories and files observed through ls -lde', withFixture('create-acl', async (_fixture) => {
    const aclRoot = createPlatformFixture('acl-root')
    try {
      mkdirSync(aclRoot.root, { mode: 0o700 })
      addAcl(aclRoot.root, 'group:everyone allow list,add_file,search')
      expect(aclLines(aclRoot.root).join('\n')).toMatch(/everyone allow list,add_file,search/)
      const message = expectFailure(await prepareProtectedStore({ root: aclRoot.root, store: aclRoot.store }), 'store-dir-unsafe')
      expect(message).toMatch(/ACL entry widens/)
      expect(existsSync(join(aclRoot.root, 'stores'))).toBe(false)
      expect(existsSync(join(aclRoot.root, 'identity'))).toBe(false)
      expect(aclLines(aclRoot.root).join('\n')).toMatch(/everyone allow list,add_file,search/)
    } finally {
      aclRoot.dispose()
    }

    const aclFile = createPlatformFixture('acl-file')
    try {
      const valid = unwrap(await prepareProtectedStore({ root: aclFile.root, store: aclFile.store }))
      addAcl(valid.database, 'group:everyone allow read')
      expect(aclLines(valid.database).join('\n')).toMatch(/everyone allow read/)
      const verify = verifyProtectedStore(valid)
      const verifyMessage = expectFailure(verify, 'store-file-unsafe')
      expect(verifyMessage).toMatch(/ACL entry widens/)
      const prepare = await prepareProtectedStore({ root: aclFile.root, store: aclFile.store })
      const prepareMessage = expectFailure(prepare, 'store-file-unsafe')
      expect(prepareMessage).toMatch(/ACL entry widens/)
      expect(modeOf(valid.database)).toBe(0o600)
      expect(aclLines(valid.database).join('\n')).toMatch(/everyone allow read/)
      expect(statSync(valid.database).size).toBe(0)
    } finally {
      aclFile.dispose()
    }

    const aclKey = createPlatformFixture('acl-key')
    try {
      const valid = unwrap(await prepareProtectedStore({ root: aclKey.root, store: aclKey.store }))
      const keyBytes = readFileSync(valid.installKey)
      addAcl(valid.installKey, 'group:everyone allow read')
      expectFailure(readInstallKey(valid.installKey), 'store-file-unsafe')
      expectFailure(verifyProtectedStore(valid), 'store-file-unsafe')
      expectFailure(await prepareProtectedStore({ root: aclKey.root, store: aclKey.store }), 'store-file-unsafe')
      expect(readFileSync(valid.installKey).equals(keyBytes)).toBe(true)
      expect(aclLines(valid.installKey).join('\n')).toMatch(/everyone allow read/)
    } finally {
      aclKey.dispose()
    }
  }))

  posixIt('verifies the complete layout and reads the install key only after private-file checks', withFixture('create-verify', async (fixture) => {
    const valid = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    expect(unwrap(verifyProtectedStore(valid))).toBe(true)
    const key = unwrap(readInstallKey(valid.installKey))
    expect(key).toHaveLength(32)
    expect(key.equals(readFileSync(valid.installKey))).toBe(true)

    chmodSync(valid.installKey, 0o640)
    const modeMessage = expectFailure(readInstallKey(valid.installKey), 'store-file-unsafe')
    expect(modeMessage).toMatch(/0640|expected 0600/)
    expectFailure(verifyProtectedStore(valid), 'store-file-unsafe')
    chmodSync(valid.installKey, 0o600)
    expect(unwrap(readInstallKey(valid.installKey)).equals(key)).toBe(true)

    const target = join(fixture.base, 'secret.key')
    const secret = Buffer.alloc(32, 0x5a)
    writeFileSync(target, secret, { mode: 0o600 })
    rmSync(valid.installKey)
    symlinkSync(target, valid.installKey)
    expectFailure(readInstallKey(valid.installKey), 'store-file-unsafe')
    expectFailure(verifyProtectedStore(valid), 'store-file-unsafe')
    rmSync(valid.installKey)
    writeFileSync(valid.installKey, key, { mode: 0o600 })
    expect(unwrap(readInstallKey(valid.installKey)).equals(key)).toBe(true)

    rmSync(valid.installKey)
    expectFailure(readInstallKey(valid.installKey), 'store-missing')
    writeFileSync(valid.installKey, key, { mode: 0o600 })
    expect(unwrap(readInstallKey(valid.installKey)).equals(key)).toBe(true)

    rmSync(valid.identityDatabase)
    expectFailure(verifyProtectedStore(valid), 'store-missing')
    writeFileSync(valid.identityDatabase, '', { mode: 0o600 })
    rmSync(valid.database)
    expectFailure(verifyProtectedStore(valid), 'store-missing')
    writeFileSync(valid.database, '', { mode: 0o600 })
    expect(unwrap(verifyProtectedStore(valid))).toBe(true)

    const wrongLayout = { ...valid, identityDirectory: valid.directory }
    const layoutMessage = expectFailure(verifyProtectedStore(wrongLayout), 'store-path-unsafe')
    expect(layoutMessage).toMatch(/protected Store layout/)
  }))

  posixIt('rejects symlinked protected directories without touching the link target', withFixture('create-symlink-dirs', async (fixture) => {
    const paths = fixture.paths()
    mkdirSync(fixture.root, { mode: 0o700 })
    mkdirSync(join(fixture.root, 'stores'), { mode: 0o700 })
    const target = join(fixture.base, 'target-dir')
    mkdirSync(target, { mode: 0o700 })
    symlinkSync(target, paths.directory)
    const message = expectFailure(await prepareProtectedStore({ root: fixture.root, store: fixture.store }), 'store-dir-unsafe')
    expect(message).toMatch(/symbolic link|not a real directory/)
    expect(readdirSync(target)).toEqual([])
    expect(lstatSync(paths.directory).isSymbolicLink()).toBe(true)
    expect(existsSync(paths.lease)).toBe(false)
  }))

  posixIt('derives the same protected paths read-only before creation and across a symlinked ancestor', async () => {
    const fixture = createPlatformFixture('create-paths')
    try {
      const pure = protectedStorePaths({ root: fixture.root, store: fixture.store })
      expect(existsSync(fixture.root)).toBe(false)
      expect(pure.directory.startsWith(join(canonicalTmpdir(), 'mrw-platform-create-paths-'))).toBe(true)
      const created = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
      expect(created).toEqual(pure)
      expect(unwrap(verifyProtectedStore(created))).toBe(true)

      const real = join(fixture.base, 'real-root')
      mkdirSync(real, { mode: 0o700 })
      const alias = join(fixture.base, 'alias-root')
      symlinkSync(real, alias)
      const aliasedRoot = join(alias, 'protected')
      const derived = protectedStorePaths({ root: aliasedRoot, store: fixture.store })
      expect(derived.directory.startsWith(join(real, 'protected', 'stores', 'store-'))).toBe(true)
      expect(derived.identityDirectory).toBe(join(real, 'protected', 'identity'))
      const prepared = unwrap(await prepareProtectedStore({ root: aliasedRoot, store: fixture.store }))
      expect(prepared).toEqual(derived)
      expect(unwrap(verifyProtectedStore(prepared))).toBe(true)
    } finally {
      fixture.dispose()
    }
  })

  posixIt('tolerates private SQLite sidecars and rejects widened or unexpected ones', withFixture('create-sidecars', async (fixture) => {
    const valid = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    const wal = valid.database + '-wal'
    const shm = valid.database + '-shm'
    writeFileSync(wal, 'wal-bytes', { mode: 0o600 })
    writeFileSync(shm, 'shm-bytes', { mode: 0o600 })
    const walInode = inodeOf(wal)
    const again = unwrap(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    expect(again).toEqual(valid)
    expect(inodeOf(wal)).toBe(walInode)
    expect(readFileSync(wal, 'utf8')).toBe('wal-bytes')
    expect(unwrap(verifyProtectedStore(valid))).toBe(true)

    chmodSync(wal, 0o640)
    const message = expectFailure(await prepareProtectedStore({ root: fixture.root, store: fixture.store }), 'store-file-unsafe')
    expect(message).toMatch(/SQLite sidecar|0640/)
    expect(modeOf(wal)).toBe(0o640)
    expect(existsSync(valid.lease)).toBe(true)
    chmodSync(wal, 0o600)
    expect(unwrap(verifyProtectedStore(valid))).toBe(true)

    const stray = valid.database + '-journal-extra'
    writeFileSync(stray, 'stray', { mode: 0o600 })
    expectFailure(await prepareProtectedStore({ root: fixture.root, store: fixture.store }), 'store-dir-unsafe')
    expect(existsSync(stray)).toBe(true)
  }))

  it('returns capability-missing for Windows or cross-platform creation without creating paths', withFixture('create-capability', async (fixture) => {
    const windows = process.platform === 'win32'
      ? await prepareProtectedStore({ root: fixture.root, store: fixture.store, platform: 'darwin' })
      : await prepareProtectedStore({ root: fixture.root, store: fixture.store, platform: 'win32' })
    const windowsMessage = expectFailure(windows, 'capability-missing')
    expect(windowsMessage).toMatch(/Windows|NOT_RUN/)
    expect(existsSync(fixture.root)).toBe(false)
    if (process.platform === 'darwin') {
      const crossMessage = expectFailure(await prepareProtectedStore({ root: fixture.root, store: fixture.store, platform: 'linux' }), 'capability-missing')
      expect(crossMessage).toMatch(/linux|cannot be executed or verified|NOT_RUN/)
      expect(existsSync(fixture.root)).toBe(false)
    }
  }))

  it('reports protected-store availability and NOT_RUN limits per platform', () => {
    const host = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'win32'
    const current = platformAvailability().find(entry => entry.feature === 'protected-store')
    expect(current).toBeDefined()
    if (host === 'win32') {
      expect(current!.status).toBe('unavailable')
      expect(current!.reason).toMatch(/Windows|NOT_RUN/)
    } else {
      expect(current!.status).toBe('available')
      expect(current!.verifiedOnHost).toBe(host === 'darwin')
    }
    expect(platformAvailability('win32').find(entry => entry.feature === 'protected-store')).toMatchObject({ status: 'unavailable', verifiedOnHost: false })
    expect(PLATFORM_ERROR_CODES.storeDirUnsafe).toBe('store-dir-unsafe')
    expect(PLATFORM_ERROR_CODES.storeFileUnsafe).toBe('store-file-unsafe')
    expect(PLATFORM_ERROR_CODES.storePathUnsafe).toBe('store-path-unsafe')
  })
})

it('rejects inconsistent protected layout coordinates before looking up or creating any entry', withFixture('coordinates', async fixture => {
  const paths = protectedStorePaths(fixture)
  for (const root of ['', 'relative', fixture.root + '\0', fixture.root + '\n']) {
    expect(() => protectedStorePaths({ ...fixture, root })).toThrow()
    expectFailure(await prepareProtectedStore({ ...fixture, root }), 'store-path-unsafe')
  }
  expect(() => protectedStorePaths({ ...fixture, store: '' as StoreId })).toThrow()
  for (const replacement of [
    { directory: 'relative' }, { directory: paths.directory + '\0' }, { lease: paths.lease + '\n' },
    { identityDirectory: fixture.base }, { directory: join(fixture.root, 'wrong', 'store') },
    { directory: join(fixture.base, 'stores', 'store') }, { directory: join(fixture.root, 'stores', 'other') },
    { database: paths.identityDatabase }, { database: paths.lease }, { lease: paths.installKey },
    { identityDatabase: paths.database }, { installKey: paths.identityDatabase },
  ]) {
    expectFailure(verifyProtectedStore({ ...paths, ...replacement }), 'store-path-unsafe')
  }
  expect(existsSync(fixture.root)).toBe(false)
}))
