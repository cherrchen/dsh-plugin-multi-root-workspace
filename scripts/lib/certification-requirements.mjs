/**
 * Build the strict S6-6 certification requirement slots from the frozen
 * acceptance matrix. One slot exists per expanded matrix row for a target,
 * per target mode, per complete plugin artifact name and per target backend.
 * Any matrix error is returned so callers fail closed.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CERTIFICATION_ARTIFACTS,
  certificationRequirementKey,
  normalizeCertificationVersion,
} from '../../packages/distribution/src/internal/certification.ts'
import { expandMatrix, readSupportVersions } from './acceptance-matrix.mjs'
import { caseEntries } from './acceptance-migration.mjs'
import {
  profileMetadata,
  resolveCertificationProfile,
  scopeCertificationInputs,
} from './certification-profile.mjs'

const ACCEPTANCE_ROOT = 'scripts/acceptance'

function readAcceptanceJson(root, relative) {
  return JSON.parse(readFileSync(join(root, ACCEPTANCE_ROOT, relative), 'utf8'))
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function canonicalRequirementVersion(value, target) {
  let token = String(value ?? '').trim()
  let tui = false
  while (token.startsWith('tui:')) {
    tui = true
    token = token.slice(4)
  }
  if (token.startsWith('tui-')) {
    tui = true
    token = token.slice(4)
  } else if (token.startsWith('dsh-')) {
    token = token.slice(4)
  }
  if (!tui && typeof target?.dshVersion === 'string' && target.dshVersion.startsWith('tui-')) tui = true
  const normalized = normalizeCertificationVersion(token)
  if (normalized === 'support-matrix') return normalized
  return tui ? `tui-${normalized}` : normalized
}

function sortedObligations(item) {
  return [...new Set((Array.isArray(item.obligations) ? item.obligations : []).filter(value => typeof value === 'string'))].sort()
}

/**
 * Expand the frozen acceptance matrix into deterministic requirement slots.
 * @returns {{requirements: object[], targets: object[], supportMatrix: string[], errors: string[]}}
 */
export function buildCertificationRequirements(root = process.cwd(), options = {}) {
  const errors = []
  let model = options.model
  let certification = options.certification
  let stage = options.stage
  let cases = options.cases
  if (model === undefined) {
    try {
      model = readAcceptanceJson(root, 'model.json')
    } catch (error) {
      errors.push(`acceptance model: ${errorMessage(error)}`)
    }
  }
  if (certification === undefined) {
    try {
      certification = readAcceptanceJson(root, 'certification.json')
    } catch (error) {
      errors.push(`certification targets: ${errorMessage(error)}`)
    }
  }
  if (stage === undefined) {
    try {
      stage = readAcceptanceJson(root, 'stage-6.json')
    } catch (error) {
      errors.push(`stage-6 acceptance: ${errorMessage(error)}`)
    }
  }
  if (cases === undefined) {
    try {
      cases = caseEntries(root)
    } catch (error) {
      errors.push(`acceptance cases: ${errorMessage(error)}`)
    }
  }
  let profile
  try {
    profile = resolveCertificationProfile(root, {
      profile: options.profile,
      env: options.env,
      ...(Array.isArray(certification?.targets) ? { fallbackTargets: certification.targets } : {}),
    })
  } catch (error) {
    return {
      requirements: [],
      targets: [],
      supportMatrix: [],
      errors: [...errors, `certification profile: ${errorMessage(error)}`],
      profile: undefined,
    }
  }
  if (options.certification === undefined || options.stage === undefined || options.cases === undefined) {
    const scoped = scopeCertificationInputs({ certification, stage, cases, profile })
    if (options.certification === undefined) certification = scoped.certification
    if (options.stage === undefined) stage = scoped.stage
    if (options.cases === undefined) cases = scoped.cases
  }
  let supportVersions
  try {
    supportVersions = readSupportVersions(root)
  } catch (error) {
    if (options.matrix === undefined && options.supportMatrix === undefined) errors.push(`support matrix: ${errorMessage(error)}`)
    supportVersions = { local: options.supportMatrix ?? options.matrix?.local ?? [], ssh: [], autoReview: [] }
  }
  const matrix = {
    ...supportVersions,
    ...(options.matrix ?? {}),
    ...(options.supportMatrix === undefined ? {} : { local: options.supportMatrix }),
  }
  const supportMatrix = Array.isArray(matrix.local) ? [...matrix.local] : []
  const targets = Array.isArray(certification?.targets) ? certification.targets : []
  if (targets.length === 0) errors.push('certification.json has no targets')
  if (!Array.isArray(cases) || cases.length === 0) errors.push('acceptance cases are missing')
  if (supportMatrix.length === 0) errors.push('support matrix has no supported DSH releases')
  if (errors.length > 0) return { requirements: [], targets, supportMatrix, errors, profile: profileMetadata(profile) }

  let expansion
  try {
    expansion = expandMatrix({ root, model, certification, cases, stage, matrix })
  } catch (error) {
    return { requirements: [], targets, supportMatrix, errors: [`matrix expansion failed: ${errorMessage(error)}`], profile: profileMetadata(profile) }
  }
  for (const error of expansion.errors ?? []) errors.push(String(error))
  if (errors.length > 0) return { requirements: [], targets, supportMatrix, errors, profile: profileMetadata(profile) }

  const caseById = new Map()
  for (const item of cases) {
    if (item !== null && typeof item === 'object' && typeof item.id === 'string') caseById.set(item.id, item)
  }
  const requirementByKey = new Map()
  const add = requirement => {
    const key = certificationRequirementKey(requirement)
    if (!requirementByKey.has(key)) requirementByKey.set(key, requirement)
  }
  const rowErrors = []
  for (const target of targets) {
    if (target === null || typeof target !== 'object' || typeof target.id !== 'string') continue
    for (const row of expansion.expansions ?? []) {
      if (row.targetId !== target.id) continue
      const item = caseById.get(row.caseId)
      if (item === undefined) {
        rowErrors.push(`matrix row ${row.caseId} has no acceptance case`)
        continue
      }
      const version = canonicalRequirementVersion(row.version, target)
      if (version === 'support-matrix' || version.length === 0) {
        rowErrors.push(`matrix row ${row.caseId} for ${target.id} has non-exact version ${JSON.stringify(row.version)}`)
        continue
      }
      add({
        targetId: target.id,
        caseId: row.caseId,
        version,
        obligations: sortedObligations(item),
      })
    }
    for (const mode of Array.isArray(target.modes) ? target.modes : []) add({ targetId: target.id, mode })
    for (const artifactName of CERTIFICATION_ARTIFACTS) add({ targetId: target.id, artifactName })
    for (const backend of Array.isArray(target.backends) ? target.backends : []) add({ targetId: target.id, backend })
  }
  if (rowErrors.length > 0) {
    return { requirements: [], targets, supportMatrix, errors: rowErrors, profile: profileMetadata(profile) }
  }
  const requirements = [...requirementByKey.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([, requirement]) => requirement)
  if (profile.source === 'file') {
    if (targets.length !== profile.expectedTargets) {
      errors.push(`certification profile ${profile.id} expects ${profile.expectedTargets} targets, got ${targets.length}`)
    }
    if (requirements.length !== profile.expectedSlots) {
      errors.push(`certification profile ${profile.id} expects ${profile.expectedSlots} requirement slots, got ${requirements.length}`)
    }
    if (errors.length > 0) {
      return {
        requirements: [],
        targets,
        supportMatrix,
        errors,
        profile: profileMetadata(profile),
      }
    }
  }
  return {
    requirements,
    targets,
    supportMatrix,
    errors: [],
    profile: profileMetadata(profile, profile.source === 'file' ? profile.expectedSlots : requirements.length),
  }
}
