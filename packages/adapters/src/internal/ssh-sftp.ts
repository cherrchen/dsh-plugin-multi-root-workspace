/**
 * Minimal strict SFTP v3 client over a spawned `ssh -s <dest> sftp` stdio
 * channel. Only bounded frames and the operations required by the S6-5 remote
 * feature ports are implemented.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/internal/ssh-sftp
 */

import { createHash } from 'node:crypto'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { fail, ok, type Budget, type Hash, type Result, type U64 } from '@dsh-plugin-multi-root-workspace/application/ports'

export const SSH_FXP = {
  INIT: 1,
  VERSION: 2,
  OPEN: 3,
  CLOSE: 4,
  READ: 5,
  WRITE: 6,
  LSTAT: 7,
  FSTAT: 8,
  OPENDIR: 11,
  READDIR: 12,
  REMOVE: 13,
  MKDIR: 14,
  RMDIR: 15,
  REALPATH: 16,
  STAT: 17,
  RENAME: 18,
  STATUS: 101,
  HANDLE: 102,
  DATA: 103,
  NAME: 104,
  ATTRS: 105,
  EXTENDED: 200,
  EXTENDED_REPLY: 201,
} as const

export const SFTP_OPEN_FLAGS = {
  READ: 0x01,
  WRITE: 0x02,
  CREAT: 0x08,
  TRUNC: 0x10,
  EXCL: 0x20,
} as const

export const SSH_FX = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  NO_CONNECTION: 6,
  CONNECTION_LOST: 7,
  OP_UNSUPPORTED: 8,
} as const

const MAX_FRAME = 256 * 1024
const MAX_PENDING = 8
const MAX_HANDLE_BYTES = 256
const MAX_NAME_BYTES = 4096
const MAX_DIR_ENTRIES = 50_000
const STREAM_BLOCK = 128 * 1024
const HARDLink_EXTENSION = 'hardlink@openssh.com'
const POSIX_RENAME_EXTENSION = 'posix-rename@openssh.com'
const FSYNC_EXTENSION = 'fsync@openssh.com'

export class SftpFailure extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SftpFailure'
    this.code = code
  }
}

export type SftpVersion = Readonly<{
  version: number
  extensions: Readonly<Record<string, string>>
}>

export type SftpAttrs = Readonly<{
  flags: number
  size?: number
  sizeText?: string
  uid?: number
  gid?: number
  permissions?: number
  atime?: number
  mtime?: number
}>

export type SftpNameEntry = Readonly<{
  name: string
  attrs: SftpAttrs
}>

export type SftpListEntry = Readonly<{
  name: string
  dir: boolean
}>

function be32(value: number): Buffer {
  const buffer = Buffer.allocUnsafe(4)
  buffer.writeUInt32BE(value >>> 0, 0)
  return buffer
}

function be64(value: number | bigint): Buffer {
  const buffer = Buffer.allocUnsafe(8)
  buffer.writeBigUInt64BE(typeof value === 'bigint' ? value : BigInt(value), 0)
  return buffer
}

function sfString(value: string | Uint8Array): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value)
  return Buffer.concat([be32(bytes.length), bytes])
}

function encodeAttrs(attrs: { readonly permissions?: number; readonly size?: number } = {}): Buffer {
  let flags = 0
  const parts: Buffer[] = []
  if (attrs.size !== undefined) {
    flags |= 1
    parts.push(be64(attrs.size))
  }
  if (attrs.permissions !== undefined) {
    flags |= 4
    parts.push(be32(attrs.permissions))
  }
  return Buffer.concat([be32(flags), ...parts])
}

function readString(body: Buffer, offset: number, maxLength: number): { readonly value: Buffer; readonly next: number } {
  if (offset + 4 > body.length) throw new SftpFailure('protocol-error', 'an SFTP reply string is truncated')
  const length = body.readUInt32BE(offset)
  if (length > maxLength || offset + 4 + length > body.length) {
    throw new SftpFailure('protocol-error', 'an SFTP reply string is out of bounds')
  }
  return { value: body.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length }
}

function decodeUtf8Strict(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new SftpFailure('invalid-content', 'an SFTP name is not valid UTF-8')
  }
}

function parseAttrs(body: Buffer, start: number): { readonly attrs: SftpAttrs; readonly next: number } {
  let offset = start
  if (offset + 4 > body.length) throw new SftpFailure('protocol-error', 'SFTP attrs are truncated')
  const flags = body.readUInt32BE(offset)
  offset += 4
  const attrs: {
    flags: number
    size?: number
    sizeText?: string
    uid?: number
    gid?: number
    permissions?: number
    atime?: number
    mtime?: number
  } = { flags }
  if ((flags & 1) !== 0) {
    if (offset + 8 > body.length) throw new SftpFailure('protocol-error', 'SFTP attrs size is truncated')
    const size = body.readBigUInt64BE(offset)
    offset += 8
    attrs.sizeText = size.toString()
    if (size <= BigInt(Number.MAX_SAFE_INTEGER)) attrs.size = Number(size)
  }
  if ((flags & 2) !== 0) {
    if (offset + 8 > body.length) throw new SftpFailure('protocol-error', 'SFTP attrs owner is truncated')
    attrs.uid = body.readUInt32BE(offset)
    attrs.gid = body.readUInt32BE(offset + 4)
    offset += 8
  }
  if ((flags & 4) !== 0) {
    if (offset + 4 > body.length) throw new SftpFailure('protocol-error', 'SFTP attrs permissions are truncated')
    attrs.permissions = body.readUInt32BE(offset)
    offset += 4
  }
  if ((flags & 8) !== 0) {
    if (offset + 8 > body.length) throw new SftpFailure('protocol-error', 'SFTP attrs times are truncated')
    attrs.atime = body.readUInt32BE(offset)
    attrs.mtime = body.readUInt32BE(offset + 4)
    offset += 8
  }
  if ((flags & 0x80000000) !== 0) {
    if (offset + 4 > body.length) throw new SftpFailure('protocol-error', 'SFTP attrs extensions are truncated')
    const count = body.readUInt32BE(offset)
    offset += 4
    if (count > 1024) throw new SftpFailure('protocol-error', 'SFTP attrs declare too many extensions')
    for (let index = 0; index < count; index += 1) {
      const type = readString(body, offset, 1024)
      offset = type.next
      const data = readString(body, offset, 4096)
      offset = data.next
    }
  }
  return { attrs, next: offset }
}

function attrsKind(attrs: SftpAttrs): number {
  return (attrs.permissions ?? 0) & 0o170000
}

export function attrsIsDirectory(attrs: SftpAttrs): boolean {
  return attrsKind(attrs) === 0o040000
}

export function attrsIsRegularFile(attrs: SftpAttrs): boolean {
  return attrsKind(attrs) === 0o100000
}

export function attrsIsSymlink(attrs: SftpAttrs): boolean {
  return attrsKind(attrs) === 0o120000
}

export function mapSftpStatus(status: number): string {
  switch (status) {
    case SSH_FX.NO_SUCH_FILE: return 'not-found'
    case SSH_FX.PERMISSION_DENIED: return 'permission-denied'
    case SSH_FX.NO_CONNECTION:
    case SSH_FX.CONNECTION_LOST: return 'connection-lost'
    case SSH_FX.OP_UNSUPPORTED: return 'capability-unsupported'
    case SSH_FX.BAD_MESSAGE: return 'protocol-error'
    case SSH_FX.FAILURE: return 'io-error'
    default: return 'io-error'
  }
}

function statusFailure(code: number): SftpFailure {
  const mapped = mapSftpStatus(code)
  return new SftpFailure(mapped, `the SFTP server refused the request (${mapped})`)
}

interface PendingRequest {
  readonly resolve: (reply: { readonly type: number; readonly body: Buffer }) => void
  readonly reject: (error: SftpFailure) => void
  signal?: AbortSignal
  onAbort?: () => void
  timer?: ReturnType<typeof setTimeout>
}

export type SftpReply = Readonly<{ type: number; body: Buffer }>

export class SftpSession {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, PendingRequest>()
  private buffer = Buffer.alloc(0)
  private nextId = 1
  private stateVersion: SftpVersion | undefined
  private readonly versionWaiters: Array<{ resolve: (version: SftpVersion) => void; reject: (error: SftpFailure) => void }> = []
  private alive = true
  private readonly onLoss: (error: SftpFailure) => void
  private initSent = false

  constructor(child: ChildProcessWithoutNullStreams, onLoss: (error: SftpFailure) => void = () => {}) {
    this.child = child
    this.onLoss = onLoss
    this.child.stdout.on('data', (chunk: Buffer) => this.feed(chunk))
    this.child.stderr.resume()
    this.child.stdout.on('end', () => this.lose(new SftpFailure('connection-lost', 'the SFTP channel closed')))
    this.child.on('error', () => this.lose(new SftpFailure('connection-failed', 'the SSH process failed')))
    this.child.on('close', () => this.lose(new SftpFailure('connection-lost', 'the SSH process exited')))
    this.child.stdin.on('error', () => this.lose(new SftpFailure('connection-lost', 'the SFTP channel write failed')))
  }

  get version(): SftpVersion | undefined {
    return this.stateVersion
  }

  get isAlive(): boolean {
    return this.alive
  }

  advertised(name: string): boolean {
    return this.stateVersion !== undefined && Object.prototype.hasOwnProperty.call(this.stateVersion.extensions, name)
  }

  hasHardlink(): boolean {
    return this.advertised(HARDLink_EXTENSION)
  }

  hasPosixRename(): boolean {
    return this.advertised(POSIX_RENAME_EXTENSION)
  }

  hasFsync(): boolean {
    return this.advertised(FSYNC_EXTENSION)
  }

  private feed(chunk: Buffer): void {
    if (!this.alive) return
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0)
      if (length < 1 || length > MAX_FRAME) {
        this.lose(new SftpFailure('protocol-error', 'an SFTP frame length is out of bounds'))
        return
      }
      if (this.buffer.length < 4 + length) return
      const message = this.buffer.subarray(4, 4 + length)
      this.buffer = this.buffer.subarray(4 + length)
      const type = message.readUInt8(0)
      if (type === SSH_FXP.VERSION) {
        this.handleVersion(message)
        continue
      }
      if (message.length < 5) {
        this.lose(new SftpFailure('protocol-error', 'an SFTP reply frame is truncated'))
        return
      }
      const id = message.readUInt32BE(1)
      const entry = this.pending.get(id)
      if (entry === undefined) continue
      if (!this.wellFormedReply(type, message.subarray(5))) {
        this.lose(new SftpFailure('protocol-error', 'an SFTP reply is malformed'))
        return
      }
      this.pending.delete(id)
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      if (entry.signal !== undefined && entry.onAbort !== undefined) {
        entry.signal.removeEventListener('abort', entry.onAbort)
      }
      entry.resolve({ type, body: message.subarray(5) })
    }
  }

  private handleVersion(message: Buffer): void {
    if (this.stateVersion !== undefined) {
      this.lose(new SftpFailure('protocol-error', 'a duplicate SFTP VERSION frame arrived'))
      return
    }
    if (message.length < 5) {
      this.lose(new SftpFailure('protocol-error', 'the SFTP VERSION frame is truncated'))
      return
    }
    const version = message.readUInt32BE(1)
    if (version !== 3) {
      this.lose(new SftpFailure('protocol-error', 'the SFTP server version is not 3'))
      return
    }
    const extensions: Record<string, string> = {}
    let offset = 5
    try {
      while (offset < message.length) {
        const name = readString(message, offset, 256)
        offset = name.next
        const data = readString(message, offset, 1024)
        offset = data.next
        const key = decodeUtf8Strict(name.value)
        if (Object.prototype.hasOwnProperty.call(extensions, key)) {
          throw new SftpFailure('protocol-error', 'a duplicate SFTP extension was advertised')
        }
        extensions[key] = decodeUtf8Strict(data.value)
      }
    } catch {
      this.lose(new SftpFailure('protocol-error', 'the SFTP VERSION frame is malformed'))
      return
    }
    if (offset !== message.length) {
      this.lose(new SftpFailure('protocol-error', 'the SFTP VERSION frame has trailing bytes'))
      return
    }
    const negotiated: SftpVersion = { version, extensions }
    this.stateVersion = negotiated
    for (const waiter of this.versionWaiters.splice(0)) waiter.resolve(negotiated)
  }

  private wellFormedReply(type: number, body: Buffer): boolean {
    try {
      switch (type) {
        case SSH_FXP.STATUS: {
          if (body.length < 4) return false
          const message = readString(body, 4, 4096)
          readString(body, message.next, 4096)
          return true
        }
        case SSH_FXP.HANDLE:
        case SSH_FXP.DATA:
        case SSH_FXP.EXTENDED_REPLY: {
          if (body.length < 4) return false
          const length = body.readUInt32BE(0)
          return 4 + length === body.length
        }
        case SSH_FXP.NAME: {
          if (body.length < 4) return false
          const count = body.readUInt32BE(0)
          if (count > MAX_DIR_ENTRIES) return false
          let offset = 4
          for (let index = 0; index < count; index += 1) {
            const name = readString(body, offset, MAX_NAME_BYTES)
            offset = name.next
            const longname = readString(body, offset, 16 * 1024)
            offset = longname.next
            const attrs = parseAttrs(body, offset)
            offset = attrs.next
          }
          return offset === body.length
        }
        case SSH_FXP.ATTRS: {
          const attrs = parseAttrs(body, 0)
          return attrs.next === body.length
        }
        default:
          return false
      }
    } catch {
      return false
    }
  }

  private lose(error: SftpFailure): void {
    if (!this.alive) return
    this.alive = false
    for (const entry of this.pending.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      if (entry.signal !== undefined && entry.onAbort !== undefined) {
        entry.signal.removeEventListener('abort', entry.onAbort)
      }
      entry.reject(error)
    }
    this.pending.clear()
    for (const waiter of this.versionWaiters.splice(0)) waiter.reject(error)
    try {
      this.child.stdin.destroy()
      this.child.stdout.destroy()
      this.child.stderr.destroy()
      this.child.kill()
    } catch {
      // Already gone.
    }
    this.onLoss(error)
  }

  dispose(): void {
    this.lose(new SftpFailure('connection-lost', 'the SFTP channel was disposed'))
  }

  private writeFrame(type: number, id: number | undefined, parts: readonly Buffer[]): void {
    if (!this.alive) throw new SftpFailure('connection-lost', 'the SFTP channel is not open')
    const header = id === undefined ? Buffer.from([type]) : Buffer.concat([Buffer.from([type]), be32(id)])
    const body = Buffer.concat([header, ...parts])
    if (body.length > MAX_FRAME) throw new SftpFailure('resource-budget', 'an SFTP request exceeds the frame ceiling')
    try {
      this.child.stdin.write(Buffer.concat([be32(body.length), body]))
    } catch {
      this.lose(new SftpFailure('connection-lost', 'the SFTP channel write failed'))
      throw new SftpFailure('connection-lost', 'the SFTP channel write failed')
    }
  }

  private request(
    type: number,
    parts: readonly Buffer[],
    options: { readonly allowEof?: boolean; readonly signal?: AbortSignal; readonly deadlineMonoMs?: number } = {},
  ): Promise<SftpReply> {
    if (!this.alive) return Promise.reject(new SftpFailure('connection-lost', 'the SFTP channel is not open'))
    if (options.signal?.aborted === true) return Promise.reject(new SftpFailure('cancelled', 'the SFTP request was cancelled'))
    if (this.pending.size >= MAX_PENDING) return Promise.reject(new SftpFailure('resource-budget', 'too many SFTP requests are in flight'))
    const id = this.nextId++
    return new Promise<SftpReply>((resolvePromise, rejectPromise) => {
      const entry: PendingRequest = { resolve: resolvePromise, reject: rejectPromise }
      if (options.signal !== undefined) {
        const onAbort = (): void => {
          const pending = this.pending.get(id)
          if (pending === undefined) return
          this.pending.delete(id)
          if (pending.timer !== undefined) clearTimeout(pending.timer)
          rejectPromise(new SftpFailure('cancelled', 'the SFTP request was cancelled'))
        }
        entry.signal = options.signal
        entry.onAbort = onAbort
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      if (options.deadlineMonoMs !== undefined) {
        const remaining = options.deadlineMonoMs - performance.now()
        if (remaining <= 0) {
          rejectPromise(new SftpFailure('timeout', 'the SFTP request deadline elapsed'))
          return
        }
        const timer = setTimeout(() => {
          const pending = this.pending.get(id)
          if (pending === undefined) return
          this.pending.delete(id)
          rejectPromise(new SftpFailure('timeout', 'the SFTP request deadline elapsed'))
        }, remaining)
        timer.unref?.()
        entry.timer = timer
      }
      this.pending.set(id, entry)
      try {
        this.writeFrame(type, id, parts)
      } catch (error) {
        this.pending.delete(id)
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        rejectPromise(error instanceof SftpFailure ? error : new SftpFailure('connection-lost', 'the SFTP channel write failed'))
      }
    })
  }

  private async handleReply(promise: Promise<SftpReply>, allowed: number | readonly number[]): Promise<Buffer> {
    const reply = await promise
    const allowedTypes = typeof allowed === 'number' ? [allowed] : allowed
    if (!allowedTypes.includes(reply.type)) {
      throw new SftpFailure('protocol-error', 'an SFTP request returned an unexpected reply type')
    }
    return reply.body
  }

  private parseHandle(body: Buffer): Buffer {
    const handle = readString(body, 0, MAX_HANDLE_BYTES)
    if (handle.value.length === 0 || handle.next !== body.length) {
      throw new SftpFailure('protocol-error', 'the SFTP handle reply is malformed')
    }
    return Buffer.from(handle.value)
  }

  async init(signal?: AbortSignal): Promise<SftpVersion> {
    if (this.stateVersion !== undefined) return this.stateVersion
    if (!this.alive) throw new SftpFailure('connection-lost', 'the SFTP channel is not open')
    if (signal?.aborted === true) throw new SftpFailure('cancelled', 'the SFTP init was cancelled')
    if (!this.initSent) {
      this.initSent = true
      this.writeFrame(SSH_FXP.INIT, undefined, [be32(3)])
    }
    return await new Promise<SftpVersion>((resolvePromise, rejectPromise) => {
      if (this.stateVersion !== undefined) {
        resolvePromise(this.stateVersion)
        return
      }
      const waiter = { resolve: resolvePromise, reject: rejectPromise }
      this.versionWaiters.push(waiter)
      if (signal !== undefined) {
        const onAbort = (): void => {
          const index = this.versionWaiters.indexOf(waiter)
          if (index >= 0) this.versionWaiters.splice(index, 1)
          rejectPromise(new SftpFailure('cancelled', 'the SFTP init was cancelled'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  async realpath(path: string, budget?: Budget): Promise<string> {
    const reply = await this.request(SSH_FXP.REALPATH, [sfString(path)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.NAME) throw new SftpFailure('protocol-error', 'REALPATH returned an unexpected reply')
    if (reply.body.length < 4) throw new SftpFailure('protocol-error', 'REALPATH reply is truncated')
    const count = reply.body.readUInt32BE(0)
    if (count < 1 || count > MAX_DIR_ENTRIES) throw new SftpFailure('protocol-error', 'REALPATH returned an invalid name count')
    const first = readString(reply.body, 4, MAX_NAME_BYTES)
    const name = decodeUtf8Strict(first.value)
    return name
  }

  async lstat(path: string, budget?: Budget): Promise<SftpAttrs> {
    const reply = await this.request(SSH_FXP.LSTAT, [sfString(path)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.ATTRS) throw new SftpFailure('protocol-error', 'LSTAT returned an unexpected reply')
    return parseAttrs(reply.body, 0).attrs
  }

  async stat(path: string, budget?: Budget): Promise<SftpAttrs> {
    const reply = await this.request(SSH_FXP.STAT, [sfString(path)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.ATTRS) throw new SftpFailure('protocol-error', 'STAT returned an unexpected reply')
    return parseAttrs(reply.body, 0).attrs
  }

  async fstat(handle: Buffer, budget?: Budget): Promise<SftpAttrs> {
    const reply = await this.request(SSH_FXP.FSTAT, [sfString(handle)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.ATTRS) throw new SftpFailure('protocol-error', 'FSTAT returned an unexpected reply')
    return parseAttrs(reply.body, 0).attrs
  }

  async open(path: string, pflags: number, permissions?: number, budget?: Budget): Promise<Buffer> {
    const attrs = permissions === undefined ? encodeAttrs() : encodeAttrs({ permissions })
    const reply = await this.request(SSH_FXP.OPEN, [sfString(path), be32(pflags), attrs], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.HANDLE) throw new SftpFailure('protocol-error', 'OPEN returned an unexpected reply')
    return this.parseHandle(reply.body)
  }

  async closeHandle(handle: Buffer, budget?: Budget): Promise<void> {
    const reply = await this.request(SSH_FXP.CLOSE, [sfString(handle)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.STATUS) throw new SftpFailure('protocol-error', 'CLOSE returned an unexpected reply')
    const code = reply.body.readUInt32BE(0)
    if (code !== SSH_FX.OK) throw statusFailure(code)
  }

  async read(handle: Buffer, offset: number | bigint, length: number, budget?: Budget): Promise<Uint8Array | undefined> {
    if (!Number.isSafeInteger(length) || length < 1 || length > STREAM_BLOCK) {
      throw new SftpFailure('resource-budget', 'the SFTP read length is out of bounds')
    }
    const reply = await this.request(SSH_FXP.READ, [sfString(handle), be64(offset), be32(length)], {
      ...this.requestOptions(budget),
      allowEof: true,
    })
    if (reply.type === SSH_FXP.STATUS) {
      const code = reply.body.readUInt32BE(0)
      if (code === SSH_FX.EOF) return undefined
      throw statusFailure(code)
    }
    if (reply.type !== SSH_FXP.DATA) throw new SftpFailure('protocol-error', 'READ returned an unexpected reply')
    const data = readString(reply.body, 0, length)
    if (data.next !== reply.body.length) throw new SftpFailure('protocol-error', 'READ reply has trailing bytes')
    return new Uint8Array(data.value)
  }

  async write(handle: Buffer, offset: number | bigint, data: Uint8Array, budget?: Budget): Promise<void> {
    const reply = await this.request(SSH_FXP.WRITE, [sfString(handle), be64(offset), sfString(data)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.STATUS) throw new SftpFailure('protocol-error', 'WRITE returned an unexpected reply')
    const code = reply.body.readUInt32BE(0)
    if (code !== SSH_FX.OK) throw statusFailure(code)
  }

  async opendir(path: string, budget?: Budget): Promise<Buffer> {
    const reply = await this.request(SSH_FXP.OPENDIR, [sfString(path)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.HANDLE) throw new SftpFailure('protocol-error', 'OPENDIR returned an unexpected reply')
    return this.parseHandle(reply.body)
  }

  async readdir(handle: Buffer, budget?: Budget): Promise<readonly SftpNameEntry[] | undefined> {
    const reply = await this.request(SSH_FXP.READDIR, [sfString(handle)], {
      ...this.requestOptions(budget),
      allowEof: true,
    })
    if (reply.type === SSH_FXP.STATUS) {
      const code = reply.body.readUInt32BE(0)
      if (code === SSH_FX.EOF) return undefined
      throw statusFailure(code)
    }
    if (reply.type !== SSH_FXP.NAME) throw new SftpFailure('protocol-error', 'READDIR returned an unexpected reply')
    if (reply.body.length < 4) throw new SftpFailure('protocol-error', 'READDIR reply is truncated')
    const count = reply.body.readUInt32BE(0)
    if (count > MAX_DIR_ENTRIES) throw new SftpFailure('resource-budget', 'READDIR returned too many entries')
    const entries: SftpNameEntry[] = []
    let offset = 4
    for (let index = 0; index < count; index += 1) {
      const name = readString(reply.body, offset, MAX_NAME_BYTES)
      offset = name.next
      const longname = readString(reply.body, offset, 16 * 1024)
      offset = longname.next
      const attrs = parseAttrs(reply.body, offset)
      offset = attrs.next
      entries.push({ name: decodeUtf8Strict(name.value), attrs: attrs.attrs })
    }
    if (offset !== reply.body.length) throw new SftpFailure('protocol-error', 'READDIR reply has trailing bytes')
    return entries
  }

  async remove(path: string, budget?: Budget): Promise<void> {
    const reply = await this.request(SSH_FXP.REMOVE, [sfString(path)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.STATUS) throw new SftpFailure('protocol-error', 'REMOVE returned an unexpected reply')
    const code = reply.body.readUInt32BE(0)
    if (code !== SSH_FX.OK) throw statusFailure(code)
  }

  async mkdir(path: string, permissions?: number, budget?: Budget): Promise<void> {
    const attrs = permissions === undefined ? encodeAttrs() : encodeAttrs({ permissions })
    const reply = await this.request(SSH_FXP.MKDIR, [sfString(path), attrs], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.STATUS) throw new SftpFailure('protocol-error', 'MKDIR returned an unexpected reply')
    const code = reply.body.readUInt32BE(0)
    if (code !== SSH_FX.OK) throw statusFailure(code)
  }

  async rename(oldPath: string, newPath: string, budget?: Budget): Promise<void> {
    if (this.hasPosixRename()) {
      await this.extended(POSIX_RENAME_EXTENSION, [sfString(oldPath), sfString(newPath)], budget)
      return
    }
    const reply = await this.request(SSH_FXP.RENAME, [sfString(oldPath), sfString(newPath)], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.STATUS) throw new SftpFailure('protocol-error', 'RENAME returned an unexpected reply')
    const code = reply.body.readUInt32BE(0)
    if (code !== SSH_FX.OK) throw statusFailure(code)
  }

  async extended(name: string, parts: readonly Buffer[], budget?: Budget): Promise<Buffer> {
    const reply = await this.request(SSH_FXP.EXTENDED, [sfString(name), ...parts], this.requestOptions(budget))
    this.throwIfStatus(reply)
    if (reply.type !== SSH_FXP.STATUS && reply.type !== SSH_FXP.EXTENDED_REPLY) {
      throw new SftpFailure('protocol-error', 'EXTENDED returned an unexpected reply')
    }
    if (reply.type === SSH_FXP.STATUS) {
      const code = reply.body.readUInt32BE(0)
      if (code !== SSH_FX.OK) throw statusFailure(code)
      return Buffer.alloc(0)
    }
    return reply.body
  }

  async hardlink(oldPath: string, newPath: string, budget?: Budget): Promise<void> {
    if (!this.hasHardlink()) throw new SftpFailure('capability-unsupported', 'the SFTP server does not advertise hardlink@openssh.com')
    await this.extended(HARDLink_EXTENSION, [sfString(oldPath), sfString(newPath)], budget)
  }

  async fsync(handle: Buffer, budget?: Budget): Promise<void> {
    if (!this.hasFsync()) throw new SftpFailure('capability-unsupported', 'the SFTP server does not advertise fsync@openssh.com')
    await this.extended(FSYNC_EXTENSION, [sfString(handle)], budget)
  }

  private requestOptions(budget?: Budget): { readonly signal?: AbortSignal; readonly deadlineMonoMs?: number } {
    if (budget === undefined) return {}
    return {
      ...(budget.signal === undefined ? {} : { signal: budget.signal }),
      deadlineMonoMs: budget.deadlineMonoMs,
    }
  }

  private throwIfStatus(reply: SftpReply): void {
    if (reply.type === SSH_FXP.STATUS) {
      const code = reply.body.readUInt32BE(0)
      if (code !== SSH_FX.OK) throw statusFailure(code)
    }
  }

  /** Bounded directory listing; rejects invalid/duplicate names and refuses to truncate. */
  async listBound(path: string, maxEntries = 5000, budget?: Budget): Promise<readonly SftpListEntry[]> {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100_000) {
      throw new SftpFailure('invalid-input', 'the listing entry ceiling is invalid')
    }
    const dirHandle = await this.opendir(path, budget)
    const entries: SftpListEntry[] = []
    const seen = new Set<string>()
    try {
      for (;;) {
        const batch = await this.readdir(dirHandle, budget)
        if (batch === undefined) break
        if (batch.length === 0) throw new SftpFailure('protocol-error', 'READDIR returned an empty non-EOF reply')
        for (const entry of batch) {
          if (entry.name === '.' || entry.name === '..') continue
          // eslint-disable-next-line no-control-regex
          if (entry.name.length === 0 || entry.name.includes('/') || entry.name.includes('\0') || /[\u0000-\u001f\u007f]/u.test(entry.name)) {
            throw new SftpFailure('invalid-content', 'an SFTP listing name is invalid')
          }
          if (seen.has(entry.name)) throw new SftpFailure('invalid-content', 'an SFTP listing contains a duplicate name')
          if (entries.length >= maxEntries) {
            throw new SftpFailure('resource-budget', 'the SFTP listing exceeds its entry ceiling')
          }
          seen.add(entry.name)
          entries.push({ name: entry.name, dir: attrsIsDirectory(entry.attrs) })
        }
      }
      return entries
    } finally {
      await this.closeHandle(dirHandle).catch(() => {})
    }
  }

  async openReadStream(
    this: SftpReader,
    path: string,
    maxBytes: number,
    offset = 0,
    limit?: number,
    budget?: Budget,
  ): Promise<SftpReadStreamImpl> {
    if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || path.includes('\n') || path.includes('\r')) {
      throw new SftpFailure('invalid-input', 'the SFTP read path is invalid')
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new SftpFailure('invalid-input', 'the SFTP read byte ceiling is invalid')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > maxBytes) {
      throw new SftpFailure('resource-budget', 'the SFTP read offset is out of bounds')
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new SftpFailure('invalid-input', 'the SFTP read limit is invalid')
    }
    const windowEnd = Math.min(maxBytes, limit === undefined ? maxBytes : offset + limit)
    if (offset > windowEnd) throw new SftpFailure('resource-budget', 'the SFTP read window is out of bounds')
    const before = await this.lstat(path, budget)
    if (attrsIsSymlink(before)) throw new SftpFailure('invalid-content', 'symlink reads are not allowed')
    if (before.permissions !== undefined && !attrsIsRegularFile(before)) {
      throw new SftpFailure('not-a-file', 'the SFTP read target is not a regular file')
    }
    const handle = await this.open(path, SFTP_OPEN_FLAGS.READ, undefined, budget)
    let openedAttrs: SftpAttrs
    try {
      openedAttrs = await this.fstat(handle, budget)
    } catch (error) {
      await this.closeHandle(handle).catch(() => {})
      throw error
    }
    if (openedAttrs.permissions !== undefined && !attrsIsRegularFile(openedAttrs)) {
      await this.closeHandle(handle).catch(() => {})
      throw new SftpFailure('not-a-file', 'the SFTP read target is not a regular file')
    }
    if (openedAttrs.size !== undefined && openedAttrs.size > maxBytes) {
      await this.closeHandle(handle).catch(() => {})
      throw new SftpFailure('file-too-large', 'the SFTP file exceeds the read byte ceiling')
    }
    return new SftpReadStreamImpl(this, handle, maxBytes, offset, windowEnd, openedAttrs.size)
  }
}

type SftpReader = Pick<SftpSession, 'read' | 'open' | 'fstat' | 'closeHandle' | 'lstat'>
export type BoundSftpSession = SftpReader & Pick<SftpSession,
  'realpath' | 'listBound' | 'openReadStream' | 'write' | 'remove' | 'hardlink' | 'fsync' | 'hasHardlink' | 'hasFsync' | 'dispose'
>

export interface SftpReadStream {
  pull(offset: number | string | bigint, limit: number, budget?: Budget): Promise<Result<Uint8Array>>
  finish(budget?: Budget): Promise<Result<{ readonly size: U64; readonly sha256: Hash }>>
  dispose(): Promise<void>
}

export class SftpReadStreamImpl implements SftpReadStream {
  private closed = false
  private closing: Promise<void> | undefined
  private closeError: unknown
  private readonly session: SftpReader
  private readonly handle: Buffer
  private readonly maxBytes: number
  private readonly windowStart: number
  private readonly windowEnd: number

  constructor(
    session: SftpReader,
    handle: Buffer,
    maxBytes: number,
    windowStart: number,
    windowEnd: number,
    _knownSize: number | undefined,
  ) {
    this.session = session
    this.handle = handle
    this.maxBytes = maxBytes
    this.windowStart = windowStart
    this.windowEnd = windowEnd
  }

  private budgetFailure(budget?: Budget): Result<never> | undefined {
    if (budget === undefined) return undefined
    if (budget.signal.aborted) return fail('cancelled', 'the SFTP stream operation was cancelled')
    if (performance.now() > budget.deadlineMonoMs) return fail('timeout', 'the SFTP stream deadline elapsed')
    return undefined
  }

  private normalizeOffset(offset: number | string | bigint): number | undefined {
    let value: number
    if (typeof offset === 'bigint') {
      if (offset > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
      value = Number(offset)
    } else if (typeof offset === 'string') {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(offset)) return undefined
      value = Number(offset)
    } else {
      value = offset
    }
    if (!Number.isSafeInteger(value) || value < 0) return undefined
    return value
  }

  async pull(offset: number | string | bigint, limit: number, budget?: Budget): Promise<Result<Uint8Array>> {
    const denied = this.budgetFailure(budget)
    if (denied !== undefined) return denied
    if (this.closed) return fail('connection-lost', 'the SFTP read stream is closed')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > STREAM_BLOCK) {
      return fail('resource-budget', 'the SFTP read length is out of bounds')
    }
    const start = this.normalizeOffset(offset)
    if (start === undefined || start < this.windowStart || start > this.windowEnd) {
      return fail('resource-budget', 'the SFTP read offset is out of bounds')
    }
    if (start + limit > this.windowEnd || start + limit > this.maxBytes) {
      return fail('resource-budget', 'the SFTP read exceeds its byte ceiling')
    }
    try {
      const bytes = await this.session.read(this.handle, start, limit, budget)
      const after = this.budgetFailure(budget)
      if (after !== undefined) {
        await this.dispose()
        return after
      }
      return ok(bytes === undefined ? new Uint8Array(0) : bytes)
    } catch (error) {
      if (error instanceof SftpFailure) {
        if (error.code === 'cancelled' || error.code === 'timeout') await this.dispose()
        return fail(error.code, error.message)
      }
      return fail('connection-failed', 'the SFTP read failed')
    }
  }

  async finish(budget?: Budget): Promise<Result<{ readonly size: U64; readonly sha256: Hash }>> {
    const denied = this.budgetFailure(budget)
    if (denied !== undefined) return denied
    if (this.closed) return fail('connection-lost', 'the SFTP read stream is closed')
    try {
      const attrs = await this.session.fstat(this.handle, budget)
      if (attrs.permissions !== undefined && !attrsIsRegularFile(attrs)) {
        return fail('not-a-file', 'the SFTP read target is not a regular file')
      }
      const knownSize = attrs.size
      if (knownSize !== undefined && knownSize > this.maxBytes) {
        return fail('file-too-large', 'the SFTP file exceeds the read byte ceiling')
      }
      const hash = createHash('sha256')
      let offset = 0
      let readTotal = 0
      for (;;) {
        const check = this.budgetFailure(budget)
        if (check !== undefined) return check
        if (knownSize !== undefined && offset >= knownSize) break
        if (readTotal >= this.maxBytes) {
          if (knownSize === undefined) break
          return fail('file-too-large', 'the SFTP file exceeds the read byte ceiling')
        }
        const chunkLength = Math.min(STREAM_BLOCK, this.maxBytes - offset)
        if (chunkLength <= 0) break
        const bytes = await this.session.read(this.handle, offset, chunkLength, budget)
        if (bytes === undefined) {
          if (knownSize !== undefined && offset < knownSize) {
            return fail('invalid-content', 'the SFTP file ended before its recorded size')
          }
          break
        }
        if (bytes.length === 0) {
          if (knownSize !== undefined && offset < knownSize) {
            return fail('invalid-content', 'the SFTP file ended before its recorded size')
          }
          break
        }
        hash.update(bytes)
        offset += bytes.length
        readTotal += bytes.length
        if (offset > this.maxBytes) return fail('file-too-large', 'the SFTP file exceeds the read byte ceiling')
      }
      if (knownSize !== undefined && offset !== knownSize) {
        return fail('invalid-content', 'the SFTP file changed while it was read')
      }
      const digest = hash.digest('hex')
      await this.dispose()
      const afterClose = this.budgetFailure(budget)
      if (afterClose !== undefined) return afterClose
      if (this.closeError !== undefined) {
        if (this.closeError instanceof SftpFailure) return fail(this.closeError.code, this.closeError.message)
        return fail('connection-failed', 'the SFTP read stream could not confirm its close')
      }
      return ok({ size: String(offset) as U64, sha256: digest as Hash })
    } catch (error) {
      await this.dispose()
      if (error instanceof SftpFailure) return fail(error.code, error.message)
      return fail('connection-failed', 'the SFTP stream could not finish')
    }
  }

  async dispose(): Promise<void> {
    if (this.closing === undefined) {
      this.closed = true
      this.closing = Promise.resolve()
        .then(() => this.session.closeHandle(this.handle))
        .then(() => undefined, (error: unknown) => { this.closeError = error })
    }
    await this.closing
  }
}

