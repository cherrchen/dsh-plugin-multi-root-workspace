#!/usr/bin/env node
/** Validate all required command results for one same-commit CI evidence file. */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { verifyFoundationEvidence } from './platform-lanes.mjs'

export function parseFoundationEvidenceLine(line) {
  const duplicateKeys = source => {
    let depth = 0
    let inString = false
    let escaped = false
    const keys = new Set()
    for (let index = 0; index < source.length; index++) {
      const char = source[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        if (depth === 1) {
          const start = index++
          while (index < source.length) {
            if (source[index] === '\\') { index += 2; continue }
            if (source[index++] === '"') break
          }
          const key = JSON.parse(source.slice(start, index))
          let cursor = index
          while (/\s/u.test(source[cursor] ?? '')) cursor++
          if (source[cursor] !== ':') throw new Error('Duplicate foundation command result')
          if (keys.has(key)) throw new Error('Duplicate foundation command result')
          keys.add(key)
          index--
          continue
        }
        inString = true
      } else if (char === '{' || char === '[') {
        depth++
      } else if (char === '}' || char === ']') {
        depth--
      }
    }
  }
  let start = line.indexOf('"commands"')
  if (start < 0) return JSON.parse(line)
  start = line.indexOf('{', start)
  if (start < 0) return JSON.parse(line)
  let depth = 0
  let inString = false
  let escaped = false
  let end = -1
  for (let index = start; index < line.length; index++) {
    const char = line[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') {
      depth--
      if (depth === 0) { end = index + 1; break }
    }
  }
  if (end < 0) throw new Error('Unterminated foundation commands object')
  duplicateKeys(line.slice(start, end))
  return JSON.parse(line)
}

export function readFoundationEvidence(path) {
  const lines = readFileSync(path, 'utf8').trim().split('\n')
  const records = lines.map((line, index) => {
    try { return parseFoundationEvidenceLine(line) } catch (error) { throw new Error(`Invalid foundation evidence line ${index + 1}: ${error.message}`) }
  })
  if (records.length !== 1) throw new Error(`Expected one foundation evidence record, got ${records.length}`)
  return records[0]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [path] = process.argv.slice(2)
  if (path === undefined) throw new Error('Usage: check-foundation.mjs <evidence.jsonl>')
  console.log(`Verified ${verifyFoundationEvidence(readFoundationEvidence(path), process.env.GITHUB_SHA)} required foundation commands`)
}
