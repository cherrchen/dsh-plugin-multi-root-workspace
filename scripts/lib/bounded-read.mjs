/** Exact-sized, fstat-bounded reads shared by engineering gateways. */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

export function readBounded(file, maxBytes) {
  const descriptor = openSync(file, 'r')
  try {
    const size = fstatSync(descriptor).size
    if (size > maxBytes) throw new Error(`engineering input exceeds ${maxBytes} bytes: ${file}`)
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const count = readSync(descriptor, bytes, offset, size - offset, offset)
      if (count === 0) throw new Error(`engineering input changed while reading: ${file}`)
      offset += count
    }
    return bytes
  } finally {
    closeSync(descriptor)
  }
}
