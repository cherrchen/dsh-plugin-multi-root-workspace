/**
 * Streaming SHA-256 for files used by artifact and pack verification.
 *
 * @module scripts/lib/file-processing
 */

import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'

/**
 * Hash a file without retaining its body in memory.
 * @param file - file path.
 * @param maxBytes - optional inclusive size bound.
 * @returns lowercase SHA-256 hex digest.
 */
export function streamingFileSha256(file, maxBytes = Number.MAX_SAFE_INTEGER) {
  return new Promise((resolve, reject) => {
    const size = statSync(file).size
    if (size > maxBytes) {
      reject(new Error(`[file-processing] ${file} exceeds ${maxBytes} bytes`))
      return
    }
    const hash = createHash('sha256')
    const input = createReadStream(file)
    input.on('error', reject)
    input.on('data', chunk => hash.update(chunk))
    input.on('end', () => resolve(hash.digest('hex')))
  })
}
