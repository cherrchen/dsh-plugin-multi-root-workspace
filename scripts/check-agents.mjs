#!/usr/bin/env node
// Deterministic AGENTS.md budget gate. The policy lives in
// .agent/docs-policy/agents.json; the token estimate is advisory, while bytes,
// effective lines, per-line bytes, HTML comments, and nested AGENTS.md are hard.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const home = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const option = (key, fallback) => {
  const i = args.indexOf(key)
  if (i < 0) return fallback
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw Error(`Missing ${key} value`)
  return args[i + 1]
}

const root = path.resolve(option('--root', home))
const json = args.includes('--json')
const policyPath = path.join(root, '.agent/docs-policy/agents.json')
const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'))
const rel = policy.path ?? 'AGENTS.md'
const target = path.join(root, rel)
const errors = []
const warnings = []

if (policy.version !== 1) errors.push('agents policy version must be 1')
if (!Number.isInteger(policy.maxBytes) || policy.maxBytes <= 0) errors.push('maxBytes must be a positive integer')
if (!Number.isInteger(policy.maxEffectiveLines) || policy.maxEffectiveLines <= 0) errors.push('maxEffectiveLines must be a positive integer')
if (!Number.isInteger(policy.maxLineBytes) || policy.maxLineBytes <= 0) errors.push('maxLineBytes must be a positive integer')
if (!Number.isInteger(policy.tokenEstimate?.warnAbove) || policy.tokenEstimate.warnAbove <= 0) errors.push('tokenEstimate.warnAbove must be a positive integer')

if (!fs.existsSync(target)) {
  errors.push(`missing ${rel}`)
} else {
  const bytes = fs.readFileSync(target)
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
  // Treat CRLF, LF, and CR as line terminators so a CR-only file cannot hide
  // lines from the budget.
  const lines = text.split(/\r\n|\r|\n/)
  const effectiveLines = lines.filter((line) => line.trim().length > 0).length
  const lineBytes = lines.map((line) => Buffer.byteLength(line, 'utf8'))
  const maxLineBytes = lineBytes.reduce((max, value) => Math.max(max, value), 0)

  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1
    else other += 1
  }
  const tokenEstimate = cjk + Math.ceil(other / 4)

  if (bytes.length > policy.maxBytes) errors.push(`${rel}: ${bytes.length} bytes exceeds ${policy.maxBytes}`)
  if (effectiveLines > policy.maxEffectiveLines) errors.push(`${rel}: ${effectiveLines} effective lines exceeds ${policy.maxEffectiveLines}`)
  if (maxLineBytes > policy.maxLineBytes) errors.push(`${rel}: longest line is ${maxLineBytes} bytes, exceeds ${policy.maxLineBytes}`)
  if (policy.forbidHtmlComments && /<!--/.test(text)) errors.push(`${rel}: HTML comments are not allowed (hidden content)`)
  if (policy.tokenEstimate && tokenEstimate > policy.tokenEstimate.warnAbove) {
    warnings.push(`${rel}: estimated ${tokenEstimate} tokens exceeds advisory ${policy.tokenEstimate.warnAbove}`)
  }

  if (policy.forbidNestedAgents) {
    if (fs.lstatSync(root).isSymbolicLink()) errors.push(`AGENTS scan root is a symlink: ${root}`)
    const skip = new Set(['.git', 'node_modules', 'lib', 'coverage', '.dsh-smoke', '.test-logs', '.pnpm-store'])
    const found = []
    const symlinks = []
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue
        const full = path.join(dir, entry.name)
        const relative = path.relative(root, full)
        if (entry.isSymbolicLink()) {
          symlinks.push(relative)
          continue
        }
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && entry.name === 'AGENTS.md' && relative !== rel) found.push(relative)
      }
    }
    walk(root)
    for (const link of symlinks) errors.push(`symlink in AGENTS scan: ${link}`)
    for (const nested of found) errors.push(`nested always-loaded file: ${nested}`)
  }

  if (json) {
    console.log(JSON.stringify({
      path: rel,
      bytes: bytes.length,
      maxBytes: policy.maxBytes,
      effectiveLines,
      maxEffectiveLines: policy.maxEffectiveLines,
      maxLineBytes,
      maxLineBytesLimit: policy.maxLineBytes,
      tokenEstimate,
      tokenWarnAbove: policy.tokenEstimate?.warnAbove,
      warnings,
      errors,
    }, null, 2))
  } else {
    console.log(`[agents] ${rel}: ${bytes.length}/${policy.maxBytes} bytes, ${effectiveLines}/${policy.maxEffectiveLines} effective lines, longest line ${maxLineBytes}/${policy.maxLineBytes} bytes, ~${tokenEstimate} tokens (warn ${policy.tokenEstimate?.warnAbove})`)
    for (const warning of warnings) console.warn(`[agents] warning: ${warning}`)
    for (const error of errors) console.error(`[agents] error: ${error}`)
    if (errors.length === 0) console.log('[agents] budget passed')
  }
}

process.exitCode = errors.length > 0 ? 1 : 0
