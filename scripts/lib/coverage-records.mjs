/** Streaming reader for Istanbul top-level file -> coverage objects. */
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'

function isWhitespace(character) {
  return character === ' ' || character === '\n' || character === '\r' || character === '\t'
}

/**
 * Yield one top-level value at a time without retaining the enclosing map.
 * Each file record is bounded by that record's size; groups are never buffered.
 */
export async function* readCoverageRecords(path) {
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  let mode = 'key'
  let escaped = false
  let depth = 0
  let token = ''
  let sawValue = false
  let done = false
  let fileKey
  try {
    for await (const line of lines) {
      for (let index = 0; index < line.length; index += 1) {
        const character = line[index]
        if (mode === 'key') {
          if (isWhitespace(character)) continue
          if (character === '{') { mode = 'between'; continue }
          if (character === '}') { done = true; break }
          throw new Error('[coverage] invalid raw coverage object')
        }
        if (mode === 'between') {
          if (isWhitespace(character)) continue
          if (character === ',') continue
          if (character === '}') { done = true; break }
          if (character !== '"') throw new Error('[coverage] expected a file name string')
          token = character
          mode = 'key-string'
          continue
        }
        if (mode === 'key-string') {
          token += character
          if (escaped) escaped = false
          else if (character === '\\') escaped = true
          else if (character === '"') {
            fileKey = JSON.parse(token)
            if (typeof fileKey !== 'string' || fileKey === '') throw new Error('[coverage] empty file identity')
            mode = 'colon'
          }
          continue
        }
        if (mode === 'colon') {
          if (isWhitespace(character)) continue
          if (character !== ':') throw new Error('[coverage] expected a colon after file name')
          mode = 'value'
          depth = 0
          token = ''
          escaped = false
          sawValue = false
          continue
        }
        if (mode === 'value' || mode === 'value-string') {
          if (sawValue && depth === 0 && (isWhitespace(character) || character === ',' || character === '}')) {
            yield [fileKey, JSON.parse(token)]
            sawValue = false
            token = ''
            mode = 'between'
            if (character === '}') done = true
            continue
          }
          if (depth === 0 && isWhitespace(character)) continue
          token += character
          if (mode === 'value-string') {
            if (escaped) escaped = false
            else if (character === '\\') escaped = true
            else if (character === '"') mode = 'value'
            continue
          }
          if (character === '"') { mode = 'value-string'; escaped = false; continue }
          if (character === '{' || character === '[') depth += 1
          else if (character === '}' || character === ']') depth -= 1
          sawValue = true
        }
      }
      if (done) break
    }
    if (!done || mode !== 'between') throw new Error('[coverage] unterminated or empty raw coverage object')
  } finally {
    lines.close()
  }
}
