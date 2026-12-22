/**
 * Portable streaming gzip+tar reader for `pnpm pack` archives.
 *
 * Indexing validates metadata without retaining member bodies. Bodies are read
 * or extracted on demand with bounded buffers. Expansion, member count, member
 * size, paths, types, duplicates and truncation are guarded; archive members
 * cannot create filesystem links or escape their extraction root.
 *
 * @module scripts/lib/tar
 */

import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, statSync } from 'node:fs'
import { once } from 'node:events'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { createGunzip } from 'node:zlib'

const BLOCK_SIZE = 512
const HIGH_WATER_MARK = 64 * 1024
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE)
const DEFAULT_LIMITS = Object.freeze({
  maxArchiveBytes: 512 * 1024 * 1024,
  maxExpansionRatio: 200,
  maxMemberBytes: 256 * 1024 * 1024,
  maxMembers: 100_000,
  maxPathBytes: 64 * 1024,
  maxExtendedBytes: 1024 * 1024,
})

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`[tar] ${name} must be a positive integer`)
  return value
}

function fieldText(buffer) {
  const end = buffer.indexOf(0)
  return buffer.subarray(0, end < 0 ? buffer.length : end).toString('utf8')
}

function octalField(buffer, label) {
  const text = buffer.toString('ascii').replace(/^[\0 ]+|[\0 ]+$/gu, '')
  if (text === '') return 0
  if (!/^[0-7]+$/u.test(text)) throw new Error(`[tar] invalid ${label} field`)
  const value = Number.parseInt(text, 8)
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`[tar] invalid ${label} field`)
  return value
}

function safeMemberPath(name, limits) {
  if (name === '' || name.includes('\\') || name.includes('\0') || isAbsolute(name)
    || /^[A-Za-z]:/u.test(name) || Buffer.byteLength(name) > limits.maxPathBytes) {
    throw new Error(`[tar] unsafe member path ${JSON.stringify(name)}`)
  }
  const normalized = name.replace(/\/+$/u, '')
  if (normalized.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`[tar] unsafe member path ${JSON.stringify(name)}`)
  }
  return normalized
}

function paxRecords(body) {
  const records = new Map()
  let cursor = 0
  while (cursor < body.length) {
    const space = body.indexOf(' ', cursor)
    if (space < 0) throw new Error('[tar] truncated pax record')
    const lengthText = body.subarray(cursor, space).toString('ascii')
    if (!/^\d+$/u.test(lengthText)) throw new Error('[tar] invalid pax record length')
    const length = Number(lengthText)
    const end = cursor + length
    if (!Number.isSafeInteger(length) || length <= space - cursor + 2 || end > body.length) {
      throw new Error('[tar] truncated pax record')
    }
    const record = body.subarray(space + 1, end - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals <= 0) throw new Error('[tar] invalid pax record')
    records.set(record.slice(0, equals), record.slice(equals + 1))
    cursor = end
  }
  if (records.has('linkpath') && records.get('linkpath') !== '') throw new Error('[tar] links are not allowed')
  if (records.has('size') && !/^\d+$/u.test(records.get('size'))) throw new Error('[tar] invalid pax size')
  return records
}

function limitsFor(options, compressedBytes) {
  const limits = { ...DEFAULT_LIMITS, ...options }
  for (const [name, value] of Object.entries(limits)) positiveInteger(value, name)
  const maxExpandedBytes = Math.min(limits.maxArchiveBytes,
    Math.max(HIGH_WATER_MARK, compressedBytes * limits.maxExpansionRatio))
  return { ...limits, maxExpandedBytes }
}

async function* expandedChunks(file, limits) {
  const input = createReadStream(file, { highWaterMark: HIGH_WATER_MARK })
  const gzip = createGunzip()
  let bytes = 0
  input.pipe(gzip)
  input.on('error', error => gzip.destroy(error))
  try {
    for await (const chunk of gzip) {
      bytes += chunk.length
      if (bytes > limits.maxExpandedBytes) {
        throw new Error(`[tar] archive exceeds expansion limit (${limits.maxExpandedBytes} bytes)`)
      }
      yield chunk
    }
  } finally {
    input.destroy()
    gzip.destroy()
  }
}

/** Sequential cursor over expanded input; only one gzip chunk is retained. */
class ExpandedInput {
  constructor(file, limits) {
    this.iterator = expandedChunks(file, limits)[Symbol.asyncIterator]()
    this.limits = limits
    this.chunk = Buffer.alloc(0)
    this.chunkOffset = 0
    this.consumed = 0
  }

  async fill() {
    while (this.chunkOffset === this.chunk.length) {
      const next = await this.iterator.next()
      if (next.done === true) return false
      this.chunk = next.value
      this.chunkOffset = 0
    }
    return true
  }

  async read(size, allowEof = false) {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.limits.maxExtendedBytes) {
      throw new Error(`[tar] bounded read exceeds ${this.limits.maxExtendedBytes} bytes`)
    }
    const result = Buffer.allocUnsafe(size)
    let copied = 0
    while (copied < size) {
      if (!await this.fill()) {
        if (allowEof && copied === 0) return undefined
        throw new Error('[tar] truncated archive')
      }
      const take = Math.min(size - copied, this.chunk.length - this.chunkOffset)
      this.chunk.copy(result, copied, this.chunkOffset, this.chunkOffset + take)
      copied += take
      this.chunkOffset += take
      this.consumed += take
    }
    return result
  }

  async skip(size) {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('[tar] invalid skip size')
    let remaining = size
    while (remaining > 0) {
      if (!await this.fill()) throw new Error('[tar] truncated archive')
      const take = Math.min(remaining, this.chunk.length - this.chunkOffset)
      remaining -= take
      this.chunkOffset += take
      this.consumed += take
    }
  }

  async *bytes(size) {
    let remaining = size
    while (remaining > 0) {
      if (!await this.fill()) throw new Error('[tar] truncated archive')
      const take = Math.min(remaining, this.chunk.length - this.chunkOffset)
      yield this.chunk.subarray(this.chunkOffset, this.chunkOffset + take)
      remaining -= take
      this.chunkOffset += take
      this.consumed += take
    }
  }

  async drainZeros() {
    while (await this.fill()) {
      const rest = this.chunk.subarray(this.chunkOffset)
      if (rest.some(byte => byte !== 0)) throw new Error('[tar] nonzero data after archive terminator')
      this.chunkOffset = this.chunk.length
      this.consumed += rest.length
    }
  }

  async close() {
    await this.iterator.return()
  }
}

function addMember(members, entry, limits) {
  if (members.size >= limits.maxMembers) throw new Error('[tar] too many archive members')
  if (members.has(entry.name)) throw new Error(`[tar] duplicate member ${entry.name}`)
  const parts = entry.name.split('/')
  for (let index = 1; index < parts.length; index += 1) {
    const parent = parts.slice(0, index).join('/')
    if (members.has(parent) && members.get(parent).type !== '5') {
      throw new Error(`[tar] member ${entry.name} has a non-directory parent`)
    }
  }
  if (entry.type === '5') {
    for (const name of members.keys()) {
      if (name.startsWith(`${entry.name}/`)) throw new Error(`[tar] directory ${entry.name} conflicts with a member`)
    }
  }
  members.set(entry.name, entry)
}

async function indexArchive(file, limits) {
  const input = new ExpandedInput(file, limits)
  const members = new Map()
  let pending
  try {
    while (true) {
      const header = await input.read(BLOCK_SIZE, true)
      if (header === undefined) throw new Error('[tar] missing archive terminator')
      if (header.equals(ZERO_BLOCK)) {
        const second = await input.read(BLOCK_SIZE, true)
        if (second === undefined || !second.equals(ZERO_BLOCK)) throw new Error('[tar] truncated archive terminator')
        await input.drainZeros()
        break
      }
      const checksum = octalField(header.subarray(148, 156), 'checksum')
      let actual = 0
      for (let index = 0; index < BLOCK_SIZE; index += 1) {
        actual += index >= 148 && index < 156 ? 32 : header[index]
      }
      if (checksum !== actual) throw new Error('[tar] invalid header checksum')
      const type = String.fromCharCode(header[156])
      if (!['0', '5', 'x', 'g', 'L'].includes(type)) throw new Error(`[tar] unsupported member type ${JSON.stringify(type)}`)
      const mode = octalField(header.subarray(100, 108), 'mode') & 0o777
      let size = octalField(header.subarray(124, 136), 'size')
      let name = safeMemberPath(fieldText(header.subarray(0, 100)), limits)
      const prefix = fieldText(header.subarray(345, 500))
      if (prefix !== '') name = safeMemberPath(`${prefix}/${name}`, limits)
      if (size > limits.maxMemberBytes) throw new Error(`[tar] member ${name} exceeds ${limits.maxMemberBytes} bytes`)
      const offset = input.consumed
      if (type === 'x' || type === 'g' || type === 'L') {
        if (size > limits.maxExtendedBytes) throw new Error('[tar] extended header exceeds its size limit')
        const body = await input.read(size)
        if (type === 'L') {
          pending = { name: safeMemberPath(fieldText(body), limits) }
        } else if (type === 'g') {
          const records = paxRecords(body)
          if (records.has('path')) throw new Error('[tar] global pax paths are not supported')
        } else {
          const records = paxRecords(body)
          pending = {
            name: records.has('path') ? safeMemberPath(records.get('path'), limits) : undefined,
            size: records.has('size') ? Number(records.get('size')) : undefined,
          }
        }
      } else {
        if (type === '5' && size !== 0) throw new Error(`[tar] directory ${name} has a body`)
        if (pending?.name !== undefined) name = pending.name
        if (pending?.size !== undefined) size = pending.size
        pending = undefined
        if (!Number.isSafeInteger(size) || size > limits.maxMemberBytes) throw new Error(`[tar] invalid size for ${name}`)
        addMember(members, { name, size, offset, type, mode }, limits)
        await input.skip(size)
      }
      const padding = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
      if (padding > 0) await input.read(padding)
    }
    if (pending !== undefined) throw new Error('[tar] extended header has no following member')
    return members
  } finally {
    await input.close()
  }
}

export class TarGzReader {
  constructor(file, options = {}) {
    this.file = resolve(file)
    this.limits = limitsFor(options, statSync(this.file).size)
    this.members = new Map()
  }

  async open() {
    this.members = await indexArchive(this.file, this.limits)
    return this
  }

  has(name) {
    return this.members.has(name)
  }

  keys() {
    return this.members.keys()
  }

  get size() {
    return this.members.size
  }

  /**
   * Yield every member with its body in one sequential pass over the archive.
   * Bodies are retained one member at a time, never across members.
   */
  async *contents(options = {}) {
    const maxBytes = options.maxBytes ?? this.limits.maxArchiveBytes
    positiveInteger(maxBytes, 'maxBytes')
    const entries = [...this.members.values()].sort((left, right) => left.offset - right.offset)
    const input = new ExpandedInput(this.file, this.limits)
    let total = 0
    try {
      for (const entry of entries) {
        if (entry.type === '5') {
          yield { entry, content: Buffer.alloc(0) }
          continue
        }
        await input.skip(entry.offset - input.consumed)
        total += entry.size
        if (total > maxBytes) throw new Error(`[tar] archive read exceeds ${maxBytes} bytes`)
        const chunks = []
        for await (const chunk of input.bytes(entry.size)) chunks.push(chunk)
        yield { entry, content: Buffer.concat(chunks, entry.size) }
      }
    } finally {
      await input.close()
    }
  }

  async read(name, options = {}) {
    const entry = this.members.get(name)
    if (entry === undefined) throw new Error(`[tar] no member named ${name}`)
    if (entry.type === '5') return Buffer.alloc(0)
    const maxBytes = options.maxBytes ?? entry.size
    if (!Number.isSafeInteger(maxBytes) || maxBytes < entry.size || maxBytes > this.limits.maxMemberBytes) {
      throw new Error(`[tar] member ${name} exceeds its read limit`)
    }
    const input = new ExpandedInput(this.file, this.limits)
    try {
      await input.skip(entry.offset)
      const chunks = []
      let total = 0
      for await (const chunk of input.bytes(entry.size)) {
        total += chunk.length
        if (total > maxBytes) throw new Error(`[tar] member ${name} exceeds its read limit`)
        chunks.push(chunk)
      }
      return Buffer.concat(chunks, total)
    } finally {
      await input.close()
    }
  }

  async extractTo(directory, options = {}) {
    const root = resolve(directory)
    mkdirSync(root, { recursive: true })
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error(`[tar] unsafe extraction root ${root}`)
    const maxBytes = options.maxBytes ?? this.limits.maxArchiveBytes
    positiveInteger(maxBytes, 'maxBytes')
    let total = 0
    const input = new ExpandedInput(this.file, this.limits)
    try {
      for (const entry of this.members.values()) {
        const target = resolve(root, entry.name)
        const rel = relative(root, target)
        if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          throw new Error(`[tar] unsafe extraction path ${entry.name}`)
        }
        if (entry.type === '5') {
          mkdirSync(target, { recursive: true })
          if (lstatSync(target).isSymbolicLink() || !lstatSync(target).isDirectory()) {
            throw new Error(`[tar] unsafe extraction directory ${entry.name}`)
          }
          continue
        }
        total += entry.size
        if (total > maxBytes) throw new Error(`[tar] extraction exceeds ${maxBytes} bytes`)
        await input.skip(entry.offset - input.consumed)
        let parent = dirname(target)
        while (parent !== root) {
          if (existsSync(parent) && (!lstatSync(parent).isDirectory() || lstatSync(parent).isSymbolicLink())) {
            throw new Error(`[tar] unsafe extraction parent for ${entry.name}`)
          }
          mkdirSync(parent, { recursive: true })
          parent = dirname(parent)
        }
        const output = createWriteStream(target, { flags: 'wx' })
        const finished = once(output, 'finish')
        const closed = once(output, 'close')
        closed.catch(() => {})
        output.on('error', error => finished.reject(error))
        try {
          for await (const chunk of input.bytes(entry.size)) {
            if (!output.write(chunk)) await once(output, 'drain')
          }
          output.end()
          await finished
          await closed
        } catch (error) {
          output.destroy()
          await closed.catch(() => {})
          throw error
        }
      }
      return total
    } finally {
      await input.close()
    }
  }
}

/** Open and validate a tarball index without retaining member bodies. */
export async function openTarGz(file, options = {}) {
  return new TarGzReader(file, options).open()
}
