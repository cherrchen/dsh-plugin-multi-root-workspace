/** Private, one-shot proof of the original installer before the first Index DDL. */
import { createHmac } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { readInstallKey, preparePrivateEntry, takeExclusiveLayout, type ProtectedStorePaths } from './protected-store.ts'
import { createWindowsPrivateFile, verifyWindowsObject } from './windows.ts'

type Recovery = { initialize: boolean; pristine(): boolean; storeCurrent(): boolean; canInitializeStore(): boolean; current(): boolean; consume(): void }

function fileId(path: string): string {
  const s = lstatSync(path, { bigint: true })
  if (s.isSymbolicLink() || !s.ino || (!s.isDirectory() && (!s.isFile() || s.nlink !== 1n))) throw new Error('unsafe media')
  return [s.dev, s.ino, s.birthtimeNs].join(':')
}

function syncDirectory(root: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** Without the proof only existing, initialized databases may be opened. */
export function installationRecovery(paths: ProtectedStorePaths, operation: string): Result<Recovery> {
  const root = dirname(paths.identityDirectory)
  const path = join(root, '.installation-v1')
  const create = takeExclusiveLayout(paths)
  const windows = process.platform === 'win32'
  const flags = windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK
  try {
    const store = lstatSync(paths.database, { bigint: true })
    const storeCurrent = () => {
      try {
        const now = lstatSync(paths.database, { bigint: true })
        return now.size === store.size && now.ctimeNs === store.ctimeNs && now.ino === store.ino && now.dev === store.dev
      } catch { return false }
    }
    if (!create && !lstatSync(path, { throwIfNoEntry: false })) {
      if (!lstatSync(paths.identityDatabase).size) return fail('identity-missing', 'empty Index has no installation proof')
      if (store.size === 0n) return fail('identity-missing', 'empty Store has no installation proof')
      return ok({ initialize: false, storeCurrent, canInitializeStore: () => false, pristine: () => false, current: () => true, consume() {} })
    }
    if (create) {
      if (windows) {
        const created = createWindowsPrivateFile(path)
        if (!created.ok) return created
      } else {
        closeSync(openSync(path, flags | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600))
      }
    }
    const verified = windows ? verifyWindowsObject(path, false) : preparePrivateEntry(root, path, false)
    if (!verified.ok) return verified
    const media = [root, paths.identityDirectory, paths.directory, paths.identityDatabase, paths.database, paths.installKey, paths.lease, path]
    const identity = () => JSON.stringify([root, operation, ...media.map(fileId)])
    const pinned = identity()
    const seal = (purpose: string) => {
      const key = readInstallKey(paths.installKey)
      if (!key.ok) throw new Error('installation key unavailable')
      try {
        return createHmac('sha256', key.value).update('installation-v1:' + purpose + ':' + pinned).digest()
      } finally { key.value.fill(0) }
    }
    const binding = seal('binding')
    const inspect = () => [paths.identityDatabase, paths.database].map(file => lstatSync(file, { bigint: true }))
    const empty = inspect()
    const initialize = empty.every(s => s.size === 0n)
    const pristine = seal('empty:' + empty.map(s => s.ctimeNs).join(':'))
    const reserved = seal('store:' + store.ctimeNs)
    let version: bigint
    const fd = openSync(path, flags | (create ? constants.O_RDWR : constants.O_RDONLY))
    try {
      const held = fstatSync(fd, { bigint: true })
      if (held.nlink !== 1n || !held.isFile() || fileId(path) !== [held.dev, held.ino, held.birthtimeNs].join(':')) throw new Error('changed proof')
      if (create) {
        if (!initialize || held.size !== 0n || writeSync(fd, Buffer.concat([binding, pristine, reserved])) !== 96) throw new Error('non-pristine media')
        fsyncSync(fd)
        syncDirectory(root)
      } else {
        const data = Buffer.alloc(96)
        if (held.size !== 96n || readSync(fd, data) !== 96 || !data.subarray(0, 32).equals(binding) ||
          (initialize && !data.subarray(32, 64).equals(pristine)) ||
          (store.size === 0n && !data.subarray(64).equals(reserved))) throw new Error('installation mismatch')
      }
      version = fstatSync(fd, { bigint: true }).ctimeNs
      if (!create && version !== held.ctimeNs) throw new Error('changed proof')
    } finally { closeSync(fd) }
    const current = () => {
      try {
        return identity() === pinned && lstatSync(path, { bigint: true }).ctimeNs === version &&
          seal('binding').equals(binding)
      } catch { return false }
    }
    if (!current()) throw new Error('changed layout')
    return ok({ initialize, current, storeCurrent: () => current() && storeCurrent(),
      canInitializeStore: () => store.size === 0n && current() && storeCurrent(), pristine() {
      try {
        return initialize && current() && inspect().every((s, i) => s.size === 0n && s.ctimeNs === empty[i]!.ctimeNs)
      } catch { return false }
    }, consume() {
      if (!current()) throw new Error('changed layout')
      unlinkSync(path)
      syncDirectory(root)
    } })
  } catch {
    return fail('identity-missing', 'the first Index initialization has no matching installation proof')
  }
}
