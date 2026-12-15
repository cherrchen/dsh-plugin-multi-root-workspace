/**
 * Persistent, content-addressed TypeScript parse cache for the import gate.
 * Cache records are disposable: malformed or truncated state is ignored and
 * the caller reparses the affected sources. Every invocation still rebuilds
 * and checks the complete graph.
 *
 * @module scripts/lib/import-graph-cache
 */

import { createHash } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Compact record: [relative path, content SHA-256, static edges, dynamic edges]. */
const isRecord = value => Array.isArray(value) && value.length === 4
  && typeof value[0] === 'string' && typeof value[1] === 'string' && /^[a-f0-9]{64}$/u.test(value[1])
  && Array.isArray(value[2]) && value[2].every(edge => Array.isArray(edge) && edge.length === 2
    && typeof edge[0] === 'string' && typeof edge[1] === 'boolean')
  && Array.isArray(value[3]) && value[3].every(specifier => typeof specifier === 'string')

/**
 * Validate the complete record set before accepting any cache hit.
 * @param payload - decoded cache state.
 * @returns whether all records have the compact, valid shape.
 */
export function validImportGraphCache(payload) {
  return payload !== null && typeof payload === 'object'
    && payload.version === 1
    && payload.recordVersion === 3
    && typeof payload.identity === 'string'
    && Array.isArray(payload.records)
    && (payload.hitCount === undefined || (Number.isSafeInteger(payload.hitCount) && payload.hitCount >= 0))
    && payload.records.every(isRecord)
    && typeof payload.checksum === 'string'
    && payload.checksum === createHash('sha256').update(JSON.stringify(payload.records)).digest('hex')
}

/**
 * Read bounded cache state. Missing, oversized, corrupt and incompatible files
 * are cache misses rather than gate failures.
 *
 * `maxBytes` bounds one cache file, not the on-disk artifact cache capacity.
 * The file is opened, sized with `fstat`, rejected before allocation when it
 * exceeds the bound, and read into an exact-sized buffer. A truncated or grown
 * file is a miss, never a partial parse.
 * @param file - cache path.
 * @param maxBytes - maximum accepted serialized size for this file.
 * @returns validated payload, or `undefined`.
 */
export function readImportGraphCache(file, maxBytes) {
  let descriptor
  try {
    descriptor = openSync(file, 'r')
    const stats = fstatSync(descriptor)
    if (!stats.isFile() || stats.size <= 0 || stats.size > maxBytes) return undefined
    const bytes = Buffer.alloc(stats.size)
    let offset = 0
    while (offset < stats.size) {
      const read = readSync(descriptor, bytes, offset, stats.size - offset, offset)
      if (read === 0) return undefined
      offset += read
    }
    // A file that grew after fstat would make the parsed snapshot incomplete.
    if (readSync(descriptor, Buffer.alloc(1), 0, 1, stats.size) === 1) return undefined
    const payload = JSON.parse(bytes.toString('utf8'))
    return validImportGraphCache(payload) ? payload : undefined
  } catch {
    return undefined
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

/**
 * Atomically replace cache state without ever exceeding the configured bound.
 * @param file - cache path.
 * @param payload - cache identity and compact records.
 * @param maxBytes - maximum serialized size.
 * @returns whether state was written.
 */
export function writeImportGraphCache(file, payload, maxBytes) {
  let temporary
  try {
    const serialized = `${JSON.stringify({ ...payload, recordVersion: 3, hitCount: payload.hitCount ?? 0, checksum: createHash('sha256').update(JSON.stringify(payload.records)).digest('hex') })}\n`
    if (Buffer.byteLength(serialized) > maxBytes) return false
    mkdirSync(dirname(file), { recursive: true })
    temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, serialized)
    renameSync(temporary, file)
    return true
  } catch {
    if (temporary !== undefined) {
      try { rmSync(temporary, { force: true }) } catch { /* best-effort cleanup of a failed write */ }
    }
    return false
  }
}
