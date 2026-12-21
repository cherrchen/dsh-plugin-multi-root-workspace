/** Adapt guest-owned SFTP channels to the same path fence and staged publisher as B. */
import { randomUUID } from 'node:crypto'
import type { Budget, Hash } from '@dsh-plugin-multi-root-workspace/application/ports'
import { SftpSession, SFTP_OPEN_FLAGS, type BoundSftpSession, type SftpAttrs } from './ssh-sftp.ts'
import { check, row, timed, token, type GuestChannel, type GuestEndpoint } from './wsl-channel.ts'

function attrs(raw: unknown): SftpAttrs {
  const fields = row(raw)
  for (const [name, value] of Object.entries(fields)) {
    check(['flags', 'size', 'permissions', 'uid', 'gid', 'atime', 'mtime'].includes(name)
      && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  }
  check(typeof fields.flags === 'number' && typeof fields.permissions === 'number')
  return fields as SftpAttrs
}

function decode(value: unknown, limit: number): Buffer {
  check(typeof value === 'string' && value.length <= 4 * Math.ceil(limit / 3))
  const bytes = Buffer.from(value, 'base64')
  check(bytes.length > 0 && bytes.length <= limit && bytes.toString('base64') === value)
  return bytes
}

export async function guestFiles(
  channel: GuestChannel, endpoint: GuestEndpoint, expectedDigest: Hash, budget: Budget,
): Promise<BoundSftpSession> {
  const files = randomUUID()
  const params = { environmentId: endpoint.environmentId, expectedDigest }
  const opening = await channel.call('files.open', { ...params, token: files }, timed(budget), 'token generation version')
  check(opening.token === files && token(opening.generation) && row(opening.version).version === 3)
  let transfer: string | undefined
  if (endpoint.transfer && endpoint.actions.includes('write')) {
    const opened = await channel.call('sftp.open', params, timed(budget), 'token generation version')
    const version = row(opened.version, 'version extensions')
    const extensions = row(version.extensions)
    check(token(opened.generation) && version.version === 3 && typeof extensions['hardlink@openssh.com'] === 'string'
      && typeof extensions['fsync@openssh.com'] === 'string')
    transfer = token(opened.token)
  }
  const read = (method: string, fields: object, b?: Budget, keys?: string) =>
    channel.call('files.' + method, { token: files, ...fields }, timed(b), keys)
  const write = async (method: string, fields: object, b?: Budget) => {
    check(transfer)
    const value = await channel.call('sftp.' + method, { token: transfer, ...fields }, timed(b), 'ok')
    check(value.ok === true)
  }
  const writes = new Set<Buffer>()
  return {
    hasHardlink: () => !!transfer,
    hasFsync: () => !!transfer,
    async realpath(path, b) {
      const result = await read('realpath', { path }, b, 'path')
      check(typeof result.path === 'string')
      return result.path
    },
    async lstat(path, b) { return attrs((await read('lstat', { path }, b, 'attrs')).attrs) },
    async fstat(handle, b) { return attrs((await read('fstat', { handle: handle.toString('base64') }, b, 'attrs')).attrs) },
    async listBound(path, limit = 5000, b) {
      const result = await read('list', { path }, b, 'entries truncated')
      check(result.truncated === false && Array.isArray(result.entries) && result.entries.length <= limit)
      return result.entries.flatMap(raw => {
        const entry = row(raw, 'name type')
        check(typeof entry.name === 'string' && entry.name.length > 0 && entry.name !== '.' && entry.name !== '..'
          && !/[/\\\0\r\n]/u.test(entry.name))
        if (entry.type === 'symlink' || entry.type === 'other') return []
        check(entry.type === 'directory' || entry.type === 'file')
        return [{ name: entry.name, dir: entry.type === 'directory' }]
      })
    },
    async open(path, pflags, permissions, b) {
      if (pflags === SFTP_OPEN_FLAGS.READ) return decode((await read('openfile', { path }, b, 'handle')).handle, 256)
      check(transfer && pflags === (SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREAT | SFTP_OPEN_FLAGS.EXCL) && permissions === 0o600)
      const opened = await channel.call('sftp.openfile', { token: transfer, path, pflags, permissions }, timed(b), 'handle')
      const handle = decode(opened.handle, 4096)
      writes.add(handle)
      return handle
    },
    openReadStream: SftpSession.prototype.openReadStream,
    async read(handle, offset, length, b) {
      const result = await read('read', { handle: handle.toString('base64'), offset: Number(offset), length }, b, 'data')
      return result.data === null ? undefined : decode(result.data, length)
    },
    async write(handle, offset, data, b) {
      check(writes.has(handle))
      await write('write', { handle: handle.toString('base64'), offset: String(offset), data: Buffer.from(data).toString('base64') }, b)
    },
    async closeHandle(handle, b) {
      const params = { handle: handle.toString('base64') }
      if (writes.delete(handle)) await write('closefile', params, b)
      else check((await read('closefile', params, b, 'ok')).ok === true)
    },
    async fsync(handle, b) {
      check(writes.has(handle))
      await write('fsync', { handle: handle.toString('base64') }, b)
    },
    async remove(path, b) { await write('remove', { path }, b) },
    async hardlink(oldPath, newPath, b) { await write('hardlink', { oldPath, newPath }, b) },
    dispose() { writes.clear(); channel.close() },
  }
}
