import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import { performance } from 'node:perf_hooks'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createOpenSshPort, shellQuote, type OpenSshHandle } from '@dsh-plugin-multi-root-workspace/adapters/ssh'

const temporary: string[] = []
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function makeBase(prefix = 'mrw-ssh-'): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  temporary.push(base)
  return base
}

const fakeSftpScript = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const cliArgs = process.argv.slice(2)
if (!(cliArgs.includes('-s') && cliArgs[cliArgs.length - 1] === 'sftp')) {
  const { spawnSync } = require('node:child_process')
  const command = cliArgs[cliArgs.length - 1]
  const result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024 })
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  process.exit(typeof result.status === 'number' ? result.status : 1)
}
const root = process.argv[2]
const noHardlink = fs.existsSync(path.join(root, '.no-hardlink'))
let buffer = Buffer.alloc(0)
const handles = new Map()
let nextHandle = 1
const be32 = value => { const b = Buffer.alloc(4); b.writeUInt32BE(value >>> 0); return b }
const be64 = value => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(value)); return b }
const str = value => { const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'); return Buffer.concat([be32(bytes.length), bytes]) }
function sendRaw(payload) { process.stdout.write(Buffer.concat([be32(payload.length), payload])) }
function send(type, id, parts) {
  const header = id === undefined ? Buffer.from([type]) : Buffer.concat([Buffer.from([type]), be32(id)])
  sendRaw(Buffer.concat([header, ...parts]))
}
function sendStatus(id, code) { send(101, id, [be32(code), str(''), str('')]) }
function sendAttrs(id, st) {
  const flags = 1 | 2 | 4 | 8
  send(105, id, [be32(flags), be64(st.size), be32(st.uid), be32(st.gid), be32(st.mode), be32(Math.floor(st.atimeMs / 1000)), be32(Math.floor(st.mtimeMs / 1000))])
}
function readString(buf, offset, max) {
  if (offset + 4 > buf.length) throw new Error('truncated string')
  const length = buf.readUInt32BE(offset)
  if (length > max || offset + 4 + length > buf.length) throw new Error('bad string')
  return { value: buf.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length }
}
function readPath(buf, offset) {
  return readString(buf, offset, 4096)
}
function skipAttrs(buf, offset) {
  if (offset + 4 > buf.length) throw new Error('attrs')
  const flags = buf.readUInt32BE(offset); offset += 4
  if (flags & 1) offset += 8
  if (flags & 2) offset += 8
  if (flags & 4) offset += 4
  if (flags & 8) offset += 8
  if (flags & 0x80000000) {
    const count = buf.readUInt32BE(offset); offset += 4
    for (let i = 0; i < count; i++) {
      const n = readString(buf, offset, 1024); offset = n.next
      const d = readString(buf, offset, 4096); offset = d.next
    }
  }
  return offset
}
function statusFor(error) {
  const code = error && error.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return 2
  if (code === 'EACCES' || code === 'EPERM') return 3
  return 4
}
function encodeAttrs(st) {
  const flags = 1 | 2 | 4 | 8
  return Buffer.concat([be32(flags), be64(st.size), be32(st.uid), be32(st.gid), be32(st.mode), be32(Math.floor(st.atimeMs / 1000)), be32(Math.floor(st.mtimeMs / 1000))])
}
function handleKey(buf) { return buf.toString('hex') }
function replyName(id, entries) {
  const parts = [be32(entries.length)]
  for (const entry of entries) {
    parts.push(str(entry.name), str(''), encodeAttrs(entry.stat))
  }
  send(104, id, parts)
}
function handleFrame(msg) {
  const type = msg[0]
  if (type === 1) {
    const extensions = ['hardlink@openssh.com', 'fsync@openssh.com', 'posix-rename@openssh.com']
    const parts = [be32(3)]
    for (const name of extensions) {
      if (name === 'hardlink@openssh.com' && noHardlink) continue
      parts.push(str(name), str('1'))
    }
    send(2, undefined, parts)
    return
  }
  const id = msg.readUInt32BE(1)
  let o = 5
  try {
    switch (type) {
      case 3: {
        const p = readPath(msg, o); o = p.next
        const flags = msg.readUInt32BE(o); o += 4
        o = skipAttrs(msg, o)
        const file = p.value.toString('utf8')
        let openFlags = 'r'
        if (flags & 0x08) openFlags = (flags & 0x20) ? 'wx' : 'w'
        else if (flags & 0x02) openFlags = 'r+'
        const fd = fs.openSync(file, openFlags, 0o600)
        const key = nextHandle++
        handles.set(key, { kind: 'file', fd, path: file })
        send(102, id, [str(Buffer.from(be32(key)))])
        return
      }
      case 4: {
        const h = readString(msg, o, 256).value.toString('hex')
        const key = Buffer.from(h, 'hex').readUInt32BE(0)
        const handle = handles.get(key)
        if (handle && handle.kind === 'file') fs.closeSync(handle.fd)
        handles.delete(key)
        sendStatus(id, 0)
        return
      }
      case 5: {
        const h = readString(msg, o, 256); o = h.next
        const key = h.value.readUInt32BE(0)
        const offset = Number(msg.readBigUInt64BE(o)); o += 8
        const length = msg.readUInt32BE(o)
        const handle = handles.get(key)
        if (!handle || !handle.fd && handle.fd !== 0) { sendStatus(id, 4); return }
        const data = Buffer.alloc(length)
        const read = fs.readSync(handle.fd, data, 0, length, offset)
        if (read === 0) { sendStatus(id, 1); return }
        send(103, id, [str(data.subarray(0, read))])
        return
      }
      case 6: {
        const h = readString(msg, o, 256); o = h.next
        const key = h.value.readUInt32BE(0)
        const offset = Number(msg.readBigUInt64BE(o)); o += 8
        const data = readString(msg, o, 256 * 1024).value
        const handle = handles.get(key)
        if (!handle) { sendStatus(id, 4); return }
        fs.writeSync(handle.fd, data, 0, data.length, offset)
        sendStatus(id, 0)
        return
      }
      case 7:
      case 17: {
        const p = readPath(msg, o)
        const st = type === 7 ? fs.lstatSync(p.value.toString('utf8')) : fs.statSync(p.value.toString('utf8'))
        sendAttrs(id, st)
        return
      }
      case 8: {
        const h = readString(msg, o, 256)
        const key = h.value.readUInt32BE(0)
        const handle = handles.get(key)
        if (!handle || handle.kind !== 'file') { sendStatus(id, 4); return }
        sendAttrs(id, fs.fstatSync(handle.fd))
        return
      }
      case 11: {
        const p = readPath(msg, o)
        const dir = p.value.toString('utf8')
        const names = fs.readdirSync(dir)
        const entries = names.map(name => ({ name, stat: fs.lstatSync(path.join(dir, name)) }))
        const key = nextHandle++
        handles.set(key, { kind: 'dir', entries, index: 0 })
        send(102, id, [str(Buffer.from(be32(key)))])
        return
      }
      case 12: {
        const h = readString(msg, o, 256)
        const key = h.value.readUInt32BE(0)
        const handle = handles.get(key)
        if (!handle || handle.kind !== 'dir') { sendStatus(id, 4); return }
        if (handle.index >= handle.entries.length) { sendStatus(id, 1); return }
        const chunk = handle.entries.slice(handle.index, handle.index + 8)
        handle.index += chunk.length
        replyName(id, chunk)
        return
      }
      case 13: {
        const p = readPath(msg, o)
        fs.unlinkSync(p.value.toString('utf8'))
        sendStatus(id, 0)
        return
      }
      case 14: {
        const p = readPath(msg, o)
        o = p.next
        o = skipAttrs(msg, o)
        fs.mkdirSync(p.value.toString('utf8'), 0o700)
        sendStatus(id, 0)
        return
      }
      case 16: {
        const p = readPath(msg, o)
        const real = fs.realpathSync.native(p.value.toString('utf8'))
        send(104, id, [be32(1), str(real), str(''), be32(0)])
        return
      }
      case 18: {
        const a = readPath(msg, o); o = a.next
        const b = readPath(msg, o)
        fs.renameSync(a.value.toString('utf8'), b.value.toString('utf8'))
        sendStatus(id, 0)
        return
      }
      case 200: {
        const name = readString(msg, o, 256); o = name.next
        const ext = name.value.toString('utf8')
        if (ext === 'hardlink@openssh.com') {
          if (noHardlink) { sendStatus(id, 8); return }
          const oldPath = readPath(msg, o); o = oldPath.next
          const newPath = readPath(msg, o)
          fs.linkSync(oldPath.value.toString('utf8'), newPath.value.toString('utf8'))
          sendStatus(id, 0)
          return
        }
        if (ext === 'fsync@openssh.com') {
          const h = readString(msg, o, 256)
          const key = h.value.readUInt32BE(0)
          const handle = handles.get(key)
          if (handle && handle.kind === 'file') fs.fsyncSync(handle.fd)
          sendStatus(id, 0)
          return
        }
        sendStatus(id, 8)
        return
      }
      default:
        sendStatus(id, 8)
    }
  } catch (error) {
    sendStatus(id, statusFor(error))
  }
}
process.stdin.on('data', chunk => {
  buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk])
  while (buffer.length >= 4) {
    const length = buffer.readUInt32BE(0)
    if (buffer.length < 4 + length) return
    const msg = buffer.subarray(4, 4 + length)
    buffer = buffer.subarray(4 + length)
    handleFrame(msg)
  }
})
process.stdin.on('end', () => process.exit(0))
`

function hostKeyFixture(host: string, port: number): { line: string; fingerprint: string; blob: string } {
  const blob = randomBytes(32).toString('base64')
  const fingerprint = `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/u, '')}`
  const lookup = port === 22 ? host : `[${host}]:${port}`
  return { line: `${lookup} ssh-ed25519 ${blob}`, fingerprint, blob }
}

function writeFixture(dir: string, host: string, port: number): { configFile: string; knownHostsFile: string; hostKey: ReturnType<typeof hostKeyFixture> } {
  const configFile = join(dir, 'ssh_config')
  const knownHostsFile = join(dir, 'known_hosts')
  const hostKey = hostKeyFixture(host, port)
  writeFileSync(configFile, '', { mode: 0o600 })
  writeFileSync(knownHostsFile, hostKey.line + '\n', { mode: 0o600 })
  return { configFile, knownHostsFile, hostKey }
}

describe('OpenSSH adapter with a local SFTP v3 protocol harness', () => {
  it('opens, lists, stats, reads streams, publishes without overwrite, detects missing hardlink extension and cleans stages', async () => {
    const base = makeBase()
    const script = join(base, 'fake-sftp.cjs')
    writeFileSync(script, fakeSftpScript)
    const fsRoot = join(base, 'root')
    mkdirSync(join(fsRoot, 'space dir'), { recursive: true })
    mkdirSync(join(fsRoot, 'unicode-测试目录'))
    const literalBackslash = process.platform !== 'win32'
    mkdirSync(literalBackslash ? join(fsRoot, 'literal\\name') : join(fsRoot, 'literal-name'))
    writeFileSync(join(fsRoot, 'space dir', 'a file.txt'), 'space\n')
    writeFileSync(join(fsRoot, 'unicode-测试目录', '深.txt'), 'unicode\n')
    const seed = Buffer.alloc(200_000).map((_, index) => index % 251)
    writeFileSync(join(fsRoot, 'deep.bin'), seed)
    const fixture = writeFixture(base, '127.0.0.1', 2222)
    const port = createOpenSshPort({
      sshBinary: process.execPath,
      sshPrefixArgs: [script, fsRoot],
      configFile: fixture.configFile,
      knownHostsFile: fixture.knownHostsFile,
      host: '127.0.0.1',
      port: 2222,
      expectedHostKey: fixture.hostKey.fingerprint,
    })
    const opened = await port.open({ host: '127.0.0.1', port: 2222 })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const handle = opened.value
    try {
      const listed = await port.list(handle, fsRoot)
      expect(listed.ok).toBe(true)
      if (listed.ok) {
        const names = listed.value.map(entry => entry.name)
        expect(names).toEqual(expect.arrayContaining([...(literalBackslash ? ['literal\\name'] : ['literal-name']), 'space dir', 'unicode-测试目录', 'deep.bin']))
        expect(listed.value.find(entry => entry.name === 'space dir')?.dir).toBe(true)
        expect(listed.value.find(entry => entry.name === 'deep.bin')?.dir).toBe(false)
      }
      const stat = await port.stat(handle, join(fsRoot, 'deep.bin'))
      expect(stat).toMatchObject({ ok: true, value: { kind: 'file', isFile: true, size: String(seed.length) } })
      const whole = await port.read(handle, join(fsRoot, 'deep.bin'))
      expect(whole.ok).toBe(true)
      if (whole.ok) expect(Buffer.from(whole.value).equals(seed)).toBe(true)

      const streamResult = await port.readStream(handle, join(fsRoot, 'deep.bin'), 1_000_000)
      expect(streamResult.ok).toBe(true)
      if (streamResult.ok) {
        const stream = streamResult.value
        const first = await stream.pull(0, 128 * 1024)
        expect(first.ok).toBe(true)
        const second = await stream.pull(128 * 1024, 128 * 1024)
        expect(second.ok).toBe(true)
        if (first.ok && second.ok) {
          expect(Buffer.concat([Buffer.from(first.value), Buffer.from(second.value)]).equals(seed.subarray(0, 200_000))).toBe(true)
        }
        const finished = await stream.finish()
        expect(finished.ok).toBe(true)
        if (finished.ok) {
          expect(finished.value.size).toBe(String(seed.length))
          expect(finished.value.sha256).toBe(createHash('sha256').update(seed).digest('hex'))
        }
      }
      const tooBig = await port.readStream(handle, join(fsRoot, 'deep.bin'), 100)
      expect(tooBig).toMatchObject({ ok: false, error: { code: 'file-too-large' } })
      const directoryRead = await port.readStream(handle, join(fsRoot, 'space dir'), 100)
      expect(directoryRead).toMatchObject({ ok: false, error: { code: 'not-a-file' } })
      let symlinkAvailable = true
      try {
        symlinkSync(join(fsRoot, 'deep.bin'), join(fsRoot, 'deep-link'))
      } catch {
        symlinkAvailable = false
      }
      if (symlinkAvailable) {
        const symlinkRead = await port.readStream(handle, join(fsRoot, 'deep-link'), 1_000_000)
        expect(symlinkRead).toMatchObject({ ok: false, error: { code: 'invalid-content' } })
      }

      const target = join(fsRoot, 'published.txt')
      const payload = Buffer.from('published content\n')
      const placed = await port.putNew(handle, target, payload)
      expect(placed.ok).toBe(true)
      if (placed.ok) {
        expect(placed.value.digest).toBe(createHash('sha256').update(payload).digest('hex'))
        expect(readFileSync(target, 'utf8')).toBe('published content\n')
      }
      const stagedAnother = await port.putNew(handle, target, Buffer.from('overwrite attempt'))
      expect(stagedAnother).toMatchObject({ ok: false, error: { code: 'already-exists' } })
      expect(readFileSync(target, 'utf8')).toBe('published content\n')
      expect(readdirSync(fsRoot).filter(name => name.includes('.dsh-stage-'))).toEqual([])
      const unknown = await port.publishNew(handle, 'missing-stage', ('a'.repeat(64)) as never)
      expect(unknown).toMatchObject({ ok: false, error: { code: 'not-found' } })

      const cancelled = new AbortController()
      cancelled.abort()
      const cancelledRead = await port.readStream(handle, join(fsRoot, 'deep.bin'), 1_000_000, 0, undefined, {
        signal: cancelled.signal,
        deadlineMonoMs: performance.now() + 1000,
      })
      expect(cancelledRead).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    } finally {
      await port.dispose()
    }

    const noHardlinkRoot = join(base, 'no-hardlink')
    mkdirSync(noHardlinkRoot)
    writeFileSync(join(noHardlinkRoot, '.no-hardlink'), '1')
    const noHardlinkFixture = writeFixture(base, '127.0.0.1', 2223)
    const noHardlinkPort = createOpenSshPort({
      sshBinary: process.execPath,
      sshPrefixArgs: [script, noHardlinkRoot],
      configFile: noHardlinkFixture.configFile,
      knownHostsFile: noHardlinkFixture.knownHostsFile,
    })
    const noHardlinkOpen = await noHardlinkPort.open({ host: '127.0.0.1', port: 2223 })
    expect(noHardlinkOpen.ok).toBe(true)
    if (!noHardlinkOpen.ok) return
    expect(noHardlinkOpen.value.canPublishNew).toBe(false)
    try {
      const target = join(noHardlinkRoot, 'unsupported.txt')
      const stage = await noHardlinkPort.writeStage(noHardlinkOpen.value, target, Buffer.from('nope'))
      expect(stage.ok).toBe(true)
      if (stage.ok) {
        const published = await noHardlinkPort.publishNew(noHardlinkOpen.value, target, stage.value.digest)
        expect(published).toMatchObject({ ok: false, error: { code: 'capability-unsupported' } })
      }
      expect(existsSync(target)).toBe(false)
      expect(readdirSync(noHardlinkRoot).filter(name => name.includes('.dsh-stage-'))).toEqual([])
    } finally {
      await noHardlinkPort.dispose()
    }
  })

  it('confines remoteRoot paths through SFTP realpath containment', async () => {
    const base = makeBase()
    const script = join(base, 'fake-sftp.cjs')
    writeFileSync(script, fakeSftpScript)
    const fsRoot = join(base, 'root')
    mkdirSync(join(fsRoot, 'nested'), { recursive: true })
    writeFileSync(join(fsRoot, 'inside.txt'), 'inside\n')
    writeFileSync(join(fsRoot, 'nested', 'leaf.txt'), 'leaf\n')
    const outside = join(base, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret.txt'), 'secret\n')
    let symlinkAvailable = true
    try {
      symlinkSync(outside, join(fsRoot, 'escape'))
      symlinkSync(join(outside, 'secret.txt'), join(fsRoot, 'escape-file'))
    } catch {
      symlinkAvailable = false
    }
    const fixture = writeFixture(base, '127.0.0.1', 2226)
    const remoteRoot = process.platform === 'win32' ? '/srv/remote-root' : fsRoot
    const port = createOpenSshPort({
      sshBinary: process.execPath,
      sshPrefixArgs: [script, fsRoot],
      configFile: fixture.configFile,
      knownHostsFile: fixture.knownHostsFile,
    })
    const opened = await port.open({ host: '127.0.0.1', port: 2226, remoteRoot })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const handle = opened.value
    expect(handle.remoteRoot).toBe(remoteRoot)
    try {
      const capabilities = await port.capabilities()
      expect(capabilities.ok).toBe(true)
      if (capabilities.ok) {
        expect(capabilities.value).toMatchObject({
          'sftp-download-v1': true,
          'sftp-search-v1': true,
          'sftp-binary-v1': true,
        })
      }
      if (process.platform !== 'win32') {
        expect(await port.probe(handle, 'inside.txt')).toMatchObject({ ok: false, error: { code: 'invalid-content' } })
        expect((await port.list(handle, '')).ok).toBe(true)
        expect((await port.list(handle, '/')).ok).toBe(true)
        expect((await port.list(handle, 'nested')).ok).toBe(true)
        const readInside = await port.readStream(handle, 'nested/leaf.txt', 1024)
        expect(readInside.ok).toBe(true)
        if (readInside.ok) await readInside.value.dispose()
      }
      for (const bad of ['/etc/passwd', join(outside, 'secret.txt'), '../outside/secret.txt', 'nested/../../outside/secret.txt', '..\\outside', 'nested\u0001']) {
        expect(await port.stat(handle, bad), bad).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
      }
      if (symlinkAvailable && process.platform !== 'win32') {
        const redirected = await port.open({ host: '127.0.0.1', port: 2226, remoteRoot: join(fsRoot, 'escape') })
        expect(redirected.ok).toBe(true)
        if (redirected.ok) {
          expect(await port.probe(redirected.value, '')).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
          await redirected.value.dispose()
        }
        expect(await port.stat(handle, 'escape/secret.txt')).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
        expect(await port.stat(handle, 'escape/missing.txt')).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
        expect(await port.readStream(handle, 'escape/secret.txt', 1024)).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
        expect(await port.list(handle, 'escape')).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
        expect(await port.probe(handle, 'escape-file')).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
      }
      if (process.platform !== 'win32') {
        const placed = await port.putNew(handle, 'created.txt', Buffer.from('created\n'))
        expect(placed.ok, placed.ok ? '' : placed.error.message).toBe(true)
        expect(readFileSync(join(fsRoot, 'created.txt'), 'utf8')).toBe('created\n')
        expect(await port.putNew(handle, 'escape/new.txt', Buffer.from('no'))).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
        expect(existsSync(join(outside, 'new.txt'))).toBe(false)
      }
    } finally {
      await port.dispose()
    }
  })

  it('honors the 16 MiB download ceiling unless maxReadBytes is explicitly lower', async () => {
    const base = makeBase()
    const script = join(base, 'fake-sftp.cjs')
    writeFileSync(script, fakeSftpScript)
    const fsRoot = join(base, 'root')
    mkdirSync(fsRoot)
    const largePath = join(fsRoot, 'large.bin')
    writeFileSync(largePath, Buffer.alloc(2.5 * 1024 * 1024, 7))
    const fixture = writeFixture(base, '127.0.0.1', 2227)
    const port = createOpenSshPort({
      sshBinary: process.execPath,
      sshPrefixArgs: [script, fsRoot],
      configFile: fixture.configFile,
      knownHostsFile: fixture.knownHostsFile,
    })
    const opened = await port.open({ host: '127.0.0.1', port: 2227 })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const handle = opened.value
    try {
      const download = await port.read(handle, largePath, 'download')
      expect(download.ok).toBe(true)
      if (download.ok) await download.value.dispose()
      const preview = await port.read(handle, largePath, 'preview')
      expect(preview).toMatchObject({ ok: false, error: { code: 'file-too-large' } })
    } finally {
      await port.dispose()
    }
    const lowFixture = writeFixture(base, '127.0.0.1', 2228)
    const lowPort = createOpenSshPort({
      sshBinary: process.execPath,
      sshPrefixArgs: [script, fsRoot],
      configFile: lowFixture.configFile,
      knownHostsFile: lowFixture.knownHostsFile,
      maxReadBytes: 1024,
    })
    const lowOpened = await lowPort.open({ host: '127.0.0.1', port: 2228 })
    expect(lowOpened.ok).toBe(true)
    if (!lowOpened.ok) return
    try {
      const lowDownload = await lowPort.read(lowOpened.value, largePath, 'download')
      expect(lowDownload).toMatchObject({ ok: false, error: { code: 'file-too-large' } })
    } finally {
      await lowPort.dispose()
    }
  })

  it('rejects a mismatched pinned host key before starting a connection', async () => {
    const base = makeBase()
    const script = join(base, 'fake-sftp.cjs')
    writeFileSync(script, fakeSftpScript)
    const fsRoot = join(base, 'root')
    mkdirSync(fsRoot)
    const fixture = writeFixture(base, '127.0.0.1', 2224)
    const wrongFingerprint = 'SHA256:' + 'A'.repeat(43)
    const port = createOpenSshPort({
      sshBinary: process.execPath,
      sshPrefixArgs: [script, fsRoot],
      configFile: fixture.configFile,
      knownHostsFile: fixture.knownHostsFile,
    })
    const opened = await port.open({ host: '127.0.0.1', port: 2224, hostKey: wrongFingerprint })
    expect(opened).toMatchObject({ ok: false, error: { code: 'host-key-mismatch' } })
    await port.dispose()
  })

  it.skipIf(process.platform === 'win32')('bounds remote exec output and timeout through the isolated ssh argv', async () => {
    const base = makeBase()
    const sftpScript = join(base, 'fake-sftp.cjs')
    writeFileSync(sftpScript, fakeSftpScript)
    const fsRoot = join(base, 'root')
    mkdirSync(fsRoot)
    const fixture = writeFixture(base, '127.0.0.1', 2225)
    const port = createOpenSshPort({
      sshBinary: process.execPath,
      sshPrefixArgs: [sftpScript, fsRoot],
      configFile: fixture.configFile,
      knownHostsFile: fixture.knownHostsFile,
    })
    const opened = await port.open({ host: '127.0.0.1', port: 2225, remoteRoot: fsRoot })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const handle = opened.value
    try {
      const result = await port.exec(handle, ['printf', 'hello'])
      expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
      if (result.ok) {
        expect(result.value).toMatchObject({ kind: 'exited', exitCode: 0, stdout: 'hello', stderr: '' })
      }
      const printed = await port.exec(handle, ['sh', '-c', 'pwd'])
      expect(printed.ok).toBe(true)
      if (printed.ok) expect(printed.value.stdout.trim()).toBe(fsRoot)
      const tooMuch = await port.exec(handle, ['sh', '-c', 'yes | head -c 200000'], { maxStdoutBytes: 1024 })
      expect(tooMuch).toMatchObject({ ok: false, error: { code: 'resource-budget' } })
      const timedOut = await port.exec(handle, ['sh', '-c', 'sleep 0.4'], { timeoutMs: 80 })
      expect(timedOut).toMatchObject({ ok: false, error: { code: 'timeout' } })
      const bad = await port.exec(handle, ['printf', 'bad\ncommand'])
      expect(bad).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
      expect(shellQuote('x y')).toBe("'x y'")
    } finally {
      await port.dispose()
    }
  })

  it('saves exactly one protected known_hosts entry and rejects a fingerprint mismatch', async () => {
    const base = makeBase()
    const hostKey = hostKeyFixture('example.com', 2222)
    const file = join(base, 'state', 'known_hosts')
    const port = createOpenSshPort({ knownHostsFile: file })
    const saved = await port.saveKnownHosts({
      host: 'example.com',
      port: 2222,
      line: hostKey.line,
      expectedFingerprint: hostKey.fingerprint,
    })
    expect(saved).toEqual({ ok: true, value: { line: hostKey.line, type: 'ssh-ed25519', fingerprint: hostKey.fingerprint } })
    expect(readFileSync(file, 'utf8')).toBe(hostKey.line + '\n')
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(join(base, 'state')).mode & 0o777).toBe(0o700)
    }
    const mismatch = await port.saveKnownHosts({
      host: 'example.com',
      port: 2222,
      line: hostKey.line,
      expectedFingerprint: 'SHA256:' + 'B'.repeat(43),
    })
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'host-key-mismatch' } })
    expect(readFileSync(file, 'utf8')).toBe(hostKey.line + '\n')
    await port.dispose()
  })
})

/* -------------------------------------------------------------------------- */
/* Real loopback sshd evidence                                                */
/* -------------------------------------------------------------------------- */

const SSHD = process.platform === 'win32'
  ? undefined
  : ['/usr/sbin/sshd', '/usr/bin/sshd', '/sbin/sshd'].find(candidate => existsSync(candidate))
const canLoopback = SSHD !== undefined && process.platform !== 'win32'

const loopback: {
  base?: string
  fsRoot?: string
  port?: number
  sshd?: ChildProcess
  fixture?: { configFile: string; knownHostsFile: string }
  identityFile?: string
  reason?: string
} = {}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0))
    })
  })
}

function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = new Socket()
    probe.once('connect', () => { probe.destroy(); resolve(true) })
    probe.once('error', () => resolve(false))
    probe.setTimeout(300, () => { probe.destroy(); resolve(false) })
    probe.connect(port, '127.0.0.1')
  })
}

async function startLoopback(): Promise<void> {
  if (!canLoopback || SSHD === undefined) {
    loopback.reason = 'sshd is unavailable on this host'
    return
  }
  const keygen = spawnSync('ssh-keygen', ['-V'], { encoding: 'utf8' })
  if (keygen.error !== undefined) {
    loopback.reason = 'ssh-keygen is unavailable on this host'
    return
  }
  try {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-ssh-loopback-')))
    loopback.base = base
    const fsRoot = join(base, 'tree')
    loopback.fsRoot = fsRoot
    for (const directory of ['space dir', 'unicode-测试目录', 'literal\\name', 'deep/inner']) {
      mkdirSync(join(fsRoot, directory), { recursive: true })
    }
    writeFileSync(join(fsRoot, 'space dir', 'a file.txt'), 'space\n')
    writeFileSync(join(fsRoot, 'deep', 'inner', 'leaf.txt'), 'leaf\n')
    const keyDir = join(base, 'keys')
    mkdirSync(keyDir, { mode: 0o700 })
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', join(keyDir, 'ssh_host_ed25519_key'), '-N', '', '-q'], { stdio: 'ignore' })
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', join(keyDir, 'id_ed25519'), '-N', '', '-q'], { stdio: 'ignore' })
    const authorizedKeys = join(base, 'authorized_keys')
    writeFileSync(authorizedKeys, readFileSync(join(keyDir, 'id_ed25519.pub'), 'utf8'), { mode: 0o600 })
    const port = await freePort()
    loopback.port = port
    const hostPub = readFileSync(join(keyDir, 'ssh_host_ed25519_key.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' ')
    const knownHostsFile = join(base, 'known_hosts')
    writeFileSync(knownHostsFile, `[127.0.0.1]:${port} ${hostPub}\n`, { mode: 0o600 })
    const configFile = join(base, 'ssh_config')
    writeFileSync(configFile, '', { mode: 0o600 })
    loopback.fixture = { configFile, knownHostsFile }
    loopback.identityFile = join(keyDir, 'id_ed25519')
    const sshdConfig = join(base, 'sshd_config')
    writeFileSync(sshdConfig, [
      'ListenAddress 127.0.0.1',
      `Port ${port}`,
      `HostKey ${join(keyDir, 'ssh_host_ed25519_key')}`,
      `PidFile ${join(base, 'sshd.pid')}`,
      'UsePAM no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PubkeyAuthentication yes',
      `AuthorizedKeysFile ${authorizedKeys}`,
      'StrictModes no',
      'LogLevel ERROR',
      'Subsystem sftp internal-sftp',
      '',
    ].join('\n'), { mode: 0o600 })
    const child = spawn(SSHD, ['-f', sshdConfig, '-D', '-e'], { stdio: ['ignore', 'ignore', 'pipe'] })
    loopback.sshd = child
    let stderrText = ''
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrText.length < 4096) stderrText += chunk.toString('utf8')
    })
    const deadline = Date.now() + 10_000
    let ready = false
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break
      if (await reachable(port)) {
        ready = true
        break
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    if (!ready) {
      const detail = stderrText.replace(/\s+/gu, ' ').slice(0, 300)
      throw new Error(`loopback sshd did not open its port${detail === '' ? '' : ': ' + detail}`)
    }
  } catch (error) {
    loopback.reason = error instanceof Error ? error.message : 'loopback sshd could not start'
    try {
      loopback.sshd?.kill('SIGTERM')
    } catch {
      // already gone
    }
    if (loopback.sshd !== undefined) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000)
        loopback.sshd!.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
    if (loopback.base !== undefined) {
      rmSync(loopback.base, { recursive: true, force: true })
      loopback.base = undefined
    }
  }
}

beforeAll(async () => {
  await startLoopback()
}, 30_000)

afterAll(async () => {
  try {
    loopback.sshd?.kill('SIGTERM')
  } catch {
    // already gone
  }
  if (loopback.sshd !== undefined) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000)
      loopback.sshd!.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
  if (loopback.base !== undefined) rmSync(loopback.base, { recursive: true, force: true })
})

describe('OpenSSH adapter against a real loopback sshd', () => {
  it('performs real SFTP list/stat/read/putNew and no-overwrite publish with an isolated config', async (context) => {
    if (loopback.reason !== undefined || loopback.port === undefined || loopback.fixture === undefined || loopback.fsRoot === undefined || loopback.identityFile === undefined) {
      context.skip(loopback.reason ?? 'loopback sshd unavailable')
      return
    }
    const port = createOpenSshPort({
      configFile: loopback.fixture.configFile,
      knownHostsFile: loopback.fixture.knownHostsFile,
      identityFile: loopback.identityFile,
      user: userInfo().username,
      host: '127.0.0.1',
      port: loopback.port,
    })
    const opened = await port.open({ host: '127.0.0.1', port: loopback.port })
    expect(opened.ok, opened.ok ? '' : opened.error.message).toBe(true)
    if (!opened.ok) return
    try {
      const handle: OpenSshHandle = opened.value
      const listed = await port.list(handle, loopback.fsRoot)
      expect(listed.ok).toBe(true)
      if (listed.ok) {
        const names = listed.value.map(entry => entry.name)
        expect(names).toEqual(expect.arrayContaining(['space dir', 'unicode-测试目录', 'literal\\name', 'deep']))
        expect(listed.value.find(entry => entry.name === 'space dir')?.dir).toBe(true)
      }
      const nested = await port.list(handle, join(loopback.fsRoot, 'deep', 'inner'))
      expect(nested).toEqual({ ok: true, value: [{ name: 'leaf.txt', dir: false }] })
      const read = await port.read(handle, join(loopback.fsRoot, 'deep', 'inner', 'leaf.txt'))
      expect(read.ok).toBe(true)
      if (read.ok) expect(Buffer.from(read.value).toString('utf8')).toBe('leaf\n')
      const publishedPath = join(loopback.fsRoot, 'published-through-ssh.txt')
      const published = await port.putNew(handle, publishedPath, Buffer.from('via-ssh\n'))
      expect(published.ok, published.ok ? '' : published.error.message).toBe(true)
      expect(readFileSync(publishedPath, 'utf8')).toBe('via-ssh\n')
      const again = await port.putNew(handle, publishedPath, Buffer.from('no-overwrite\n'))
      expect(again).toMatchObject({ ok: false, error: { code: 'already-exists' } })
      expect(readFileSync(publishedPath, 'utf8')).toBe('via-ssh\n')
      const executed = await port.exec(handle, ['printf', 'real-exec'])
      expect(executed.ok, executed.ok ? '' : executed.error.message).toBe(true)
      if (executed.ok) expect(executed.value.stdout).toBe('real-exec')
    } finally {
      await port.dispose()
      chmodSync(loopback.fsRoot, 0o700)
    }
  }, 30_000)
})
