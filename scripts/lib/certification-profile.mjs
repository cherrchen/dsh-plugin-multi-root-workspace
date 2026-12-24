/**
 * Certification matrix profiles.
 *
 * A profile pins an explicit subset of the frozen `scripts/acceptance`
 * targets together with its expected target and requirement-slot counts and a
 * sha256 digest over the frozen acceptance registry. Resolution fails closed
 * on schema, digest, target-selection, count or profile-name mismatches.
 *
 * Synthetic unit-test roots without a profiles file still resolve the default
 * `full` profile from `certification.json`; an explicit non-full profile or a
 * set `DSH_CERT_MATRIX_PROFILE` environment variable is always rejected when
 * the profiles file is missing.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const CERTIFICATION_PROFILES_FILE = 'scripts/acceptance/certification-profiles.json'
export const CERTIFICATION_PROFILE_ENV = 'DSH_CERT_MATRIX_PROFILE'
export const DEFAULT_CERTIFICATION_PROFILE = 'full'

const FROZEN_ACCEPTANCE_FILES = Object.freeze([
  'scripts/acceptance/model.json',
  'scripts/acceptance/certification.json',
  'scripts/acceptance/stage-6.json',
])
const CASES_ROOT = 'scripts/acceptance/cases'
const SHA256 = /^[0-9a-f]{64}$/u

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** Sorted repository-relative paths of the frozen acceptance inputs. */
export function frozenAcceptanceFiles(root = process.cwd()) {
  const casesDir = join(root, CASES_ROOT)
  const cases = existsSync(casesDir)
    ? readdirSync(casesDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => `${CASES_ROOT}/${entry.name}`)
    : []
  return [...FROZEN_ACCEPTANCE_FILES, ...cases].sort()
}

/**
 * Deterministic sha256 over `sorted relative path + NUL + file sha256 + newline`
 * for model.json, certification.json, stage-6.json and cases/*.json.
 */
export function frozenAcceptanceDigest(root = process.cwd()) {
  const files = frozenAcceptanceFiles(root)
  const hash = createHash('sha256')
  for (const relative of files) {
    const file = join(root, relative)
    if (!existsSync(file)) throw new Error(`frozen acceptance file is missing: ${relative}`)
    const fileDigest = createHash('sha256').update(readFileSync(file)).digest('hex')
    hash.update(`${relative}\0${fileDigest}\n`)
  }
  return { digest: hash.digest('hex'), files }
}

function readFrozenTargets(root) {
  const file = join(root, 'scripts/acceptance/certification.json')
  if (!existsSync(file)) throw new Error(`certification targets file is missing: scripts/acceptance/certification.json`)
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const targets = Array.isArray(parsed?.targets) ? parsed.targets : []
  if (targets.length === 0) throw new Error('certification.json has no targets')
  return targets
}

function selection(options = {}, env = process.env) {
  if (isText(options.profile)) return { requested: options.profile, source: 'explicit' }
  if (options.profile !== undefined && options.profile !== null && options.profile !== '') {
    return { requested: String(options.profile), source: 'explicit' }
  }
  const envValue = env?.[CERTIFICATION_PROFILE_ENV]
  if (envValue !== undefined && envValue !== null && envValue !== '') {
    return { requested: String(envValue), source: 'env' }
  }
  return { requested: DEFAULT_CERTIFICATION_PROFILE, source: 'default' }
}

function validateProfileEntry(id, raw, targetById, targets) {
  const errors = []
  const allowedKeys = new Set(['description', 'dshBaseline', 'expectedSlots', 'expectedTargets', 'targetIds'])
  if (!isPlainObject(raw)) return [`profile ${id} must be an object`]
  if (!isText(id) || id !== id.trim()) errors.push(`profile id ${JSON.stringify(id)} must be a non-empty trimmed string`)
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) errors.push(`profile ${id} has unknown field "${key}"`)
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') errors.push(`profile ${id} description must be a string`)
  if (!Array.isArray(raw.targetIds) || raw.targetIds.length === 0) {
    errors.push(`profile ${id} targetIds must be a non-empty array`)
  } else {
    const ids = raw.targetIds
    if (ids.some(value => !isText(value) || value !== value.trim())) errors.push(`profile ${id} targetIds must be non-empty trimmed strings`)
    if (new Set(ids).size !== ids.length) errors.push(`profile ${id} targetIds must not contain duplicates`)
    const missing = ids.filter(targetId => !targetById.has(targetId))
    if (missing.length > 0) errors.push(`profile ${id} references unknown certification targets: ${missing.join(', ')}`)
  }
  if (!Number.isInteger(raw.expectedTargets) || raw.expectedTargets <= 0) {
    errors.push(`profile ${id} expectedTargets must be a positive integer`)
  } else if (Array.isArray(raw.targetIds) && raw.expectedTargets !== raw.targetIds.length) {
    errors.push(`profile ${id} expectedTargets ${raw.expectedTargets} does not match ${raw.targetIds.length} targetIds`)
  }
  if (!Number.isInteger(raw.expectedSlots) || raw.expectedSlots <= 0) {
    errors.push(`profile ${id} expectedSlots must be a positive integer`)
  }
  if (raw.dshBaseline !== undefined) {
    if (!isText(raw.dshBaseline) || raw.dshBaseline !== raw.dshBaseline.trim()) {
      errors.push(`profile ${id} dshBaseline must be a non-empty trimmed string`)
    } else if (Array.isArray(raw.targetIds)) {
      for (const targetId of raw.targetIds) {
        const target = targetById.get(targetId)
        if (target === undefined) continue
        if (target.host === 'tui') {
          if (typeof target.dshVersion !== 'string' || !target.dshVersion.startsWith('tui-')) {
            errors.push(`profile ${id} TUI target ${targetId} must declare a tui- version`)
          }
        } else if (target.dshVersion !== `dsh-${raw.dshBaseline}`) {
          errors.push(`profile ${id} target ${targetId} version ${JSON.stringify(target.dshVersion)} does not match dsh-${raw.dshBaseline}`)
        }
      }
    }
  }
  if (errors.length > 0) return errors
  const selected = targets.filter(target => raw.targetIds.includes(target.id))
  if (selected.length !== raw.targetIds.length) {
    return [`profile ${id} target selection does not match certification targets`]
  }
  if (selected.length !== raw.expectedTargets) {
    return [`profile ${id} selected ${selected.length} targets but expectedTargets is ${raw.expectedTargets}`]
  }
  return []
}

function validateProfilesDocument(root, document) {
  if (!isPlainObject(document)) throw new Error('certification profiles must be a JSON object')
  const errors = []
  for (const key of Object.keys(document)) {
    if (!['schema', 'frozen', 'profiles'].includes(key)) errors.push(`unknown top-level field "${key}"`)
  }
  if (document.schema !== 1) errors.push('certification profiles schema must be 1')
  const frozen = document.frozen
  if (!isPlainObject(frozen)) errors.push('frozen digest metadata is missing')
  else {
    for (const key of Object.keys(frozen)) {
      if (!['algorithm', 'digest', 'files'].includes(key)) errors.push(`unknown frozen field "${key}"`)
    }
    if (frozen.algorithm !== 'sha256') errors.push('frozen.algorithm must be sha256')
    if (typeof frozen.digest !== 'string' || !SHA256.test(frozen.digest)) errors.push('frozen.digest must be a lowercase 64-hex sha256')
    if (!Array.isArray(frozen.files) || frozen.files.some(file => !isText(file))) errors.push('frozen.files must be an array of relative paths')
  }
  if (!isPlainObject(document.profiles) || Object.keys(document.profiles).length === 0) {
    errors.push('profiles must be a non-empty object')
  }
  if (errors.length > 0) throw new Error(`invalid certification profiles: ${errors.join('; ')}`)

  const computed = frozenAcceptanceDigest(root)
  if (computed.digest !== frozen.digest) {
    throw new Error(`frozen acceptance digest mismatch: profiles=${frozen.digest} actual=${computed.digest}`)
  }
  const declaredFiles = [...frozen.files].sort()
  if (declaredFiles.length !== computed.files.length || declaredFiles.some((file, index) => file !== computed.files[index])) {
    throw new Error('frozen.files does not match the frozen acceptance inputs')
  }

  const targets = readFrozenTargets(root)
  const targetById = new Map(targets.map(target => [target.id, target]))
  const profiles = new Map()
  for (const [id, raw] of Object.entries(document.profiles)) {
    const issues = validateProfileEntry(id, raw, targetById, targets)
    if (issues.length > 0) throw new Error(`invalid certification profile ${JSON.stringify(id)}: ${issues.join('; ')}`)
    profiles.set(id, {
      id,
      source: 'file',
      targetIds: [...raw.targetIds],
      expectedTargets: raw.expectedTargets,
      expectedSlots: raw.expectedSlots,
      ...(raw.dshBaseline === undefined ? {} : { dshBaseline: raw.dshBaseline }),
      frozenDigest: frozen.digest,
    })
  }
  return profiles
}

/**
 * Resolve the selected certification profile for a repository root.
 * @returns {{id: string, source: 'file'|'synthetic', targetIds: string[], expectedTargets: number, expectedSlots: number|null, dshBaseline?: string, frozenDigest?: string}}
 */
export function resolveCertificationProfile(root = process.cwd(), options = {}) {
  const settings = typeof options === 'string' ? { profile: options } : (options ?? {})
  const env = settings.env === undefined ? process.env : settings.env
  const { requested, source } = selection(settings, env)
  const profilesPath = join(root, CERTIFICATION_PROFILES_FILE)
  if (!existsSync(profilesPath)) {
    if (source === 'env') {
      throw new Error(`certification profiles file is missing: ${CERTIFICATION_PROFILES_FILE} (required by ${CERTIFICATION_PROFILE_ENV}=${requested})`)
    }
    if (source === 'explicit' && requested !== DEFAULT_CERTIFICATION_PROFILE) {
      throw new Error(`unknown certification profile ${JSON.stringify(requested)}: ${CERTIFICATION_PROFILES_FILE} is missing`)
    }
    const targets = Array.isArray(settings.fallbackTargets) ? settings.fallbackTargets : readFrozenTargets(root)
    if (targets.length === 0) throw new Error('certification targets are unavailable for the synthetic full profile')
    const ids = []
    const seen = new Set()
    for (const target of targets) {
      if (!isPlainObject(target) || !isText(target.id)) throw new Error('synthetic certification targets must carry non-empty ids')
      if (seen.has(target.id)) throw new Error(`certification.json has duplicate target ${target.id}`)
      seen.add(target.id)
      ids.push(target.id)
    }
    return {
      id: DEFAULT_CERTIFICATION_PROFILE,
      source: 'synthetic',
      targetIds: ids,
      expectedTargets: ids.length,
      expectedSlots: null,
    }
  }

  let document
  try {
    document = JSON.parse(readFileSync(profilesPath, 'utf8'))
  } catch (error) {
    throw new Error(`invalid certification profiles: ${errorMessage(error)}`)
  }
  const profiles = validateProfilesDocument(root, document)
  const profile = profiles.get(requested)
  if (profile === undefined) {
    throw new Error(`unknown certification profile ${JSON.stringify(requested)}; available: ${[...profiles.keys()].join(', ')}`)
  }
  return { ...profile, targetIds: [...profile.targetIds] }
}

/** Read all frozen certification targets directly from certification.json. */
export function readAllCertificationTargets(root = process.cwd()) {
  return readFrozenTargets(root)
}

/** Select the profile's targets from the frozen certification order. */
export function targetsForProfile(root, profile) {
  if (!isPlainObject(profile)) throw new Error('certification profile is required')
  const targets = readFrozenTargets(root)
  if (profile.source === 'synthetic') {
    const wanted = new Set(profile.targetIds)
    const selected = targets.filter(target => wanted.has(target.id))
    if (selected.length !== profile.expectedTargets || selected.length !== profile.targetIds.length) {
      throw new Error(`synthetic profile ${profile.id} target selection mismatch`)
    }
    return selected
  }
  const wanted = new Set(profile.targetIds)
  const selected = targets.filter(target => wanted.has(target.id))
  if (selected.length !== profile.targetIds.length || selected.length !== profile.expectedTargets) {
    throw new Error(`certification profile ${profile.id} target selection mismatch`)
  }
  return selected
}

/** Public three-field profile metadata exposed by gates and reports. */
export function profileMetadata(profile, expectedSlots) {
  if (!isPlainObject(profile)) return undefined
  return {
    id: profile.id,
    expectedTargets: profile.expectedTargets,
    expectedSlots: expectedSlots ?? profile.expectedSlots,
  }
}

/**
 * Produce profile-scoped copies for matrix expansion without mutating inputs.
 * The full file profile reuses the original objects; narrower profiles filter
 * certification targets, stage target denominators, case target lists and
 * applicability exclusions.
 */
export function scopeCertificationInputs({ certification, stage, cases, profile } = {}) {
  if (!isPlainObject(profile)) throw new Error('certification profile is required for scoping')
  if (profile.source !== 'file') return { certification, stage, cases }
  const wanted = new Set(profile.targetIds)
  let nextCertification = certification
  if (isPlainObject(certification) && Array.isArray(certification.targets)) {
    const filtered = certification.targets.filter(target => wanted.has(target?.id))
    if (filtered.length !== certification.targets.length) nextCertification = { ...certification, targets: filtered }
  }
  let nextStage = stage
  if (isPlainObject(stage) && isPlainObject(stage.frozenDenominators)
    && stage.frozenDenominators.certificationTargets !== profile.expectedTargets) {
    nextStage = {
      ...stage,
      frozenDenominators: { ...stage.frozenDenominators, certificationTargets: profile.expectedTargets },
    }
  }
  let nextCases = cases
  if (Array.isArray(cases)) {
    let changed = false
    const scoped = cases.map(item => {
      if (!isPlainObject(item)) return item
      let next = item
      if (Array.isArray(item.targets)) {
        const filtered = item.targets.filter(targetId => wanted.has(targetId))
        if (filtered.length !== item.targets.length) {
          changed = true
          next = { ...next, targets: filtered }
        }
      }
      if (isPlainObject(item.applicability) && Array.isArray(item.applicability.exclusions)) {
        const filtered = item.applicability.exclusions.filter(exclusion => !isPlainObject(exclusion) || wanted.has(exclusion.target))
        if (filtered.length !== item.applicability.exclusions.length) {
          changed = true
          next = { ...next, applicability: { ...next.applicability, exclusions: filtered } }
        }
      }
      return next
    })
    if (changed) nextCases = scoped
  }
  return { certification: nextCertification, stage: nextStage, cases: nextCases }
}
