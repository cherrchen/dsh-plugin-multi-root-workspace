/** Portable protocol and ABI checks only. Native enforcement requires Windows. */
import { expect, it, vi } from 'vitest'
import { assignDenyToken, brokerPipeName } from '../packages/execution/src/internal/windows-broker.ts'
import { runWindowsDenied } from '../packages/execution/src/internal/windows-deny.ts'
import { preflightWindowsDenyRoots } from '../packages/execution/src/internal/windows-deny-preflight.ts'
import { terminateWindowsJobAndWait, type NativeApi, type WindowsNative } from '../packages/execution/src/internal/windows-native.ts'
import { readWindowsPathIdentity } from '../packages/execution/src/internal/windows-path-guard.ts'

function bindings(api: NativeApi): WindowsNative {
  return {
    extendWin32ProcessBindings: (create: Parameters<WindowsNative['extendWin32ProcessBindings']>[0]) =>
      create({ kernel32: {}, advapi32: {}, bind: (_library, name) => api[name] }),
  } as WindowsNative
}

it('refuses zero or excess deny roots before loading a runner', async () => {
  await expect(runWindowsDenied('unused', [], [])).rejects.toThrow(/no deny roots were dropped/)
  await expect(runWindowsDenied('unused', Array<string>(257).fill('root'), [])).rejects.toThrow(/no deny roots were dropped/)
})

it('rejects invalid broker identities before opening a pipe and closes oversized assignments', () => {
  const sid = 'S-1-5-21-42'
  const pipe = brokerPipeName(sid)
  const io = {
    open: vi.fn(() => pipe), write: vi.fn(), available: () => 1025,
    read: vi.fn(), pause: vi.fn(), close: vi.fn(),
  }
  expect(() => assignDenyToken(sid, 1n, 2n, ['invalid'], io)).toThrow(/invalid deny-token assignment request/)
  expect(io.open).not.toHaveBeenCalled()
  expect(() => assignDenyToken(sid, 1n, 2n, ['S-1-4-1-2-3-4-3'], io)).toThrow(/invalid deny-token assignment response/)
  expect(io.write).toHaveBeenCalledWith(pipe, Buffer.from('3|1|2|S-1-4-1-2-3-4-3\n'))
  expect(io.read).not.toHaveBeenCalled()
  expect(io.close).toHaveBeenCalledWith(pipe)
})

it('preserves high identity bits and rejects an extra hard link before ACL mutation', () => {
  const info = (_handle: unknown, output: unknown) => {
    const bytes = output as Buffer
    bytes.writeUInt32LE(2, 40)
    bytes.writeUInt32LE(0xffffffff, 44)
    bytes.writeUInt32LE(1, 48)
    return 1
  }
  expect(readWindowsPathIdentity({ getFileInformationByHandle: info }, 7)).toMatchObject({ fileIndex: 0xffffffff00000001n, links: 2 })
  const close = vi.fn(() => 1)
  const native = bindings({ CreateFileW: () => 7, GetFileInformationByHandle: info, GetFileType: () => 1, CloseHandle: close })
  expect(() => preflightWindowsDenyRoots(native, [process.cwd()])).toThrow(/hardlinked file.*links=2/)
  expect(close).toHaveBeenCalledExactlyOnceWith(7)
})

it('waits for job accounting to reach zero and propagates a failed query', () => {
  let active = 1
  const sleep = vi.fn(() => 0)
  const query = vi.fn((_job: unknown, _level: unknown, buffer: unknown) => {
    if (active < 0) return 0
    ;(buffer as Buffer).writeUInt32LE(active--, 40)
    return 1
  })
  const api = bindings({ TerminateJobObject: () => 1, QueryInformationJobObject: query, Sleep: sleep, GetLastError: () => 5 })
  terminateWindowsJobAndWait(api, {}, 3)
  expect(sleep).toHaveBeenCalledExactlyOnceWith(10)
  expect(query).toHaveBeenCalledTimes(2)
  expect(() => terminateWindowsJobAndWait(api, {}, 3)).toThrow(/QueryInformationJobObject failed .*5/)
})
