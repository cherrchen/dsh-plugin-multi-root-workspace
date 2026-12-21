import { windowsNative } from '../../packages/adapters/src/platform/windows.ts'
import { execFileSync } from 'node:child_process'

/**
 * The volume's 8.3 short name for `path`, resolved by `cmd`'s `%~sI` modifier.
 * `windowsVerbatimArguments` keeps Node from re-quoting the inner quotes —
 * escaped quotes reach `cmd` as `D:\"...\"` and the lookup resolves garbage.
 * `/s` is deliberately absent: it would strip the first and last quote.
 * Returns the path unchanged on volumes where 8.3 generation is off.
 */
export function shortPathName(path: string): string {
  // @types/node's ExecFileSyncOptions omits `windowsVerbatimArguments`, which
  // the runtime does support for execFile/execFileSync.
  const options = {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
  } as const
  return execFileSync('cmd', ['/d', '/c', `for %I in ("${path}") do @echo %~sI`], options).trim()
}

/** SQLite creates WAL/SHM with the process default owner. Use the current user in the isolated test worker. */
export function ensureWindowsUserOwner(): void {
  if (process.platform !== 'win32') return
  const win = windowsNative()
  const tokenOut = Buffer.alloc(8)
  if (!win.a('int OpenProcessToken(intptr, uint, void *)')(-1, 0x88, tokenOut)) {
    throw new Error('cannot open the process token for the Windows private fixture')
  }
  const token = Number(tokenOut.readBigUInt64LE())
  try {
    const owner = Buffer.alloc(1024)
    const user = Buffer.alloc(1024)
    const size = Buffer.alloc(4)
    const get = win.a('int GetTokenInformation(intptr, int, void *, uint, void *)')
    const set = win.a('int SetTokenInformation(intptr, int, void *, uint)')
    const equal = win.a('int EqualSid(intptr, intptr)')
    if (!get(token, 4, owner, owner.length, size) || !get(token, 1, user, user.length, size)) {
      throw new Error('cannot read the Windows token owner for the private fixture')
    }
    if (!equal(Number(owner.readBigUInt64LE()), Number(user.readBigUInt64LE()))) {
      if (!set(token, 4, user, 8)) {
        throw new Error('cannot use the current user as the Windows fixture object owner')
      }
    }
  } finally {
    win.close(token)
  }
}
