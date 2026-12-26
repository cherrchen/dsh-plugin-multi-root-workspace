/** Local Win64 named pipes with process and effective client-token attestation. */
import { Duplex } from 'node:stream'
import type { Socket } from 'node:net'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { windowsNative } from '../platform/windows.ts'
import type { NativeIpc } from './native.ts'

/** Bind a local pipe backend. The outer transport owns the mrw-authority/2 handshake. */
export function windowsIpc(): NativeIpc {
  const win = windowsNative()
  const { k, a } = win
  // This backend belongs to one listener or one outbound connection. Close
  // callbacks must never throw into the event loop or retry a recycled HANDLE.
  let incomplete = false
  const close = (handle: number) => {
    try {
      if (!win.close(handle)) incomplete = true
    } catch { incomplete = true }
  }
  const create = k('intptr CreateNamedPipeW(void *, uint, uint, uint, uint, uint, uint, void *)')
  const connect = k('int ConnectNamedPipe(intptr, void *)')
  const peek = k('int PeekNamedPipe(intptr, void *, uint, void *, void *, void *)')
  const read = k('int ReadFile(intptr, void *, uint, void *, void *)')
  const write = k('int WriteFile(intptr, void *, uint, void *, void *)')
  const mode = k('int SetNamedPipeHandleState(intptr, void *, void *, void *)')
  const clientPid = k('int GetNamedPipeClientProcessId(intptr, void *)')
  const serverPid = k('int GetNamedPipeServerProcessId(intptr, void *)')
  const openProcess = k('intptr OpenProcess(uint, int, uint)')
  const times = k('int GetProcessTimes(intptr, void *, void *, void *, void *)')
  const wait = k('uint WaitForSingleObject(intptr, uint)')
  const impersonate = a('int ImpersonateNamedPipeClient(intptr)')
  const revert = a('int RevertToSelf()')
  const threadToken = a('int OpenThreadToken(intptr, uint, int, void *)')
  const handles = new Map<number, { handle: number; server: boolean; endpoint?: string; since?: number }>()
  let sequence = 0
  function instance(handle: number, pid: number) {
    const created = Buffer.alloc(8)
    if (!times(handle, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)) || wait(handle, 0) !== 258) {
      throw new Error('unverified Windows process lifetime')
    }
    return sha256Hex(JSON.stringify(['mrw-authority/2', 'win32', win.sid, pid, created.toString('hex')]))
  }
  function checkClient(h: number) {
    if (!impersonate(h)) throw new Error('cannot verify client token')
    const out = Buffer.alloc(8)
    try {
      if (!threadToken(-2, 8, 1, out)) throw new Error('cannot open effective token')
    } finally { if (!revert()) process.abort() }
    const token = Number(out.readBigUInt64LE())
    try {
      if (win.tokenSid(token) !== win.sid) throw new Error('unexpected client user')
    } finally { close(token) }
  }
  function listener(endpoint: string, first: boolean) {
    const h = win.descriptor(false, sa => create(Buffer.from(endpoint + '\0', 'utf16le'),
      3 | (first ? 0x80000 : 0), 1 | 8, 255, 1048576, 1048576, 0, sa))
    if (!h || h === -1) throw new Error('cannot create Windows pipe')
    return h
  }
  function send(h: number, bytes: Buffer): boolean {
    const count = Buffer.alloc(4)
    return !!write(h, bytes, bytes.length, count, null) && count.readUInt32LE() === bytes.length
  }
  return {
    open: () => ++sequence,
    listen(fd, endpoint) {
      handles.set(fd, { handle: listener(endpoint, true), server: true, endpoint })
      return true
    },
    accept(fd) {
      const current = handles.get(fd)!
      const h = current.handle
      if (current.since === undefined) {
        const status = connect(h, null) ? 0 : win.error()
        if (status !== 535 && status !== 0 && status !== 232) return undefined
        current.since = performance.now()
      }
      const count = Buffer.alloc(4)
      const alive = peek(h, null, 0, null, count, null)
      if (alive && !count.readUInt32LE() && performance.now() - current.since < 5000) return undefined
      const endpoint = current.endpoint!
      handles.set(fd, { handle: listener(endpoint, false), server: true, endpoint })
      // One fixed transport preamble establishes the effective client token.
      // No protocol frames are accepted before both kernel checks complete.
      const byte = Buffer.alloc(1)
      if (!alive || !read(h, byte, 1, count, null) || count.readUInt32LE() !== 1 || byte[0] !== 2) {
        close(h)
        return undefined
      }
      const id = ++sequence
      handles.set(id, { handle: h, server: true })
      return id
    },
    connect(fd, endpoint) {
      const h = win.create(Buffer.from(endpoint + '\0', 'utf16le'), 0xc0000000, 0, null, 3, 0x110000, 0)
      if (!h || h === -1) return false
      handles.set(fd, { handle: h, server: false })
      return !!mode(h, Buffer.from([1, 0, 0, 0]), null, null)
    },
    attest(fd) {
      const { handle, server } = handles.get(fd)!
      const pidBytes = Buffer.alloc(4)
      if (!(server ? clientPid : serverPid)(handle, pidBytes)) throw new Error('pipe process unavailable')
      const pid = pidBytes.readUInt32LE()
      const processHandle = openProcess(0x101000, 0, pid)
      if (!processHandle) throw new Error('cannot pin process')
      try {
        if (win.user(processHandle) !== win.sid) throw new Error('unexpected pipe user')
        const processInstance = instance(processHandle, pid)
        if (server) checkClient(handle)
        else if (!send(handle, Buffer.from([2]))) throw new Error('pipe preamble failed')
        return { pid, uid: -1, processInstance, release() { close(processHandle) } }
      } catch (error) { close(processHandle); throw error }
    },
    wrap(fd) {
      const { handle } = handles.get(fd)!
      const stream = new Duplex({
        read() {},
        write(chunk: Buffer, _encoding, done) {
          done(send(handle, chunk) ? null : new Error('incomplete pipe write'))
        },
        destroy(err, done) {
          clearInterval(timer)
          close(handle)
          done(err)
        },
      })
      const timer = setInterval(() => {
        const count = Buffer.alloc(4)
        if (!peek(handle, null, 0, null, count, null)) { stream.destroy(); return }
        const size = Math.min(count.readUInt32LE(), 65536)
        if (!size || stream.readableLength > 1048576) return
        const data = Buffer.alloc(size)
        if (!read(handle, data, size, count, null)) { stream.destroy(); return }
        stream.push(data.subarray(0, count.readUInt32LE()))
      }, 5)
      handles.delete(fd)
      return stream as unknown as Socket
    },
    selfProcessInstance: () => instance(-1, process.pid),
    assertCleanup() {
      if (incomplete) throw new Error('Windows IPC handle cleanup incomplete')
    },
    closeFd(fd) {
      const current = handles.get(fd)
      if (current) close(current.handle)
      handles.delete(fd)
    },
  }
}
