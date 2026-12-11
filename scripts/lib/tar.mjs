/**
 * Portable gzip+tar reader for `pnpm pack` archives.
 *
 * A minimal implementation covers ustar, GNU longnames and pax paths — every
 * shape a package tarball uses. It reads into memory because the checks need
 * every member's bytes anyway; no GNU `tar` dependency keeps Windows CI equal
 * to POSIX.
 *
 * @module scripts/lib/tar
 */

import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

/** Parse one pax extended-header body for its `path=` record. */
function paxPathOf(body) {
  const text = body.toString('utf8')
  let cursor = 0
  while (cursor < text.length) {
    const space = text.indexOf(' ', cursor)
    if (space < 0) break
    const length = Number.parseInt(text.slice(cursor, space), 10)
    if (!Number.isFinite(length) || length <= 0) break
    const record = text.slice(space + 1, cursor + length - 1)
    cursor += length
    if (record.startsWith('path=')) return record.slice(5)
  }
  return undefined
}

/**
 * Read a gzip+tar file into a member map.
 * @param file - tarball path.
 * @returns `Map<name, Buffer>`.
 */
export function readTarGz(file) {
  const data = gunzipSync(readFileSync(file))
  const entries = new Map()
  let offset = 0
  let pendingName
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8)
    const type = String.fromCharCode(header[156])
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '')
    const body = data.subarray(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') { pendingName = paxPathOf(body); continue }
    if (type === 'L') { pendingName = body.toString('utf8').replace(/\0.*$/s, ''); continue }
    const full = pendingName ?? (prefix === '' ? name : `${prefix}/${name}`)
    pendingName = undefined
    entries.set(full, body)
  }
  return entries
}
