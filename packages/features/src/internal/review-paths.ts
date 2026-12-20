/** Universal path geometry and SHA-1 helpers for Auto Review features (no Node imports). */

import { isAbsolutePath, isPathUnder } from '@dsh-plugin-multi-root-workspace/domain'
import type { Platform } from './contracts.ts'

export function reviewIsAbsolute(path: string, platform: Platform): boolean {
  return isAbsolutePath(path, platform)
}

function normalizePosix(path: string): string {
  const absolute = path.startsWith('/')
  const stack: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop()
      else if (!absolute) stack.push('..')
      continue
    }
    stack.push(part)
  }
  const body = stack.join('/')
  if (absolute) return body.length === 0 ? '/' : `/${body}`
  return body
}

function normalizeWin32(path: string): string {
  const drive = /^([A-Za-z]):[\\/]/.exec(path)
  const root = drive === null ? '' : `${drive[1]}:\\`
  const rest = drive === null ? path : path.slice(3)
  const stack: string[] = []
  for (const part of rest.split(/[\\/]+/u)) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length > 0) stack.pop()
      continue
    }
    stack.push(part)
  }
  const body = stack.join('\\')
  if (root.length > 0) return body.length === 0 ? root : `${root}${body}`
  return body
}

export function normalizeReviewPath(path: string, platform: Platform): string {
  return platform === 'win32' ? normalizeWin32(path) : normalizePosix(path)
}

export function resolveReviewPath(base: string, value: string, platform: Platform): string {
  if (reviewIsAbsolute(value, platform)) return normalizeReviewPath(value, platform)
  if (platform === 'win32') {
    const normalizedBase = normalizeReviewPath(base, platform)
    const joined = normalizedBase.endsWith('\\') ? `${normalizedBase}${value}` : `${normalizedBase}\\${value}`
    return normalizeWin32(joined)
  }
  const normalizedBase = normalizeReviewPath(base, platform)
  const joined = normalizedBase === '/' ? `/${value}` : `${normalizedBase}/${value}`
  return normalizePosix(joined)
}

export function reviewPathUnder(root: string, candidate: string, platform: Platform): boolean {
  return isPathUnder(candidate, root, platform)
}

export function sameReviewPath(left: string, right: string, platform: Platform): boolean {
  return isPathUnder(left, right, platform) && isPathUnder(right, left, platform)
}

function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) {
      bytes.push(code)
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        const point = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
        bytes.push(
          0xf0 | (point >> 18),
          0x80 | ((point >> 12) & 0x3f),
          0x80 | ((point >> 6) & 0x3f),
          0x80 | (point & 0x3f),
        )
        index += 1
      } else {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
      }
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
  }
  return Uint8Array.from(bytes)
}

function rotateLeft(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0
}

/** Pure SHA-1 over UTF-8 text, lowercase hex. Used only to compare upstream native change digests. */
export function sha1Hex(text: string): string {
  const input = utf8Bytes(text)
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(input)
  padded[input.length] = 0x80
  const bitLength = input.length * 8
  const high = Math.floor(bitLength / 0x100000000)
  const low = bitLength >>> 0
  const offset = paddedLength - 8
  padded[offset] = (high >>> 24) & 0xff
  padded[offset + 1] = (high >>> 16) & 0xff
  padded[offset + 2] = (high >>> 8) & 0xff
  padded[offset + 3] = high & 0xff
  padded[offset + 4] = (low >>> 24) & 0xff
  padded[offset + 5] = (low >>> 16) & 0xff
  padded[offset + 6] = (low >>> 8) & 0xff
  padded[offset + 7] = low & 0xff

  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const words = new Uint32Array(80)
  for (let block = 0; block < paddedLength; block += 64) {
    for (let index = 0; index < 16; index += 1) {
      const position = block + index * 4
      words[index] = (
        (padded[position]! << 24)
        | (padded[position + 1]! << 16)
        | (padded[position + 2]! << 8)
        | padded[position + 3]!
      ) >>> 0
    }
    for (let index = 16; index < 80; index += 1) {
      words[index] = rotateLeft(
        words[index - 3]! ^ words[index - 8]! ^ words[index - 14]! ^ words[index - 16]!,
        1,
      )
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    for (let index = 0; index < 80; index += 1) {
      let f: number
      let k: number
      if (index < 20) {
        f = (b & c) | (~b & d)
        k = 0x5a827999
      } else if (index < 40) {
        f = b ^ c ^ d
        k = 0x6ed9eba1
      } else if (index < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = b ^ c ^ d
        k = 0xca62c1d6
      }
      const temp = (rotateLeft(a, 5) + f + e + k + words[index]!) >>> 0
      e = d
      d = c
      c = rotateLeft(b, 30)
      b = a
      a = temp
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
  }
  return [h0, h1, h2, h3, h4]
    .map(word => (word >>> 0).toString(16).padStart(8, '0'))
    .join('')
}
