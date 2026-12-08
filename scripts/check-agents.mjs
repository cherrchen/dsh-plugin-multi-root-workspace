#!/usr/bin/env node
// Deterministic AGENTS.md budget gate. The policy lives in
// .agent/docs-policy/agents.json; the token estimate is advisory, while bytes,
// effective lines, per-line bytes, HTML comments, symlinks, and nested
// AGENTS.md are hard. .agent/docs-policy/agents-baseline.json is the policy
// floor: the checker rejects a weaker policy unless the baseline records an
// explicit maintainer authorization. CI also compares the baseline with the
// PR base so a relaxed baseline cannot pass unnoticed.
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
const baselinePath = path.join(root, '.agent/docs-policy/agents-baseline.json')
const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'))
const rel = policy.path ?? 'AGENTS.md'
const target = path.join(root, rel)
const errors = []
const warnings = []

const positiveInteger = (value) => Number.isInteger(value) && value > 0
const stringArray = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.length > 0)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function validateShape(value, label) {
  if (value.version !== 1) errors.push(`${label} version must be 1`)
  if (typeof value.path !== 'string' || value.path.length === 0) errors.push(`${label} path must be a non-empty string`)
  for (const key of ['maxBytes', 'maxEffectiveLines', 'maxLineBytes']) {
    if (!positiveInteger(value[key])) errors.push(`${label} ${key} must be a positive integer`)
  }
  if (!positiveInteger(value.tokenEstimate?.warnAbove)) errors.push(`${label} tokenEstimate.warnAbove must be a positive integer`)
  if (typeof value.tokenEstimate?.method !== 'string' || value.tokenEstimate.method.length === 0) errors.push(`${label} tokenEstimate.method must be a non-empty string`)
  if (typeof value.effectiveLineDefinition !== 'string' || value.effectiveLineDefinition.length === 0) errors.push(`${label} effectiveLineDefinition must be a non-empty string`)
  for (const key of ['forbidNestedAgents', 'forbidHtmlComments']) {
    if (typeof value[key] !== 'boolean') errors.push(`${label} ${key} must be boolean`)
  }
  if (typeof value.scan !== 'object' || value.scan === null) errors.push(`${label} scan must be an object`)
  if (typeof value.scan?.root !== 'string' || value.scan.root.length === 0) errors.push(`${label} scan.root must be a non-empty string`)
  if (!stringArray(value.scan?.exclude)) errors.push(`${label} scan.exclude must be an array of non-empty strings`)
  if (typeof value.scan?.rejectSymlinks !== 'boolean') errors.push(`${label} scan.rejectSymlinks must be boolean`)
}

function readBaseline(file, label) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    validateShape(value, label)
    if (label === 'agents baseline') {
      if (typeof value.established !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.established)) errors.push(`${label} established must be YYYY-MM-DD`)
      if (!Array.isArray(value.authorizations)) {
        errors.push(`${label} authorizations must be an array`)
        value.authorizations = []
      }
      for (const [i, auth] of value.authorizations.entries()) {
        const at = `${label} authorizations[${i}]`
        if (typeof auth?.field !== 'string' || auth.field.length === 0) errors.push(`${at}.field must be a non-empty string`)
        if (!Object.hasOwn(auth ?? {}, 'value')) errors.push(`${at}.value is required`)
        if (typeof auth?.approvedBy !== 'string' || auth.approvedBy.length === 0) errors.push(`${at}.approvedBy must be a non-empty string`)
        if (typeof auth?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(auth.date)) errors.push(`${at}.date must be YYYY-MM-DD`)
        if (typeof auth?.reason !== 'string' || auth.reason.length === 0) errors.push(`${at}.reason must be a non-empty string`)
      }
    }
    return value
  } catch (error) {
    errors.push(`missing or invalid ${label}: ${error.message}`)
    return null
  }
}

const baseline = readBaseline(baselinePath, 'agents baseline')

function authorizationsFor(floor) {
  return Array.isArray(floor?.authorizations) ? floor.authorizations : []
}

function comparePolicy(current, floor, label, authorizationSource = floor) {
  if (!current || !floor) return
  const authorizations = authorizationsFor(authorizationSource)
  const authorized = (field, value) => authorizations.find((auth) => auth.field === field && same(auth.value, value))

  const relax = (field, currentValue, floorValue) => {
    const auth = authorized(field, currentValue)
    if (auth) {
      warnings.push(`authorized policy relaxation${label}: ${field} = ${JSON.stringify(currentValue)} (${auth.approvedBy}, ${auth.date})`)
    } else {
      errors.push(`policy relaxation${label}: ${field} = ${JSON.stringify(currentValue)} is weaker than baseline ${JSON.stringify(floorValue)}; add a baseline authorization`)
    }
  }

  if (current.path !== floor.path) relax('path', current.path, floor.path)
  for (const key of ['maxBytes', 'maxEffectiveLines', 'maxLineBytes']) {
    if (positiveInteger(current[key]) && positiveInteger(floor[key]) && current[key] > floor[key]) relax(key, current[key], floor[key])
  }
  if (positiveInteger(current.tokenEstimate?.warnAbove) && positiveInteger(floor.tokenEstimate?.warnAbove) && current.tokenEstimate.warnAbove > floor.tokenEstimate.warnAbove) {
    relax('tokenEstimate.warnAbove', current.tokenEstimate.warnAbove, floor.tokenEstimate.warnAbove)
  }
  if (current.tokenEstimate?.method !== floor.tokenEstimate?.method) relax('tokenEstimate.method', current.tokenEstimate?.method, floor.tokenEstimate?.method)
  if (current.effectiveLineDefinition !== floor.effectiveLineDefinition) relax('effectiveLineDefinition', current.effectiveLineDefinition, floor.effectiveLineDefinition)
  for (const key of ['forbidNestedAgents', 'forbidHtmlComments']) {
    if (floor[key] === true && current[key] !== true) relax(key, current[key], floor[key])
  }
  if (current.scan?.root !== floor.scan?.root) relax('scan.root', current.scan?.root, floor.scan?.root)
  if (floor.scan?.rejectSymlinks === true && current.scan?.rejectSymlinks !== true) relax('scan.rejectSymlinks', current.scan?.rejectSymlinks, floor.scan.rejectSymlinks)
  const floorExclude = new Set(Array.isArray(floor.scan?.exclude) ? floor.scan.exclude : [])
  for (const entry of Array.isArray(current.scan?.exclude) ? current.scan.exclude : []) {
    if (!floorExclude.has(entry)) relax('scan.exclude', entry, [...floorExclude])
  }
}

validateShape(policy, 'agents policy')
if (baseline) comparePolicy(policy, baseline, '', baseline)

const baseBaselinePath = option('--base-baseline', null)
if (baseBaselinePath) {
  const base = readBaseline(path.resolve(baseBaselinePath), 'base agents baseline')
  if (baseline && base) comparePolicy(baseline, base, ' against PR base', baseline)
}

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

  if (positiveInteger(policy.maxBytes) && bytes.length > policy.maxBytes) errors.push(`${rel}: ${bytes.length} bytes exceeds ${policy.maxBytes}`)
  if (positiveInteger(policy.maxEffectiveLines) && effectiveLines > policy.maxEffectiveLines) errors.push(`${rel}: ${effectiveLines} effective lines exceeds ${policy.maxEffectiveLines}`)
  if (positiveInteger(policy.maxLineBytes) && maxLineBytes > policy.maxLineBytes) errors.push(`${rel}: longest line is ${maxLineBytes} bytes, exceeds ${policy.maxLineBytes}`)
  if (policy.forbidHtmlComments && /<!--/.test(text)) errors.push(`${rel}: HTML comments are not allowed (hidden content)`)
  if (policy.tokenEstimate && tokenEstimate > policy.tokenEstimate.warnAbove) {
    warnings.push(`${rel}: estimated ${tokenEstimate} tokens exceeds advisory ${policy.tokenEstimate.warnAbove}`)
  }

  if (policy.forbidNestedAgents && Array.isArray(policy.scan?.exclude)) {
    if (policy.scan.rejectSymlinks && fs.lstatSync(root).isSymbolicLink()) errors.push(`AGENTS scan root is a symlink: ${root}`)
    const skip = new Set(policy.scan.exclude)
    const scanRoot = path.resolve(root, policy.scan.root ?? '.')
    const found = []
    const symlinks = []
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue
        const full = path.join(dir, entry.name)
        const relative = path.relative(root, full)
        if (entry.isSymbolicLink()) {
          if (policy.scan.rejectSymlinks) symlinks.push(relative)
          continue
        }
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && entry.name === 'AGENTS.md' && relative !== rel) found.push(relative)
      }
    }
    if (!fs.existsSync(scanRoot)) {
      errors.push(`AGENTS scan root does not exist: ${path.relative(root, scanRoot) || '.'}`)
    } else {
      walk(scanRoot)
    }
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
      baseline: path.relative(root, baselinePath),
      baseBaseline: baseBaselinePath ? path.resolve(baseBaselinePath) : null,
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
