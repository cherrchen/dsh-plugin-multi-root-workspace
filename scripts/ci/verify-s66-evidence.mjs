#!/usr/bin/env node
/**
 * Verify the three-platform S6-6 candidate evidence bundle for one exact commit.
 *
 * Every platform artifact must carry the same GITHUB_SHA and Git tree, a PASS
 * explicit S6-6 stage exit, passing dual-artifact checks, provenance and
 * isolation evidence, artifact-parity and packed-dual reports, and an honest
 * capability/certification report. A report that claims certification without
 * all exact profile targets is rejected; aggregate verification recomputes
 * coverage, capability gates, and formal certification from the merged sealed
 * records across the three shards.
 */

import { assessCertificationCoverage } from '../../packages/distribution/src/internal/certification.ts'
import { bindManagedSource, publicCapabilityGates } from '../check-formal-certification.mjs'
import { checkCertificationRegistry, gitIdentity, recordArtifactMatchesManifest, REPO_ROOT as CERTIFICATION_REPO_ROOT, normalizeDualManifest, readSealedDirectory } from '../lib/certification.mjs'
import { buildCertificationRequirements } from '../lib/certification-requirements.mjs'
import { certificationProfile } from './plan.mjs'
import { workflowTarget } from './platform-lanes.mjs'
import { resolveCertificationProfile } from '../lib/certification-profile.mjs'
import { loadCapabilityInputs, managedObservations, readCapabilitySurfaces } from '../lib/capability-inputs.mjs'
import { MANDATORY_CAPABILITIES, buildCatalog, matchesTuiBackend, runSixGates } from '../lib/capability-catalog.mjs'
import { currentDualManifest, verifyArchiveFingerprints } from '../lib/certification-artifact.mjs'
import { readSupportVersions } from '../lib/acceptance-matrix.mjs'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, linkSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { release as osRelease, type as osType } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'

export const PLATFORMS = Object.freeze(['darwin', 'linux', 'win32'])
// Only a verified probe that lacks independent managed CLI observations may
// keep subsequent s66 work running after the explicit probe rejection.
export const CLI_PROBE_MISSING_OBSERVATIONS = 'missing-managed-cli-observations'

// The releases job produces the one shared pair on ubuntu-latest.
const BUILD_PLATFORM = 'linux'
const SCOPED_PACKAGE_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace'
const ALIAS_PACKAGE_NAME = 'dsh-plugin-multi-root-workspace'
const EXPECTED_PACKAGES = Object.freeze([
  { field: 'scoped', name: SCOPED_PACKAGE_NAME, tarball: 'scoped.tgz' },
  { field: 'alias', name: ALIAS_PACKAGE_NAME, tarball: 'alias.tgz' },
])
const REQUIRED_ARTIFACT_CHECKS = Object.freeze([
  'scripts/check-artifact-parity.mjs',
  'scripts/check-production-isolation.mjs',
  'scripts/smoke-packed-dual.mjs',
  'scripts/smoke-packed-dual-behavior.mjs',
  'scripts/verify-packed-lifecycle.mjs',
])
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const CERTIFICATION_STATUSES = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN', 'UNVERIFIED'])
const FORMAL_CAPABILITY_GATES = Object.freeze(['schema', 'completeness', 'evidence', 'condition', 'consistency', 'regression'])

// The verifier imports executable policy from this checkout. A different
// checkout cannot supply the data half of that policy, even at the same SHA.
const checkout = realpathSync.native(CERTIFICATION_REPO_ROOT)
export function candidateCheckout(root = checkout) {
  if (realpathSync.native(root) !== checkout) throw new Error('candidate checkout mismatch')
  return checkout
}

export function assertManagedCandidate(root, sha, tree) {
  const current = gitIdentity(candidateCheckout(root))
  if (current.dirty || current.testedCommit !== sha || current.testedTree !== tree) {
    throw new Error('managed candidate changed or dirty')
  }
}

function certificationTargetContext(plan) {
  if (plan.errors.length) throw new Error('invalid candidate certification plan')
  const { targets, profile, requirements } = plan
  const slots = new Map()
  for (const { targetId } of requirements) slots.set(targetId, (slots.get(targetId) ?? 0) + 1)
  return {
    profile, slots,
    targets,
    targetIds: targets.map(target => target.id),
    targetById: new Map(targets.map(target => [target.id, target])),
    expectedCount: targets.length,
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteCount(value) {
  return Number.isInteger(value) && value >= 0
}

function isStaleEvidenceValue(value) {
  return isFiniteCount(value) || (Array.isArray(value) && value.every(entry => typeof entry === 'string'))
}

function isEmptyStaleEvidence(value) {
  return value === undefined || value === 0 || (Array.isArray(value) && value.length === 0)
}

function reasonText(item) {
  const parts = []
  if (typeof item?.reason === 'string') parts.push(item.reason)
  if (typeof item?.reasons === 'string') parts.push(item.reasons)
  if (Array.isArray(item?.reasons)) {
    for (const entry of item.reasons) if (typeof entry === 'string') parts.push(entry)
  }
  if (typeof item?.sourceMapping === 'string') parts.push(item.sourceMapping)
  return parts.join('\n')
}

function declaresSourceMappingUnverified(item) {
  return reasonText(item).includes('SOURCE_MAPPING_UNVERIFIED')
}

function hasSealedRecordReference(result) {
  const runId = typeof result?.recordRunId === 'string' ? result.recordRunId.trim() : ''
  if (runId === '') return false
  if (Array.isArray(result.records)) {
    const matchesRecord = result.records.some(entry => {
      if (typeof entry === 'string') return entry === runId
      if (!isPlainObject(entry)) return false
      return entry.runId === runId || entry.recordRunId === runId || entry.id === runId
    })
    if (matchesRecord) return true
  }
  const verdict = result.coverage?.verdict
  if (isPlainObject(verdict) && verdict.certified === true) {
    const verdictRunId = typeof verdict.recordRunId === 'string'
      ? verdict.recordRunId
      : typeof verdict.runId === 'string'
        ? verdict.runId
        : undefined
    if (verdictRunId === runId) return true
  }
  return false
}

function listOfStrings(value) {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string')
}

function isSha256(value) {
  return typeof value === 'string' && SHA256_PATTERN.test(value)
}

function readJson(path) {
  if (!lstatSync(path).isFile()) throw new Error('invalid evidence file')
  return JSON.parse(readFileSync(path, 'utf8'))
}

function readEvidenceJson(path, label, errors) {
  if (!existsSync(path)) {
    errors.push(label)
    return undefined
  }
  try {
    return readJson(path)
  } catch (error) {
    errors.push(`${label}: invalid JSON (${error instanceof Error ? error.message : String(error)})`)
    return undefined
  }
}

function findArtifactDirs(directory) {
  const root = resolve(directory)
  if (!existsSync(root)) throw new Error(`evidence directory is missing: ${root}`)
  const found = []
  const walk = (path, depth) => {
    if (depth > 3) return
    for (const entry of readdirSync(path)) {
      const child = join(path, entry)
      if (!lstatSync(child).isDirectory()) continue
      if (existsSync(join(child, 's66-meta.json'))) found.push(child)
      else walk(child, depth + 1)
    }
  }
  walk(root, 0)
  return found
}

function requireEqual(actual, expected, label, errors) {
  if (actual !== expected) errors.push(`${label} mismatch: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`)
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function checkSucceeded(item) {
  if (item === null || typeof item !== 'object') return true
  const verdicts = []
  if (typeof item.ok === 'boolean') verdicts.push(item.ok)
  if (typeof item.passed === 'boolean') verdicts.push(item.passed)
  if (typeof item.pass === 'boolean') verdicts.push(item.pass)
  if (typeof item.result === 'string') {
    verdicts.push(['pass', 'passed', 'ok', 'success'].includes(item.result.toLowerCase()))
  }
  if (typeof item.status === 'string') {
    verdicts.push(['pass', 'passed', 'ok', 'success'].includes(item.status.toLowerCase()))
  }
  return verdicts.length === 0 ? true : verdicts.every(Boolean)
}

function computedIsolationSummaryDigest(isolation) {
  const checks = (Array.isArray(isolation?.checks) ? isolation.checks : []).map(item => {
    if (item !== null && typeof item === 'object') {
      const id = item.id ?? item.name ?? item.check ?? item.key ?? ''
      return { id: String(id), ok: checkSucceeded(item) }
    }
    return { id: String(item), ok: true }
  }).sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const packages = (Array.isArray(isolation?.packages) ? isolation.packages : []).map(item => {
    if (item !== null && typeof item === 'object') return { name: String(item.name ?? ''), ok: checkSucceeded(item) }
    return { name: String(item), ok: true }
  }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return createHash('sha256')
    .update(stableStringify({ ok: isolation?.ok === true, checks, packages }))
    .digest('hex')
}

function isolationSummaryDigest(isolation) {
  const provided = isolation?.summaryDigest ?? isolation?.digest ?? isolation?.summary?.digest
  if (isSha256(provided)) return provided
  return computedIsolationSummaryDigest(isolation)
}

function verifyProvenance(manifest, meta, errors) {
  const label = meta.platform
  const provenance = manifest.provenance
  if (provenance === null || typeof provenance !== 'object') {
    errors.push(`${label}: dual manifest lacks provenance`)
    return
  }
  if (provenance.schema !== 1) errors.push(`${label}: provenance schema must be 1`)

  const source = provenance.source
  if (source === null || typeof source !== 'object') {
    errors.push(`${label}: provenance source is missing`)
  } else {
    requireEqual(source.commit, meta.sha, `${label} provenance source commit`, errors)
    requireEqual(source.tree, meta.tree, `${label} provenance source tree`, errors)
    if (source.dirty !== false) errors.push(`${label}: provenance source dirty must be false`)
    if (!isSha256(source.sourceDigest)) errors.push(`${label}: provenance source sourceDigest must be a 64-character sha256`)
  }

  const toolchain = provenance.toolchain
  if (toolchain === null || typeof toolchain !== 'object') {
    errors.push(`${label}: provenance toolchain is missing`)
  } else {
    if (!isSha256(toolchain.lockfileSha256)) errors.push(`${label}: provenance toolchain lockfileSha256 must be a 64-character sha256`)
    if (typeof toolchain.compiler !== 'string' || toolchain.compiler.trim() === '') {
      errors.push(`${label}: provenance toolchain compiler must be a non-empty string`)
    }
    if (!isSha256(toolchain.inputDigest)) errors.push(`${label}: provenance toolchain inputDigest must be a 64-character sha256`)
    if (!isSha256(toolchain.libDigest)) errors.push(`${label}: provenance toolchain libDigest must be a 64-character sha256`)
    if (typeof toolchain.node !== 'string' || toolchain.node === '') errors.push(`${label}: provenance toolchain node must be a non-empty string`)
    if ((typeof toolchain.abi !== 'string' && typeof toolchain.abi !== 'number')
      || (typeof toolchain.abi === 'string' && toolchain.abi === '')) {
      errors.push(`${label}: provenance toolchain abi must be a non-empty string or number`)
    }
    if (typeof toolchain.platform !== 'string' || toolchain.platform === '') {
      errors.push(`${label}: provenance toolchain platform must be a non-empty string`)
    } else {
      requireEqual(toolchain.platform, BUILD_PLATFORM, `${label} provenance toolchain platform`, errors)
    }
    if (typeof toolchain.arch !== 'string' || toolchain.arch === '') errors.push(`${label}: provenance toolchain arch must be a non-empty string`)
    if (!isSha256(toolchain.flagsDigest)) errors.push(`${label}: provenance toolchain flagsDigest must be a 64-character sha256`)
    requireEqual(toolchain.inputDigest, manifest.build?.inputDigest, `${label} provenance toolchain inputDigest vs build`, errors)
    requireEqual(toolchain.libDigest, manifest.build?.libDigest, `${label} provenance toolchain libDigest vs build`, errors)
  }

  const dependencyGraph = provenance.dependencyGraph
  if (dependencyGraph === null || typeof dependencyGraph !== 'object') {
    errors.push(`${label}: provenance dependencyGraph is missing`)
  } else {
    if (!isSha256(dependencyGraph.digest)) errors.push(`${label}: provenance dependencyGraph digest must be a 64-character sha256`)
    if (!Number.isInteger(dependencyGraph.moduleCount) || dependencyGraph.moduleCount <= 0) {
      errors.push(`${label}: provenance dependencyGraph moduleCount must be a positive integer`)
    }
    if (dependencyGraph.testModules !== 0) errors.push(`${label}: provenance dependencyGraph testModules must be 0`)
  }

  const rawArtifacts = provenance.artifacts
  const artifacts = Array.isArray(rawArtifacts)
    ? rawArtifacts
    : rawArtifacts !== null && typeof rawArtifacts === 'object'
      ? [rawArtifacts.scoped, rawArtifacts.alias].filter(entry => entry !== undefined)
      : undefined
  if (!Array.isArray(artifacts) || artifacts.length !== 2) {
    errors.push(`${label}: provenance artifacts must list exactly two packages`)
  } else {
    const manifestPackages = Array.isArray(manifest.packages) ? manifest.packages : []
    const seen = new Set()
    for (const entry of artifacts) {
      if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') {
        errors.push(`${label}: provenance artifact entry is invalid`)
        continue
      }
      if (seen.has(entry.name)) errors.push(`${label}: provenance artifacts contain duplicate ${entry.name}`)
      seen.add(entry.name)
      if (!EXPECTED_PACKAGES.some(pkg => pkg.name === entry.name)) {
        errors.push(`${label}: provenance artifacts contain unexpected package ${entry.name}`)
      }
      if (!isSha256(entry.sha256)) errors.push(`${label}: provenance artifact ${entry.name} sha256 is invalid`)
      if (!Number.isInteger(entry.bytes) || entry.bytes < 0) errors.push(`${label}: provenance artifact ${entry.name} bytes is invalid`)
      const pkg = manifestPackages.find(item => item?.name === entry.name)
      if (pkg === undefined) {
        errors.push(`${label}: provenance artifact ${entry.name} is missing from the dual manifest`)
      } else {
        requireEqual(entry.sha256, pkg.sha256, `${label} provenance artifact ${entry.name} sha256`, errors)
        requireEqual(entry.bytes, pkg.bytes, `${label} provenance artifact ${entry.name} bytes`, errors)
      }
    }
    for (const expected of EXPECTED_PACKAGES) {
      if (!seen.has(expected.name)) errors.push(`${label}: provenance artifacts missing ${expected.name}`)
    }
  }

  if (!isSha256(provenance.normalizedDigest)) {
    errors.push(`${label}: provenance normalizedDigest must be a 64-character sha256`)
  } else {
    requireEqual(provenance.normalizedDigest, manifest.normalized?.normalizedDigest, `${label} provenance normalizedDigest`, errors)
  }
}

function verifyIsolation(manifest, meta, errors) {
  const label = meta.platform
  const isolation = manifest.isolation
  if (isolation === null || typeof isolation !== 'object') {
    errors.push(`${label}: dual manifest lacks isolation`)
    return
  }
  if (isolation.ok !== true) errors.push(`${label}: isolation must be ok`)
  if (isolation.failures !== undefined && (!Array.isArray(isolation.failures) || isolation.failures.length > 0)) {
    errors.push(`${label}: isolation failures must be empty`)
  }
  const recordedDigest = isolation.summaryDigest ?? isolation.digest ?? isolation.summary?.digest
  if (recordedDigest !== undefined && (!isSha256(recordedDigest) || recordedDigest !== computedIsolationSummaryDigest(isolation))) {
    errors.push(`${label}: isolation summaryDigest does not match its audited checks and packages`)
  }
  if (!Array.isArray(isolation.checks)) {
    errors.push(`${label}: isolation checks must be an array`)
  } else {
    for (const [index, check] of isolation.checks.entries()) {
      if (!checkSucceeded(check)) {
        const id = check !== null && typeof check === 'object' ? check.id ?? check.name ?? index : index
        errors.push(`${label}: isolation check ${String(id)} failed`)
      }
    }
  }
  if (!Array.isArray(isolation.packages)) {
    errors.push(`${label}: isolation packages must be an array`)
  } else {
    for (const [index, item] of isolation.packages.entries()) {
      if (!checkSucceeded(item)) {
        const name = item !== null && typeof item === 'object' ? item.name ?? index : index
        errors.push(`${label}: isolation package ${String(name)} failed`)
      }
    }
  }
}

function verifyArtifactParityReport(report, manifest, meta, errors) {
  const label = meta.platform
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    errors.push(`${label}: artifact-parity.json must be a JSON object`)
    return
  }
  if (report.ok !== true) errors.push(`${label}: artifact-parity report is not ok`)
  if (report.types !== undefined) {
    if (report.types === null || typeof report.types !== 'object') {
      errors.push(`${label}: artifact-parity types report is invalid`)
    } else {
      for (const field of ['scoped', 'alias']) {
        if (report.types[field] !== 'pass' && report.types[field] !== true) {
          errors.push(`${label}: artifact-parity types.${field} is not pass`)
        }
      }
    }
  }
  const manifestPackages = new Map((Array.isArray(manifest?.packages) ? manifest.packages : []).map(pkg => [pkg?.name, pkg]))
  for (const expected of EXPECTED_PACKAGES) {
    const entry = report[expected.field]
    if (entry === null || typeof entry !== 'object') {
      errors.push(`${label}: artifact-parity report lacks ${expected.field} package`)
      continue
    }
    requireEqual(entry.name, expected.name, `${label} artifact-parity ${expected.field} name`, errors)
    if (!isSha256(entry.sha256)) errors.push(`${label}: artifact-parity ${expected.field} sha256 is invalid`)
    if (!Number.isInteger(entry.bytes) || entry.bytes <= 0) errors.push(`${label}: artifact-parity ${expected.field} bytes is invalid`)
    const pkg = manifestPackages.get(expected.name)
    if (pkg !== undefined) {
      requireEqual(entry.sha256, pkg.sha256, `${label} artifact-parity ${expected.field} sha256`, errors)
      requireEqual(entry.bytes, pkg.bytes, `${label} artifact-parity ${expected.field} bytes`, errors)
    }
  }
  if (manifest !== undefined) {
    const normalized = report.normalized
    if (normalized === null || typeof normalized !== 'object') {
      errors.push(`${label}: artifact-parity report lacks normalized identity`)
    } else {
      requireEqual(normalized.normalizedDigest, manifest.normalized?.normalizedDigest, `${label} artifact-parity normalizedDigest`, errors)
      requireEqual(normalized.memberCount, manifest.normalized?.memberCount, `${label} artifact-parity memberCount`, errors)
    }
    if (report.verification !== undefined) {
      if (report.verification === null || typeof report.verification !== 'object') {
        errors.push(`${label}: artifact-parity verification report is invalid`)
      } else {
        if (report.verification.ok === false) errors.push(`${label}: artifact-parity verification is not ok`)
        requireEqual(report.verification.normalizedDigest, manifest.normalized?.normalizedDigest, `${label} artifact-parity verification normalizedDigest`, errors)
        requireEqual(report.verification.memberCount, manifest.normalized?.memberCount, `${label} artifact-parity verification memberCount`, errors)
        if (report.verification.scoped !== undefined) {
          requireEqual(report.verification.scoped?.name, SCOPED_PACKAGE_NAME, `${label} artifact-parity verification scoped name`, errors)
        }
        if (report.verification.alias !== undefined) {
          requireEqual(report.verification.alias?.name, ALIAS_PACKAGE_NAME, `${label} artifact-parity verification alias name`, errors)
        }
      }
    }
    if (report.build !== undefined) {
      if (report.build === null || typeof report.build !== 'object') {
        errors.push(`${label}: artifact-parity build identity is invalid`)
      } else {
        requireEqual(report.build.inputDigest, manifest.build?.inputDigest, `${label} artifact-parity build inputDigest`, errors)
        requireEqual(report.build.libDigest, manifest.build?.libDigest, `${label} artifact-parity build libDigest`, errors)
      }
    }
    if (report.isolation !== undefined) {
      if (report.isolation === null || typeof report.isolation !== 'object' || report.isolation.ok !== true) {
        errors.push(`${label}: artifact-parity isolation report is not ok`)
      } else if (manifest.isolation?.summaryDigest !== undefined
        && report.isolation.summaryDigest !== undefined
        && report.isolation.summaryDigest !== manifest.isolation.summaryDigest) {
        errors.push(`${label}: artifact-parity isolation summary digest differs from dual manifest`)
      }
    }
  }
}

function verifyPackedDualReport(report, manifest, meta, errors) {
  const label = meta.platform
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    errors.push(`${label}: packed-dual.json must be a JSON object`)
    return
  }
  if (report.ok !== true) errors.push(`${label}: packed-dual report is not ok`)
  requireEqual(report.scoped?.name, SCOPED_PACKAGE_NAME, `${label} packed-dual scoped name`, errors)
  requireEqual(report.alias?.name, ALIAS_PACKAGE_NAME, `${label} packed-dual alias name`, errors)

  const verification = report.verification
  if (verification === null || typeof verification !== 'object') {
    errors.push(`${label}: packed-dual report lacks verification`)
  } else {
    if (verification.ok === false) errors.push(`${label}: packed-dual verification is not ok`)
    if (manifest !== undefined) {
      requireEqual(verification.normalizedDigest, manifest.normalized?.normalizedDigest, `${label} packed-dual normalizedDigest`, errors)
      requireEqual(verification.memberCount, manifest.normalized?.memberCount, `${label} packed-dual memberCount`, errors)
      if (verification.scoped !== undefined) {
        requireEqual(verification.scoped?.name, SCOPED_PACKAGE_NAME, `${label} packed-dual verification scoped name`, errors)
      }
      if (verification.alias !== undefined) {
        requireEqual(verification.alias?.name, ALIAS_PACKAGE_NAME, `${label} packed-dual verification alias name`, errors)
      }
    }
  }

  const consumption = report.consumption
  if (consumption === null || typeof consumption !== 'object') {
    errors.push(`${label}: packed-dual report lacks consumption`)
    return
  }
  if (consumption.ok !== true) errors.push(`${label}: packed-dual consumption is not ok`)
  const packages = Array.isArray(consumption.packages) ? consumption.packages : []
  if (packages.length !== 2) errors.push(`${label}: packed-dual consumption must cover exactly two packages`)
  const seenNames = new Set()
  for (const item of packages) {
    if (item === null || typeof item !== 'object' || typeof item.name !== 'string') {
      errors.push(`${label}: packed-dual consumption contains an invalid package entry`)
      continue
    }
    if (seenNames.has(item.name)) errors.push(`${label}: packed-dual consumption has duplicate package ${item.name}`)
    seenNames.add(item.name)
    if (item.independentInstall !== undefined && item.independentInstall?.ok !== true) {
      errors.push(`${label}: packed-dual consumption ${item.name} independent npm install verification failed`)
    }
    if (!EXPECTED_PACKAGES.some(pkg => pkg.name === item.name)) {
      errors.push(`${label}: packed-dual consumption has unexpected package ${item.name}`)
    }
    if (item.unexportedRejected !== true) errors.push(`${label}: packed-dual ${item.name} did not reject the unexported subpath`)
    if (item.installationClean !== true) errors.push(`${label}: packed-dual ${item.name} installation is not clean`)
  }
  for (const expected of EXPECTED_PACKAGES) {
    if (!seenNames.has(expected.name)) errors.push(`${label}: packed-dual consumption missing ${expected.name}`)
  }

  const negatives = consumption.negatives
  if (negatives === null || typeof negatives !== 'object') {
    errors.push(`${label}: packed-dual consumption lacks negatives`)
    return
  }
  if (negatives.mixedInstall?.rejected !== true) errors.push(`${label}: packed-dual mixed-install negative was not rejected`)
  if (negatives.symlinkDrift?.rejected !== true) errors.push(`${label}: packed-dual symlink-drift negative was not rejected`)
  const tamper = negatives.tamper
  if (!Array.isArray(tamper) || tamper.length === 0) {
    errors.push(`${label}: packed-dual tamper negatives are missing`)
  } else {
    const tamperNames = new Set()
    for (const [index, item] of tamper.entries()) {
      if (item === null || typeof item !== 'object') {
        errors.push(`${label}: packed-dual tamper negative ${index} is invalid`)
        continue
      }
      if (item.rejected !== true) {
        errors.push(`${label}: packed-dual tamper negative ${String(item.name ?? index)} was not rejected`)
      }
      if (typeof item.name === 'string') tamperNames.add(item.name)
    }
    for (const expected of EXPECTED_PACKAGES) {
      if (!tamperNames.has(expected.name)) {
        errors.push(`${label}: packed-dual tamper negative missing for ${expected.name}`)
      }
    }
  }
}

function verifyProductionIsolationReport(report, manifest, meta, errors) {
  const label = meta.platform
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    errors.push(`${label}: production-isolation.json must be a JSON object`)
    return
  }
  if (report.ok !== true) errors.push(`${label}: production-isolation report is not ok`)
  if (report.metafiles?.ok !== true) errors.push(`${label}: production-isolation metafile audit is not ok`)
  if (Array.isArray(report.summary?.testModules) && report.summary.testModules.length > 0) {
    errors.push(`${label}: production-isolation summary contains test modules`)
  }
  if (Array.isArray(report.metafiles?.testModules) && report.metafiles.testModules.length > 0) {
    errors.push(`${label}: production-isolation metafiles contain test modules`)
  }
  for (const expected of EXPECTED_PACKAGES) {
    const key = expected.field
    const entry = report.packages?.[key]
    if (entry === null || typeof entry !== 'object') {
      errors.push(`${label}: production-isolation report lacks ${key}`)
      continue
    }
    if (entry.ok !== true) errors.push(`${label}: production-isolation ${key} failed`)
    requireEqual(entry.packageName, expected.name, `${label} production-isolation ${key} packageName`, errors)
    if (!Array.isArray(entry.failures) || entry.failures.length !== 0) {
      errors.push(`${label}: production-isolation ${key} failures must be empty`)
    }
    if (Array.isArray(entry.chunks?.unreachable) && entry.chunks.unreachable.length > 0) {
      errors.push(`${label}: production-isolation ${key} has unreachable chunks`)
    }
    if (Array.isArray(entry.testModules) && entry.testModules.length > 0) {
      errors.push(`${label}: production-isolation ${key} contains test modules`)
    }
  }
  if (!Array.isArray(report.failures) || report.failures.length !== 0) {
    errors.push(`${label}: production-isolation failures must be empty`)
  }
}

function verifyPackedBehaviorReport(report, manifest, meta, errors) {
  const label = meta.platform
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    errors.push(`${label}: packed-dual-behavior.json must be a JSON object`)
    return
  }
  if (report.ok !== true) errors.push(`${label}: packed-dual-behavior report is not ok`)
  const packages = Array.isArray(report.packages) ? report.packages : []
  if (packages.length !== 2) errors.push(`${label}: packed-dual-behavior must contain two packages`)
  for (const expected of EXPECTED_PACKAGES) {
    const entry = packages.find(item => item?.kind === expected.field)
    if (entry === undefined) {
      errors.push(`${label}: packed-dual-behavior missing ${expected.field}`)
      continue
    }
    requireEqual(entry.name, expected.name, `${label} packed-dual-behavior ${expected.field} name`, errors)
    if (entry.ok !== true || entry.exit !== 0) errors.push(`${label}: packed-dual-behavior ${expected.field} did not pass`)
  }
  if (!Array.isArray(report.failures) || report.failures.length !== 0) {
    errors.push(`${label}: packed-dual-behavior failures must be empty`)
  }
}

function verifyPackedLifecycleReport(report, manifest, meta, errors) {
  const label = meta.platform
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    errors.push(`${label}: packed-lifecycle.json must be a JSON object`)
    return
  }
  if (report.ok !== true) errors.push(`${label}: packed-lifecycle report is not ok`)
  const packages = Array.isArray(report.packages) ? report.packages : []
  if (packages.length !== 2) errors.push(`${label}: packed-lifecycle must contain two packages`)
  for (const expected of EXPECTED_PACKAGES) {
    const entry = packages.find(item => item?.kind === expected.field)
    if (entry === undefined) {
      errors.push(`${label}: packed-lifecycle missing ${expected.field}`)
      continue
    }
    requireEqual(entry.name, expected.name, `${label} packed-lifecycle ${expected.field} name`, errors)
    if (entry.ok !== true) errors.push(`${label}: packed-lifecycle ${expected.field} did not pass`)
    const steps = entry.steps !== null && typeof entry.steps === 'object' ? entry.steps : {}
    for (const requiredStep of ['install', 'upgrade', 'rollback', 'uninstall', 'reinstall', 'failedInstall', 'finalRemove', 'residue']) {
      if (steps[requiredStep]?.ok !== true) errors.push(`${label}: packed-lifecycle ${expected.field}/${requiredStep} did not pass`)
    }
    if (entry.residue?.ok !== true) errors.push(`${label}: packed-lifecycle ${expected.field} residue check failed`)
    if (entry.cleanup?.removed !== true || entry.cleanup?.kept !== false) {
      errors.push(`${label}: packed-lifecycle ${expected.field} scratch cleanup is incomplete`)
    }
  }
  if (!Array.isArray(report.failures) || report.failures.length !== 0) {
    errors.push(`${label}: packed-lifecycle failures must be empty`)
  }
}

function verifyCertificationLanesReport(report, meta, expectedSha, expectedTree, errors, targetContext) {
  const label = meta.platform
  const expectedCount = targetContext.expectedCount
  if (!isPlainObject(report)) {
    errors.push(`${label}: certification-lanes.json must be a JSON object`)
    return
  }
  if (report.schema !== 1) errors.push(`${label}: certification lanes schema must be 1`)
  requireEqual(report.testedCommit, expectedSha, `${label} certification lanes commit`, errors)
  requireEqual(report.testedTree, expectedTree, `${label} certification lanes tree`, errors)
  if (report.dirty === true) errors.push(`${label}: certification lanes report was produced from a dirty worktree`)
  if (report.lane !== undefined && report.lane !== 'lanes') {
    errors.push(`${label}: certification lanes report lane must be lanes`)
  }
  if (typeof report.certification !== 'boolean') errors.push(`${label}: certification lanes certification must be a boolean`)
  if (report.targets !== undefined && (!isFiniteCount(report.targets) || report.targets !== expectedCount)) {
    errors.push(`${label}: certification lanes target count mismatch: ${JSON.stringify(report.targets)} != ${expectedCount}`)
  }
  const results = report.results
  if (!Array.isArray(results)) {
    errors.push(`${label}: certification lanes results must be an array`)
    return
  }
  if (results.length !== expectedCount) {
    errors.push(`${label}: certification lanes must record exactly ${expectedCount} targets (got ${results.length})`)
  }
  const seen = new Set()
  let certifiedCount = 0
  let allPass = results.length === expectedCount
  let allCertifiedPass = results.length === expectedCount
  let allCertifiedHaveRecords = true
  for (const [index, result] of results.entries()) {
    if (!isPlainObject(result)) {
      errors.push(`${label}: certification lane ${index} is invalid`)
      allPass = false
      allCertifiedPass = false
      allCertifiedHaveRecords = false
      continue
    }
    const targetId = typeof result.targetId === 'string' && result.targetId.length > 0 ? result.targetId : undefined
    const target = targetId === undefined ? undefined : targetContext.targetById.get(targetId)
    if (targetId === undefined || target === undefined) {
      errors.push(`${label}: certification lane ${index} has unknown targetId ${JSON.stringify(result.targetId)}`)
    } else {
      if (seen.has(targetId)) errors.push(`${label}: certification lanes contain duplicate target ${targetId}`)
      seen.add(targetId)
    }
    if (result.certified !== undefined && typeof result.certified !== 'boolean') {
      errors.push(`${label}: certification lane ${targetId ?? index} certified must be a boolean`)
    }
    if (!['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(result.status)) {
      errors.push(`${label}: certification lane ${targetId ?? index} status ${JSON.stringify(result.status)} is not accepted`)
      allPass = false
      allCertifiedPass = false
      if (result.certified === true) allCertifiedHaveRecords = false
      continue
    }
    if (result.status === 'PASS') {
      if (result.certified === true) {
        if (target?.host === 'tui') {
          const records = Array.isArray(result.records) ? result.records : []
          if (records.length === 0 || records.some(record => record?.sourceMapping !== 'verified')) {
            errors.push(`${label}: certification lane ${targetId ?? index} TUI target cannot be certified without verified source mapping records`)
          }
        }
        certifiedCount += 1
        if (!hasSealedRecordReference(result)) {
          errors.push(`${label}: certification lane ${targetId ?? index} PASS certified=true lacks a sealed record reference`)
          allCertifiedHaveRecords = false
        }
      } else if (result.certified === false || result.certified === undefined) {
        allPass = false
        const tuiUnverified = target?.host === 'tui' && declaresSourceMappingUnverified(result)
        if (!tuiUnverified) {
          errors.push(`${label}: certification lane ${targetId ?? index} PASS without certified=true is inconsistent unless TUI SOURCE_MAPPING_UNVERIFIED`)
        }
      }
      if (result.certified !== true) allCertifiedPass = false
    } else {
      allPass = false
      allCertifiedPass = false
      if (result.certified === true) {
        errors.push(`${label}: certification lane ${targetId ?? index} ${result.status} cannot be certified`)
      }
      if (reasonText(result).trim() === '') {
        errors.push(`${label}: certification lane ${targetId ?? index} ${result.status} must state an honest reason`)
      }
    }
    if (/(?:refusing certification execution\/sealing from a dirty working tree|dirty working tree)/iu.test(reasonText(result))) {
      errors.push(`${label}: certification lane ${targetId ?? index} was blocked by the dirty-worktree guard; evidence must be produced from a clean candidate`)
    }
  }
  for (const targetId of targetContext.targetIds) {
    if (!seen.has(targetId)) errors.push(`${label}: certification-lanes.json is missing target ${targetId}`)
  }
  const claimedCertified = typeof report.certifiedTargets === 'number'
    ? report.certifiedTargets
    : typeof report.certified === 'number'
      ? report.certified
      : typeof report.coverage?.certifiedTargets === 'number'
        ? report.coverage.certifiedTargets
        : typeof report.coverage?.certified === 'number'
          ? report.coverage.certified
          : undefined
  if (report.certifiedTargets !== undefined) {
    if (!isFiniteCount(report.certifiedTargets) || report.certifiedTargets > expectedCount) {
      errors.push(`${label}: certification lanes certifiedTargets is invalid`)
    } else if (report.certification !== true && report.certifiedTargets !== certifiedCount) {
      errors.push(`${label}: certification lanes certifiedTargets mismatch (${report.certifiedTargets} != ${certifiedCount})`)
    }
  }
  if (report.certified !== undefined) {
    if (!isFiniteCount(report.certified) || report.certified > expectedCount) {
      errors.push(`${label}: certification lanes certified count is invalid`)
    } else if (report.certified !== certifiedCount) {
      errors.push(`${label}: certification lanes certified count mismatch (${report.certified} != ${certifiedCount})`)
    }
  }
  if (report.coverage !== undefined) {
    if (!isPlainObject(report.coverage)) {
      errors.push(`${label}: certification lanes coverage must be an object`)
    } else {
      if (report.coverage.certification !== undefined) {
        if (typeof report.coverage.certification !== 'boolean') {
          errors.push(`${label}: certification lanes coverage certification must be a boolean`)
        } else if (typeof report.certification === 'boolean' && report.coverage.certification !== report.certification) {
          errors.push(`${label}: certification lanes coverage certification mismatch`)
        }
      }
      if (report.coverage.certified !== undefined) {
        if (!isFiniteCount(report.coverage.certified) || report.coverage.certified > expectedCount) {
          errors.push(`${label}: certification lanes coverage certified count is invalid`)
        } else {
          if (typeof report.certifiedTargets === 'number' && report.coverage.certified !== report.certifiedTargets) {
            errors.push(`${label}: certification lanes certifiedTargets differs from coverage certified count`)
          }
          if (typeof report.certified === 'number' && report.coverage.certified !== report.certified) {
            errors.push(`${label}: certification lanes certified differs from coverage certified count`)
          }
        }
      }
      if (report.coverage.targets !== undefined
        && (!isFiniteCount(report.coverage.targets) || report.coverage.targets !== expectedCount)) {
        errors.push(`${label}: certification lanes coverage target count mismatch`)
      }
    }
  }
  if (report.certification === true) {
    if (claimedCertified !== expectedCount) {
      errors.push(`${label}: certification lanes certification=true requires certifiedTargets=${expectedCount} (got ${String(claimedCertified)})`)
    }
    if (certifiedCount !== expectedCount || !allCertifiedPass) {
      errors.push(`${label}: certification lanes certification=true requires all ${expectedCount} targets certified PASS`)
    }
    if (!allCertifiedHaveRecords) {
      errors.push(`${label}: certification lanes certification=true requires every certified PASS result to carry a sealed record reference`)
    }
  } else if (report.certification === false) {
    const reportedCertifiedCounts = [
      report.certifiedTargets,
      report.certified,
      isPlainObject(report.coverage) ? report.coverage.certified : undefined,
    ].filter(value => value !== undefined)
    const partialCertifiedValid = certifiedCount > 0
      && allCertifiedHaveRecords
      && reportedCertifiedCounts.length > 0
      && reportedCertifiedCounts.every(value => value === certifiedCount)
      && report.status !== 'PASS'
    if (certifiedCount > 0 && !partialCertifiedValid) {
      errors.push(`${label}: certification lanes certification=false can only report certified targets with sealed record references and matching certifiedTargets/certified counts (got ${certifiedCount})`)
    }
  }
  const fullCertified = report.certification === true
    && claimedCertified === expectedCount
    && certifiedCount === expectedCount
    && allCertifiedPass
    && allCertifiedHaveRecords
  if (allPass && !fullCertified) {
    errors.push(`${label}: certification lanes cannot claim all targets PASS unless certification is true and all ${expectedCount} targets are certified`)
  }
  if (report.status === 'PASS' && !fullCertified) {
    errors.push(`${label}: certification lanes status PASS requires true ${expectedCount}/${expectedCount} certification`)
  }
}

function checkSlotTotals(report, context, label, errors) {
  if (!isDeepStrictEqual(report.profile, context.profile)) errors.push(label + ' profile mismatch')
  const rows = report.verdicts
  if (!Array.isArray(rows) || rows.length !== context.expectedCount ||
    new Set(rows.map(row => row?.targetId)).size !== context.expectedCount ||
    rows.some(row => !context.slots.has(row?.targetId) || row.required !== context.slots.get(row.targetId) ||
      !isFiniteCount(row.covered) || row.covered > row.required || (row.status === 'PASS' && row.covered !== row.required))) {
    errors.push(label + ' invalid per-target slots')
    return
  }
  if (report.certified !== rows.filter(row => row.certified === true && row.status === 'PASS').length) {
    errors.push(label + ' certified total mismatch')
  }
  if (report.requirements !== context.profile.expectedSlots ||
    report.requirements !== rows.reduce((sum, row) => sum + row.required, 0) ||
    report.covered !== rows.reduce((sum, row) => sum + row.covered, 0)) errors.push(label + ' slot total mismatch')
  for (const counts of [report.counts, report.frozen]) {
    if (counts !== undefined && (counts?.targets !== report.targets || counts?.requirements !== report.requirements ||
      (counts === report.counts && ['covered', 'certified', 'records', 'currentRecords', 'staleRecords']
        .some(key => counts[key] !== report[key])))) {
      errors.push(label + ' inconsistent registry counts')
    }
  }
}

// The registry and formal gate project the same coverage. Their diagnostics
// can differ, and the order of the targets carries no meaning.
function sameCoverage(check, formal) {
  if (!isPlainObject(check) || !isPlainObject(formal) || !Array.isArray(check.verdicts) || !Array.isArray(formal.verdicts) ||
    check.verdicts.length !== formal.verdicts.length || !isDeepStrictEqual(check.profile, formal.profile)) return false
  const counts = ['records', 'currentRecords', 'staleRecords', 'targets', 'certified', 'requirements', 'covered']
  if (counts.some(key => !isFiniteCount(check[key]) || check[key] !== formal[key]) ||
    check.currentRecords + check.staleRecords !== check.records || (check.currentRecords === 0 && check.covered > 0) ||
    ['testedCommit', 'testedTree', 'status', 'certification'].some(key => check[key] !== formal[key])) return false
  const byId = new Map(formal.verdicts.map(row => [row?.targetId, row]))
  return byId.size === check.verdicts.length && check.verdicts.every(row => {
    const other = byId.get(row?.targetId)
    return isPlainObject(row) && isPlainObject(other) &&
      ['required', 'covered', 'status', 'certified'].every(key => row[key] === other[key])
  })
}

function verifyCertificationCheckReport(report, meta, expectedSha, expectedTree, errors, targetContext) {
  const label = meta.platform
  const expectedCount = targetContext.expectedCount
  if (!isPlainObject(report)) {
    errors.push(`${label}: certification-check.json must be a JSON object`)
    return
  }
  if (report.schema !== 1) errors.push(`${label}: certification check schema must be 1`)
  checkSlotTotals(report, targetContext, label + ': certification check', errors)
  if (report.testedCommit === undefined) errors.push(`${label}: certification check report lacks testedCommit`)
  else requireEqual(report.testedCommit, expectedSha, `${label} certification check commit`, errors)
  if (report.testedTree === undefined) errors.push(`${label}: certification check report lacks testedTree`)
  else requireEqual(report.testedTree, expectedTree, `${label} certification check tree`, errors)
  if (!isFiniteCount(report.targets) || report.targets !== expectedCount) {
    errors.push(`${label}: certification check target count mismatch: ${JSON.stringify(report.targets)} != ${expectedCount}`)
  }
  if (!isFiniteCount(report.certified) || report.certified > expectedCount) {
    errors.push(`${label}: certification check certified count is invalid`)
  }
  if (typeof report.certification !== 'boolean') {
    errors.push(`${label}: certification check certification must be a boolean`)
  }
  if (report.staleRecords !== undefined && !isFiniteCount(report.staleRecords)) {
    errors.push(`${label}: certification check staleRecords must be a non-negative integer`)
  }
  if (report.staleArtifacts !== undefined && !isStaleEvidenceValue(report.staleArtifacts)) {
    errors.push(`${label}: certification check staleArtifacts must be a non-negative integer or run-id array`)
  }
  if (report.missing !== undefined && !listOfStrings(report.missing)) {
    errors.push(`${label}: certification check missing must be an array of target ids`)
  }
  if (report.conflicts !== undefined && !listOfStrings(report.conflicts)) {
    errors.push(`${label}: certification check conflicts must be an array of target ids`)
  }
  const verdicts = report.verdicts
  if (verdicts !== undefined) {
    if (!Array.isArray(verdicts)) {
      errors.push(`${label}: certification check verdicts must be an array`)
    } else {
      if (verdicts.length !== expectedCount) {
        errors.push(`${label}: certification check verdict count mismatch: ${verdicts.length} != ${expectedCount}`)
      }
      const seen = new Set()
      let certifiedVerdicts = 0
      let allVerdictsCertified = verdicts.length === expectedCount
      for (const [index, verdict] of verdicts.entries()) {
        if (!isPlainObject(verdict)) {
          errors.push(`${label}: certification check verdict ${index} is invalid`)
          allVerdictsCertified = false
          continue
        }
        const targetId = typeof verdict.targetId === 'string' ? verdict.targetId : undefined
        const target = targetId === undefined ? undefined : targetContext.targetById.get(targetId)
        if (target === undefined) {
          errors.push(`${label}: certification check verdict ${index} has unknown targetId ${JSON.stringify(verdict.targetId)}`)
        } else {
          if (seen.has(targetId)) errors.push(`${label}: certification check contains duplicate target ${targetId}`)
          seen.add(targetId)
        }
        if (!CERTIFICATION_STATUSES.includes(verdict.status)) {
          errors.push(`${label}: certification check verdict ${targetId ?? index} status ${JSON.stringify(verdict.status)} is not accepted`)
        }
        if (verdict.certified !== undefined && typeof verdict.certified !== 'boolean') {
          errors.push(`${label}: certification check verdict ${targetId ?? index} certified must be a boolean`)
        }
        if (verdict.certified === true) certifiedVerdicts += 1
        if (verdict.status === 'PASS') {
          if (verdict.certified === true) {
            // A verified PASS counts only when the report itself is consistent.
          } else if (verdict.certified === false) {
            const tuiUnverified = target?.host === 'tui' && declaresSourceMappingUnverified(verdict)
            if (!tuiUnverified) {
              errors.push(`${label}: certification check verdict ${targetId ?? index} PASS certified=false is inconsistent unless TUI SOURCE_MAPPING_UNVERIFIED`)
            }
          } else {
            errors.push(`${label}: certification check verdict ${targetId ?? index} PASS lacks certified status`)
          }
          if (verdict.certified !== true) allVerdictsCertified = false
        } else {
          allVerdictsCertified = false
          if (verdict.certified === true) {
            errors.push(`${label}: certification check verdict ${targetId ?? index} ${verdict.status} cannot be certified`)
          }
        }
      }
      for (const targetId of targetContext.targetIds) {
        if (!seen.has(targetId)) errors.push(`${label}: certification check is missing target ${targetId}`)
      }
      if (isFiniteCount(report.certified) && certifiedVerdicts !== report.certified) {
        errors.push(`${label}: certification check certified count mismatch: ${report.certified} != ${certifiedVerdicts}`)
      }
      if (report.certification === true && (!allVerdictsCertified || certifiedVerdicts !== expectedCount)) {
        errors.push(`${label}: certification check certification=true requires all ${expectedCount} target verdicts certified`)
      }
    }
  }
  if (report.certification === true) {
    if (report.targets !== expectedCount || report.certified !== expectedCount) {
      errors.push(`${label}: certification check certification=true requires ${expectedCount}/${expectedCount} exact targets`)
    }
    if (!Array.isArray(report.verdicts)) {
      errors.push(`${label}: certification check certification=true requires exact target verdicts`)
    }
    if (report.staleRecords !== undefined && report.staleRecords !== 0) {
      errors.push(`${label}: certification check certification=true cannot include stale records`)
    }
    if (!isEmptyStaleEvidence(report.staleArtifacts)) {
      errors.push(`${label}: certification check certification=true cannot include stale artifacts`)
    }
    if (Array.isArray(report.missing) && report.missing.length > 0) {
      errors.push(`${label}: certification check certification=true cannot report missing targets`)
    }
    if (Array.isArray(report.conflicts) && report.conflicts.length > 0) {
      errors.push(`${label}: certification check certification=true cannot report target conflicts`)
    }
  } else if (report.certification === false) {
    if (report.certified === expectedCount) {
      errors.push(`${label}: certification check reports ${expectedCount}/${expectedCount} certified but certification=false`)
    }
    if (report.status === 'PASS') {
      errors.push(`${label}: certification check status PASS requires certification=true`)
    }
  }
}

function verifyCapabilityGenerateReport(report, meta, errors) {
  const label = meta.platform
  if (!isPlainObject(report)) {
    errors.push(`${label}: capability-generate.json must be a JSON object`)
    return
  }
  if (report.schema !== undefined && report.schema !== 1) errors.push(`${label}: capability generate schema must be 1`)
  if (typeof report.ok !== 'boolean') errors.push(`${label}: capability generate ok must be a boolean`)
  else if (report.ok !== true) errors.push(`${label}: capability generate report is not ok`)
  if (report.notRun !== undefined && typeof report.notRun !== 'boolean') {
    errors.push(`${label}: capability generate notRun must be a boolean`)
  }
  for (const field of ['contexts', 'rules', 'evidence']) {
    if (report[field] !== undefined && !isFiniteCount(report[field])) {
      errors.push(`${label}: capability generate ${field} must be a non-negative integer`)
    }
  }
  if (report.output !== undefined && (typeof report.output !== 'string' || report.output.trim() === '')) {
    errors.push(`${label}: capability generate output must be a non-empty path`)
  }
  if (report.notRun !== true && isPlainObject(report.completeness) && report.completeness.ok !== true) {
    errors.push(`${label}: capability generate completeness is not ok`)
  }
  const supportedValues = [report.supported, report.counts?.SUPPORTED, report.verdicts?.SUPPORTED]
    .filter(value => value !== undefined)
  for (const value of supportedValues) {
    if (!isFiniteCount(value)) errors.push(`${label}: capability generate supported count is invalid`)
    else if (value > 0 && (report.notRun === true || report.ok !== true)) {
      errors.push(`${label}: capability generate cannot report SUPPORTED capabilities when not run or not ok`)
    }
  }
}

function verifyFormalCertificationReport(report, meta, expectedSha, expectedTree, errors, targetContext) {
  const label = meta.platform
  const expectedCount = targetContext.expectedCount
  const summary = { present: true, ok: false, certificationComplete: false, capabilityOk: false, supported: 0 }
  if (!isPlainObject(report)) {
    errors.push(`${label}: formal-certification.json must be a JSON object`)
    return summary
  }
  if (report.schema !== undefined && report.schema !== 1) {
    errors.push(`${label}: formal certification schema must be 1`)
  }
  if (typeof report.ok !== 'boolean') errors.push(`${label}: formal certification ok must be a boolean`)
  else summary.ok = report.ok
  if (!Array.isArray(report.errors)) {
    errors.push(`${label}: formal certification errors must be an array`)
  } else {
    if (!listOfStrings(report.errors)) errors.push(`${label}: formal certification errors must be strings`)
    if (report.ok === true && report.errors.length > 0) {
      errors.push(`${label}: formal certification ok=true cannot carry errors`)
    }
  }
  if (report.testedCommit === undefined) errors.push(`${label}: formal certification lacks testedCommit`)
  else requireEqual(report.testedCommit, expectedSha, `${label} formal certification commit`, errors)
  if (report.testedTree === undefined) errors.push(`${label}: formal certification lacks testedTree`)
  else requireEqual(report.testedTree, expectedTree, `${label} formal certification tree`, errors)

  let certificationComplete = false
  const certification = report.certification
  if (!isPlainObject(certification)) {
    errors.push(`${label}: formal certification lacks certification coverage`)
  } else {
    checkSlotTotals(certification, targetContext, label + ': formal certification', errors)
    if (certification.testedCommit === undefined) errors.push(`${label}: formal certification coverage lacks testedCommit`)
    else requireEqual(certification.testedCommit, expectedSha, `${label} formal certification coverage commit`, errors)
    if (certification.testedTree === undefined) errors.push(`${label}: formal certification coverage lacks testedTree`)
    else requireEqual(certification.testedTree, expectedTree, `${label} formal certification coverage tree`, errors)
    if (typeof certification.certification !== 'boolean') {
      errors.push(`${label}: formal certification coverage certification must be a boolean`)
    }
    if (!isFiniteCount(certification.targets) || certification.targets !== expectedCount) {
      errors.push(`${label}: formal certification target count mismatch: ${JSON.stringify(certification.targets)} != ${expectedCount}`)
    }
    if (!isFiniteCount(certification.certified) || certification.certified > expectedCount) {
      errors.push(`${label}: formal certification certified count is invalid`)
    }
    if (certification.missing !== undefined && !listOfStrings(certification.missing)) {
      errors.push(`${label}: formal certification missing must be an array`)
    }
    if (certification.conflicts !== undefined && !listOfStrings(certification.conflicts)) {
      errors.push(`${label}: formal certification conflicts must be an array`)
    }
    if (certification.staleRecords !== undefined && !isFiniteCount(certification.staleRecords)) {
      errors.push(`${label}: formal certification staleRecords must be a non-negative integer`)
    }
    if (certification.staleArtifacts !== undefined && !isStaleEvidenceValue(certification.staleArtifacts)) {
      errors.push(`${label}: formal certification staleArtifacts must be a non-negative integer or run-id array`)
    }
    if (certification.manifestPresent !== undefined && typeof certification.manifestPresent !== 'boolean') {
      errors.push(`${label}: formal certification manifestPresent must be a boolean`)
    }
    const coverageVerdicts = certification.verdicts
    let coverageVerdictsComplete = false
    if (coverageVerdicts !== undefined) {
      if (!Array.isArray(coverageVerdicts)) {
        errors.push(`${label}: formal certification verdicts must be an array`)
      } else {
        if (coverageVerdicts.length !== expectedCount) {
          errors.push(`${label}: formal certification verdict count mismatch: ${coverageVerdicts.length} != ${expectedCount}`)
        }
        const seen = new Set()
        let allCertified = coverageVerdicts.length === expectedCount
        for (const [index, verdict] of coverageVerdicts.entries()) {
          if (!isPlainObject(verdict)) {
            errors.push(`${label}: formal certification verdict ${index} is invalid`)
            allCertified = false
            continue
          }
          const targetId = typeof verdict.targetId === 'string' ? verdict.targetId : undefined
          if (targetId === undefined || !targetContext.targetById.has(targetId)) {
            errors.push(`${label}: formal certification verdict ${index} has unknown targetId ${JSON.stringify(verdict.targetId)}`)
            allCertified = false
            continue
          }
          if (seen.has(targetId)) errors.push(`${label}: formal certification contains duplicate target ${targetId}`)
          seen.add(targetId)
          if (!CERTIFICATION_STATUSES.includes(verdict.status)) {
            errors.push(`${label}: formal certification verdict ${targetId} status ${JSON.stringify(verdict.status)} is not accepted`)
            allCertified = false
          }
          if (verdict.status === 'PASS' && verdict.certified === true) {
            // A TUI target may certify only when its sealed records carry
            // npm-provenance verified source mapping; schema validation and
            // capability context checks enforce that identity.
          } else {
            allCertified = false
          }
        }
        for (const targetId of targetContext.targetIds) {
          if (!seen.has(targetId)) {
            errors.push(`${label}: formal certification is missing target ${targetId}`)
            allCertified = false
          }
        }
        coverageVerdictsComplete = allCertified
      }
    }
    if (certification.certification === true) {
      const missingEmpty = certification.missing === undefined
        || (Array.isArray(certification.missing) && certification.missing.length === 0)
      const conflictsEmpty = certification.conflicts === undefined
        || (Array.isArray(certification.conflicts) && certification.conflicts.length === 0)
      const staleEmpty = (certification.staleRecords === undefined || certification.staleRecords === 0)
        && isEmptyStaleEvidence(certification.staleArtifacts)
      const manifestOk = certification.manifestPresent !== false
      if (certification.targets !== expectedCount || certification.certified !== expectedCount) {
        errors.push(`${label}: formal certification certification=true requires ${expectedCount}/${expectedCount} certified targets`)
      }
      if (!missingEmpty) errors.push(`${label}: formal certification certification=true cannot report missing targets`)
      if (!conflictsEmpty) errors.push(`${label}: formal certification certification=true cannot report target conflicts`)
      if (!staleEmpty) errors.push(`${label}: formal certification certification=true cannot include stale records or artifacts`)
      if (!manifestOk) errors.push(`${label}: formal certification certification=true requires the current dual artifact manifest`)
      if (coverageVerdicts === undefined) {
        errors.push(`${label}: formal certification certification=true requires verified target verdicts`)
      } else if (!coverageVerdictsComplete) {
        errors.push(`${label}: formal certification certification=true requires every target verdict certified PASS`)
      }
      certificationComplete = certification.targets === expectedCount
        && certification.certified === expectedCount
        && missingEmpty
        && conflictsEmpty
        && staleEmpty
        && manifestOk
        && coverageVerdictsComplete
    } else if (certification.certification === false) {
      if (certification.certified === expectedCount) {
        errors.push(`${label}: formal certification reports ${expectedCount}/${expectedCount} certified but certification=false`)
      }
    }
  }
  summary.certificationComplete = certificationComplete

  let capabilityOk = false
  const supportedValues = []
  const capability = report.capability
  if (!isPlainObject(capability)) {
    errors.push(`${label}: formal certification lacks capability gates`)
  } else {
    if (typeof capability.ok !== 'boolean') {
      errors.push(`${label}: formal certification capability ok must be a boolean`)
    }
    const indexDigest = capability.managedIndexSha256
    if ((capability.ok === true || (indexDigest !== undefined && indexDigest !== null)) && !isSha256(indexDigest)) {
      errors.push(`${label}: formal certification lacks a valid managed index digest`)
    }
    const gates = capability.gates
    let allGatesOk = true
    if (!isPlainObject(gates)) {
      errors.push(`${label}: formal certification capability gates must be an object`)
      allGatesOk = false
    } else {
      for (const gateName of FORMAL_CAPABILITY_GATES) {
        const gate = gates[gateName]
        if (!isPlainObject(gate) || typeof gate.ok !== 'boolean') {
          errors.push(`${label}: formal certification capability gate ${gateName} is missing or invalid`)
          allGatesOk = false
        } else if (gate.ok !== true) {
          allGatesOk = false
        }
      }
    }
    if (capability.ok === true && !allGatesOk) {
      errors.push(`${label}: formal certification capability ok=true requires all six gates ok`)
    }
    if (capability.ok === true && allGatesOk) capabilityOk = true
    if (capability.errors !== undefined) {
      if (!listOfStrings(capability.errors)) errors.push(`${label}: formal certification capability errors must be strings`)
      else if (capability.ok === true && capability.errors.length > 0) {
        errors.push(`${label}: formal certification capability ok=true cannot carry errors`)
      }
    }
    if (capability.unverifiedSourceSupported !== undefined) {
      if (!isFiniteCount(capability.unverifiedSourceSupported)) {
        errors.push(`${label}: formal certification unverifiedSourceSupported is invalid`)
      } else if (capability.unverifiedSourceSupported > 0) {
        errors.push(`${label}: formal certification cannot report SUPPORTED capabilities from SOURCE_MAPPING_UNVERIFIED contexts`)
      }
    }
    for (const value of [capability.supported, capability.counts?.SUPPORTED, capability.verdicts?.SUPPORTED]) {
      if (value === undefined) continue
      if (!isFiniteCount(value)) errors.push(`${label}: formal certification supported count is invalid`)
      else supportedValues.push(value)
    }
  }
  if (report.supported !== undefined) {
    if (!isFiniteCount(report.supported)) errors.push(`${label}: formal certification supported count is invalid`)
    else supportedValues.push(report.supported)
  }
  const supported = supportedValues.length === 0 ? 0 : Math.max(...supportedValues)
  summary.supported = supported
  if (supported > 0) {
    if (report.ok !== true) {
      errors.push(`${label}: formal certification gate is not ok and cannot report SUPPORTED capabilities`)
    }
    if (!capabilityOk) {
      errors.push(`${label}: capability gates are not all ok and cannot report SUPPORTED capabilities`)
    }
    if (!certificationComplete) {
      errors.push(`${label}: formal certification cannot report SUPPORTED capabilities without complete ${expectedCount}/${expectedCount} sealed coverage`)
    }
  }
  if (report.ok === true) {
    if (!certificationComplete) {
      errors.push(`${label}: formal certification ok=true requires complete ${expectedCount}/${expectedCount} certified coverage`)
    }
    if (!capabilityOk) {
      errors.push(`${label}: formal certification ok=true requires all six capability gates ok`)
    }
  }
  summary.capabilityOk = capabilityOk
  return summary
}

// The expected workflow comes from the caller or the current GitHub job.
// Never infer an attempt from the first shard, even for an offline replay.
function workflowIdentity(options = {}) {
  const env = options.env ?? process.env
  const explicit = options.runId !== undefined || options.attempt !== undefined
  const runId = explicit ? options.runId : env.GITHUB_RUN_ID
  const raw = env.GITHUB_RUN_ATTEMPT
  const attempt = explicit ? options.attempt : typeof raw === 'string' && /^[1-9]\d*$/u.test(raw) ? Number(raw) : undefined
  if (typeof runId !== 'string' || !/^[1-9]\d*$/u.test(runId) || !Number.isSafeInteger(Number(runId)) ||
    !Number.isSafeInteger(attempt) || attempt < 1) throw new Error('invalid s66 workflow runId or attempt')
  return { runId, attempt }
}

const OS_BUILD = /^(?:(?:Darwin|Windows_NT|Linux) )?\d{1,5}\.\d{1,5}\.\d{1,6}(?:-\d{1,6}-(?:azure|generic|aws))?$/u
const ARCHES = ['x64', 'arm64', 'ia32', 'arm', 'ppc64', 's390x', 'riscv64', 'loong64']

// Only the platform job measures the current process. Aggregation uses its
// retained metadata, even when the verifier runs on another architecture.
export function currentRunnerEnvironment() {
  return {
    platform: process.platform, arch: process.arch, node: process.versions.node,
    abi: process.versions.modules, osBuild: osType() + ' ' + osRelease(),
  }
}

function matchesRunner(environment, runner) {
  // Electron and TUI can run a different Node/ABI from the job process.
  return ['platform', 'arch', 'osBuild'].every(key => environment[key] === runner[key]) &&
    (!['cli', 'web'].includes(environment.host) ||
      (environment.node === runner.node && environment.abi === runner.abi))
}

function checkRunnerMetadata(meta, platform, sha, tree, workflow, errors) {
  if (meta.schema !== 1) errors.push('s66-meta schema must be 1')
  if (!PLATFORMS.includes(meta.platform)) errors.push(`unknown meta platform ${String(meta.platform)}`)
  for (const [field, expected] of Object.entries({ platform, sha, tree, ...workflow })) {
    requireEqual(meta[field], expected, `${platform} meta ${field}`, errors)
  }
  if (!isSha256(meta.manifestSha256) || !isSha256(meta.registrySha256)) {
    errors.push(platform + ' meta manifest or registry digest is missing')
  }
  if (typeof meta.node !== 'string' || !/^\d+\.\d+\.\d+$/u.test(meta.node) ||
    typeof meta.abi !== 'string' || !/^[1-9]\d*$/u.test(meta.abi) ||
    !ARCHES.includes(meta.arch) ||
    typeof meta.osBuild !== 'string' || !OS_BUILD.test(meta.osBuild)) errors.push(`${platform} meta runner environment is invalid`)
}

function verifyPlatformArtifact(directory, platform, expectedSha, expectedTree, targetContext, workflow) {
  const errors = []
  const meta = readJson(join(directory, 's66-meta.json'))
  checkRunnerMetadata(meta, platform, expectedSha, expectedTree, workflow, errors)

  const index = join(directory, 'certification', 'index.json')
  if (existsSync(index) && (!lstatSync(join(directory, 'certification')).isDirectory() ||
    !lstatSync(index).isFile() || sha256File(index) !== meta.registrySha256)) {
    errors.push(platform + ' meta registry sha256 mismatch')
  }

  const stageFile = join(directory, 'stage-exit.json')
  if (!existsSync(stageFile)) errors.push(`${meta.platform}: missing stage-exit.json`)
  else {
    const report = readJson(stageFile)
    requireEqual(report.gate, 'acceptance:stage-exit', `${meta.platform} gate`, errors)
    requireEqual(report.mode, 'explicit-stage-exit', `${meta.platform} mode`, errors)
    requireEqual(report.stage, 'S6-6', `${meta.platform} stage`, errors)
    requireEqual(report.current, 'S6-6', `${meta.platform} current`, errors)
    requireEqual(report.status, 'PASS', `${meta.platform} stage status`, errors)
    requireEqual(report.certification, false, `${meta.platform} stage certification`, errors)
    if (!Array.isArray(report.errors) || report.errors.length > 0) errors.push(`${meta.platform}: stage exit carries errors`)
    if (report.due?.mappings?.total !== 41 || report.due?.mappings?.resolved !== 41 || report.due?.mappings?.pending !== 0) {
      errors.push(`${meta.platform}: S6-6 mappings must be 41/41 resolved`)
    }
    const shared = report.sharedLogic
    if (shared?.executed !== true || !(shared.assertions > 0) || shared.passed !== shared.assertions || shared.failed !== 0) {
      errors.push(`${meta.platform}: shared-logic assertions did not all pass`)
    }
    const runtime = report.runtimeObligations
    if (runtime?.executed !== true || !(runtime.obligations > 0) || runtime.passed !== runtime.obligations || runtime.failed !== 0
      || !(runtime.tests > 0) || runtime.passedTests !== runtime.tests || runtime.failedTests !== 0) {
      errors.push(`${meta.platform}: runtime obligations did not all pass`)
    }
    const native = report.nativeRegistration?.required
    for (const platform of PLATFORMS) if (!(native?.[platform] >= 1)) errors.push(`${meta.platform}: stage exit lacks native observation registration for ${platform}`)
    if (report.acceptanceEvidence?.certification !== false) errors.push(`${meta.platform}: stage exit must not claim product certification`)
  }

  const manifestFile = join(directory, 'dual-manifest.json')
  const artifactHashes = new Map()
  let manifest
  if (!existsSync(manifestFile)) errors.push(`${meta.platform}: missing dual-manifest.json`)
  else {
    manifest = readJson(manifestFile)
    requireEqual(sha256File(manifestFile), meta.manifestSha256, meta.platform + ' meta manifest sha256', errors)
    try {
      normalizeDualManifest(directory, manifest)
    } catch (error) {
      errors.push(meta.platform + ' dual manifest: ' + error.message)
    }
    if (manifest.schema !== 1) errors.push(`${meta.platform}: dual manifest schema must be 1`)
    requireEqual(manifest.build?.platform, BUILD_PLATFORM, `${meta.platform} dual manifest platform`, errors)
    if (!isSha256(manifest.build?.key)) errors.push(`${meta.platform}: dual manifest build key is invalid`)
    if (!isSha256(manifest.build?.inputDigest) || !isSha256(manifest.build?.libDigest)) {
      errors.push(`${meta.platform}: dual manifest build identity is incomplete`)
    }
    const packages = Array.isArray(manifest.packages) ? manifest.packages : []
    if (packages.length !== 2) errors.push(`${meta.platform}: dual manifest must list exactly two packages`)
    const seenNames = new Set()
    const seenTarballs = new Set()
    for (const pkg of packages) {
      if (pkg === null || typeof pkg !== 'object' || typeof pkg.name !== 'string') {
        errors.push(`${meta.platform}: dual manifest contains an invalid package entry`)
        continue
      }
      if (seenNames.has(pkg.name)) errors.push(`${meta.platform}: dual manifest has duplicate package ${pkg.name}`)
      seenNames.add(pkg.name)
      const expected = EXPECTED_PACKAGES.find(item => item.name === pkg.name)
      if (expected === undefined) errors.push(`${meta.platform}: dual manifest has unexpected package ${pkg.name}`)
      else if (pkg.tarball !== expected.tarball) errors.push(`${meta.platform}: dual manifest ${pkg.name} must map to ${expected.tarball}`)
      const file = join(directory, pkg.tarball ?? '')
      if (typeof pkg.tarball !== 'string' || !/^(scoped|alias)\.tgz$/u.test(pkg.tarball) || !existsSync(file)) {
        errors.push(`${meta.platform}: missing tarball ${String(pkg.tarball)}`)
        continue
      }
      if (seenTarballs.has(pkg.tarball)) errors.push(`${meta.platform}: dual manifest reuses tarball ${pkg.tarball}`)
      seenTarballs.add(pkg.tarball)
      if (!isSha256(pkg.sha256)) errors.push(`${meta.platform}: ${pkg.name} tarball sha256 is invalid`)
      if (!Number.isInteger(pkg.bytes) || pkg.bytes <= 0) errors.push(`${meta.platform}: ${pkg.name} tarball bytes is invalid`)
      const stat = lstatSync(file)
      if (!stat.isFile()) {
        errors.push(`${meta.platform}: invalid tarball media`)
        continue
      }
      const actualHash = sha256File(file)
      const actualBytes = stat.size
      requireEqual(actualHash, pkg.sha256, `${meta.platform} ${pkg.name} tarball sha256`, errors)
      requireEqual(actualBytes, pkg.bytes, `${meta.platform} ${pkg.name} tarball bytes`, errors)
      artifactHashes.set(pkg.name, pkg.sha256)
    }
    for (const expected of EXPECTED_PACKAGES) {
      if (!seenNames.has(expected.name)) errors.push(`${meta.platform}: dual manifest missing ${expected.name}`)
    }
    const normalized = manifest.normalized
    if (normalized === null || typeof normalized !== 'object') {
      errors.push(`${meta.platform}: dual manifest lacks normalized identity`)
    } else {
      if (!isSha256(normalized.normalizedDigest)) errors.push(`${meta.platform}: dual manifest normalizedDigest is invalid`)
      if (normalized.comparisonDigest !== undefined) {
        if (!isSha256(normalized.comparisonDigest)) errors.push(`${meta.platform}: dual manifest comparisonDigest is invalid`)
        else requireEqual(normalized.comparisonDigest, normalized.normalizedDigest, `${meta.platform} normalized comparisonDigest`, errors)
      }
      if (!Number.isInteger(normalized.memberCount) || normalized.memberCount <= 0) {
        errors.push(`${meta.platform}: dual manifest memberCount is invalid`)
      }
    }
    verifyProvenance(manifest, meta, errors)
    verifyIsolation(manifest, meta, errors)
  }

  const parityFile = join(directory, 'artifact-parity.json')
  const parityReport = readEvidenceJson(parityFile, `${meta.platform}: missing artifact-parity.json`, errors)
  if (parityReport !== undefined) verifyArtifactParityReport(parityReport, manifest, meta, errors)
  const packedFile = join(directory, 'packed-dual.json')
  const packedReport = readEvidenceJson(packedFile, `${meta.platform}: missing packed-dual.json`, errors)
  if (packedReport !== undefined) verifyPackedDualReport(packedReport, manifest, meta, errors)
  const isolationFile = join(directory, 'production-isolation.json')
  const isolationReport = readEvidenceJson(isolationFile, `${meta.platform}: missing production-isolation.json`, errors)
  if (isolationReport !== undefined) verifyProductionIsolationReport(isolationReport, manifest, meta, errors)
  const behaviorFile = join(directory, 'packed-dual-behavior.json')
  const behaviorReport = readEvidenceJson(behaviorFile, `${meta.platform}: missing packed-dual-behavior.json`, errors)
  if (behaviorReport !== undefined) verifyPackedBehaviorReport(behaviorReport, manifest, meta, errors)
  const lifecycleFile = join(directory, 'packed-lifecycle.json')
  const lifecycleReport = readEvidenceJson(lifecycleFile, `${meta.platform}: missing packed-lifecycle.json`, errors)
  if (lifecycleReport !== undefined) verifyPackedLifecycleReport(lifecycleReport, manifest, meta, errors)

  const certificationFile = join(directory, 'certification-report.json')
  if (!existsSync(certificationFile)) errors.push(`${meta.platform}: missing certification-report.json`)
  else {
    const report = readJson(certificationFile)
    requireEqual(report.testedCommit, expectedSha, `${meta.platform} certification commit`, errors)
    requireEqual(report.testedTree, expectedTree, `${meta.platform} certification tree`, errors)
    if (report.dirty === true) errors.push(`${meta.platform}: certification report was produced from a dirty worktree`)
    for (const artifact of report.artifacts ?? []) {
      if (artifactHashes.has(artifact.name) && artifactHashes.get(artifact.name) !== artifact.tarballSha256) {
        errors.push(`${meta.platform}: certification artifact ${artifact.name} digest differs from dual manifest`)
      }
    }
    if (!Array.isArray(report.artifactChecks)) errors.push(`${meta.platform}: missing artifact checks`)
    for (const check of report.artifactChecks ?? []) {
      if (check.result !== 'pass') errors.push(`${meta.platform}: artifact check ${check.id} is ${String(check.result)}`)
    }
    for (const required of REQUIRED_ARTIFACT_CHECKS) {
      if (!(report.artifactChecks ?? []).some(check => check?.id === required)) {
        errors.push(`${meta.platform}: missing required artifact check ${required}`)
      }
    }
    if (report.certification === true) {
      const expectedCount = targetContext.expectedCount
      if (report.certified !== expectedCount || report.targets !== expectedCount) {
        errors.push(`${meta.platform}: certification=true requires ${expectedCount}/${expectedCount} exact targets`)
      }
    } else if (report.certification !== false) {
      errors.push(`${meta.platform}: certification must be a boolean`)
    }
    if (report.status !== 'PASS' && report.status !== 'NOT_RUN') errors.push(`${meta.platform}: artifact lane status ${String(report.status)} is not accepted`)
  }

  const lanesFile = join(directory, 'certification-lanes.json')
  const lanesReport = readEvidenceJson(lanesFile, `${meta.platform}: missing certification-lanes.json`, errors)
  if (lanesReport !== undefined) verifyCertificationLanesReport(lanesReport, meta, expectedSha, expectedTree, errors, targetContext)

  const certificationCheckFile = join(directory, 'certification-check.json')
  const certificationCheckReport = readEvidenceJson(certificationCheckFile, `${meta.platform}: missing certification-check.json`, errors)
  if (certificationCheckReport !== undefined) {
    verifyCertificationCheckReport(certificationCheckReport, meta, expectedSha, expectedTree, errors, targetContext)
  }

  const capabilityGenerateFile = join(directory, 'capability-generate.json')
  const capabilityGenerateReport = readEvidenceJson(capabilityGenerateFile, `${meta.platform}: missing capability-generate.json`, errors)
  if (capabilityGenerateReport !== undefined) verifyCapabilityGenerateReport(capabilityGenerateReport, meta, errors)

  const formalFile = join(directory, 'formal-certification.json')
  const formalReport = readEvidenceJson(formalFile, `${meta.platform}: missing formal-certification.json`, errors)
  const formalSummary = formalReport === undefined
    ? undefined
    : verifyFormalCertificationReport(formalReport, meta, expectedSha, expectedTree, errors, targetContext)

  if (!sameCoverage(certificationCheckReport, formalReport?.certification)) {
    errors.push(platform + ': formal and registry coverage mismatch')
  }

  const capabilityFile = join(directory, 'capability-check.json')
  if (!existsSync(capabilityFile)) errors.push(`${meta.platform}: missing capability-check.json`)
  else {
    const report = readJson(capabilityFile)
    if (typeof report.ok !== 'boolean' || report.gates === null || typeof report.gates !== 'object') {
      errors.push(`${meta.platform}: invalid capability check report`)
    } else {
      const supportedValues = [report.counts?.SUPPORTED, report.verdicts?.SUPPORTED, report.supported]
        .filter(value => value !== undefined)
      const numericSupported = supportedValues.filter(value => Number.isInteger(value) && value >= 0)
      const supported = numericSupported.length === 0 ? 0 : Math.max(...numericSupported)
      if (report.ok === false && supported !== 0) {
        errors.push(`${meta.platform}: failing capability gates cannot report SUPPORTED capabilities`)
      }
      if (supported > 0 && (formalSummary === undefined || formalSummary.ok !== true
        || !formalSummary.certificationComplete || !formalSummary.capabilityOk)) {
        errors.push(`${meta.platform}: formal certification gate is not ok and cannot report SUPPORTED capabilities`)
      }
      if (formalSummary?.ok === true && report.ok !== true) {
        errors.push(`${meta.platform}: formal certification is ok=true but capability check report is not ok`)
      }
    }
  }
  return { platform: meta.platform, ok: errors.length === 0, errors }
}

const CLI_PROBE_MISSING_OBSERVATION = 'independent managed CLI observations unavailable'

function trustedProbeProfile(settings = {}, env = process.env) {
  if (settings.profile !== undefined && settings.profile !== null && settings.profile !== '') {
    return typeof settings.profile === 'string' ? settings.profile : undefined
  }
  if (workflowTarget(env) !== undefined) return certificationProfile(env)
  const selected = env.DSH_CERT_MATRIX_PROFILE
  if (typeof selected === 'string' && selected.trim() !== '') return selected
  return certificationProfile(env)
}

// Only the current active first probe may request continuation after the
// explicit missing-observation rejection. Recompute coverage against the
// trusted candidate checkout's active manifest, installed toolchain and
// lockfile; archived shard evidence and aggregation are rejected elsewhere.
function isMissingObservationProbe(probe, caseId, backend, version, pair, settings = {}) {
  if (!probe || probe.status !== 'BLOCKED' || probe.certified !== false ||
    !Array.isArray(probe.records) || probe.records.length !== 0 ||
    !Array.isArray(probe.reasons) || probe.reasons.length !== 2 ||
    !probe.reasons.every(reason => typeof reason === 'string') ||
    new Set(probe.reasons).size !== 2 ||
    !Array.isArray(probe.executions) || probe.executions.length !== EXPECTED_PACKAGES.length ||
    !probe.coverage || typeof probe.coverage !== 'object' || Array.isArray(probe.coverage) ||
    Object.hasOwn(probe.coverage, 'manifestIssue') || Object.hasOwn(probe.coverage, 'mismatchedBackends')) return false
  const profile = trustedProbeProfile(settings, settings.env ?? process.env)
  if (typeof profile !== 'string' || profile.trim() === '') return false
  let expected
  try {
    expected = checkCertificationRegistry(candidateCheckout(settings.root), {
      profile,
      identity: {
        testedCommit: probe.preflight?.details?.testedCommit,
        testedTree: probe.preflight?.details?.testedTree,
        dirty: false,
      },
      manifest: pair,
    })
  } catch {
    return false
  }
  if (!expected || typeof expected !== 'object' || Array.isArray(expected) ||
    Object.hasOwn(expected, 'manifestIssue') || Object.hasOwn(expected, 'mismatchedBackends')) return false
  if (expected.artifactManifest?.directory !== `.engineering/artifacts/dual/${expected.artifactManifest?.buildKey}`) return false
  if (!isDeepStrictEqual(expected, probe.coverage)) return false
  const targetVerdict = Array.isArray(expected.verdicts)
    ? expected.verdicts.find(verdict => verdict?.targetId === probe.targetId)
    : undefined
  if (!targetVerdict || !Array.isArray(targetVerdict.missing)) return false
  const blockedReason = `case ${caseId} blocked: ${CLI_PROBE_MISSING_OBSERVATION}`
  const summary = `missing certification requirements ${targetVerdict.covered}/${targetVerdict.required}; missing=${targetVerdict.missing.slice(0, 8).join(', ')}${targetVerdict.missing.length > 8 ? ` (+${targetVerdict.missing.length - 8})` : ''}`
  if (!probe.reasons.includes(blockedReason) || !probe.reasons.includes(summary)) return false
  const seen = new Map()
  for (const execution of probe.executions) {
    if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return false
    if (!EXPECTED_PACKAGES.some(pkg => pkg.name === execution.artifactName) || seen.has(execution.artifactName)) return false
    if (execution.caseId !== caseId || execution.version !== version || execution.envVersion !== version ||
      execution.mode !== 'native' || execution.backend !== backend || execution.status !== 'blocked' ||
      execution.sealed !== false || execution.infrastructureFailure !== undefined ||
      execution.cleanup !== undefined || execution.diagnostics !== undefined) return false
    // Production emits only two pure-missing shapes: a driver-blocked execution
    // carrying the frozen observation, or an executor-blocked pass carrying the
    // frozen reason and at most the same observation. Any other observation,
    // infrastructure flag or cleanup record is a different blocked outcome.
    if (execution.observation !== undefined && execution.observation !== CLI_PROBE_MISSING_OBSERVATION) return false
    if (execution.reason !== undefined && execution.reason !== CLI_PROBE_MISSING_OBSERVATION) return false
    if (execution.observation !== CLI_PROBE_MISSING_OBSERVATION && execution.reason !== CLI_PROBE_MISSING_OBSERVATION) return false
    seen.set(execution.artifactName, execution)
  }
  return EXPECTED_PACKAGES.every(({ name }) => seen.has(name))
}

// A partial target may still have a valid two-package probe. Bind the exact
// executions to the immutable records instead of trusting the target verdict.
export function assertCliProbe(platform, probe, shard, pair, runner, options = {}) {
  const version = '0.2.2-rc.5'
  const details = probe?.preflight?.details
  const source = pair?.provenance?.source
  const targetId = 'CT-cli-' + platform + '-rc5'
  const caseId = { darwin: 'ACC-PLAT-010', linux: 'ACC-PLAT-001', win32: 'ACC-PLAT-004' }[platform]
  const backend = { darwin: 'seatbelt', linux: 'bwrap', win32: 'windows-acl' }[platform]
  if (!PLATFORMS.includes(platform) || runner?.platform !== platform || probe?.schema !== 1 || probe.host !== 'cli' ||
    probe.platform !== platform || probe.targetId !== targetId || probe.preflight?.ok !== true ||
    !isDeepStrictEqual(probe.preflight.reasons, []) || details?.dirty !== false ||
    !source || source.dirty !== false || source.complete !== true ||
    details.testedCommit !== source.commit || details.testedTree !== source.tree ||
    ![details.baseRuntime, details.runtime].every(runtime => runtime?.platform === platform &&
      runtime.arch === runner.arch && runtime.nodeVersion === runner.node &&
      runtime.matrix === false && runtime.dshVersion === version && runtime.versions?.[version]?.version === version &&
      Object.keys(runtime.versions).length === 1) ||
    !Array.isArray(details.artifacts) || details.artifacts.length !== EXPECTED_PACKAGES.length) {
    throw new Error('incomplete rc.5 CLI probe')
  }
  for (const { name } of EXPECTED_PACKAGES) {
    const artifact = details.artifacts.find(item => item?.name === name)
    const expected = Array.isArray(pair.artifacts) ? pair.artifacts.find(item => item?.name === name) : undefined
    if (!expected || !artifact || !['version', 'tarballSha256', 'bytes'].every(key => artifact[key] === expected[key])) {
      throw new Error('incomplete rc.5 CLI probe: dual package identity mismatch')
    }
  }
  if (!['PASS', 'BLOCKED'].includes(probe.status) || !Array.isArray(probe.records) || !Array.isArray(probe.executions) ||
    probe.records.length !== EXPECTED_PACKAGES.length || probe.executions.length !== EXPECTED_PACKAGES.length) {
    const settings = typeof options === 'string' ? { profile: options } : (options ?? {})
    // Only the active first probe may authorize continuation; aggregated or
    // archived missing CLI evidence stays a plain incomplete-probe rejection.
    if (settings.activeProbe === true && isMissingObservationProbe(probe, caseId, backend, version, pair, settings)) {
      const error = new Error('incomplete rc.5 CLI probe: independent managed CLI observations unavailable')
      error.code = CLI_PROBE_MISSING_OBSERVATIONS
      throw error
    }
    throw new Error('incomplete rc.5 CLI probe')
  }
  for (const { name } of EXPECTED_PACKAGES) {
    const ref = probe.records.find(row => row.artifactName === name)
    const execution = probe.executions.find(row => row.artifactName === name)
    const record = shard.find(row => row.runId === ref?.runId)
    const artifact = details.artifacts.find(item => item?.name === name)
    if (!record || !recordArtifactMatchesManifest(record, pair) || !artifact ||
      !['version', 'tarballSha256', 'bytes'].every(key => artifact[key] === record.artifact[key]) ||
      record.targetId !== targetId || record.caseId !== caseId || record.artifact.name !== name ||
      record.status !== 'PASS' || record.sourceMapping !== 'verified' || record.environment.host !== 'cli' ||
      !matchesRunner(record.environment, runner) || record.environment.dshVersion !== version ||
      execution?.version !== version || execution.envVersion !== version ||
      record.environment.mode !== 'native' || record.environment.backend !== backend ||
      ref.digest !== record.digest || ref.targetId !== targetId || ref.status !== 'PASS' ||
      ref.dshVersion !== record.environment.dshVersion || ref.artifactVersion !== record.artifact.version ||
      ref.sourceMapping !== record.sourceMapping || ref.archive !== record.archive.path ||
      execution?.status !== 'pass' || execution.sealed !== true || execution.runId !== record.runId ||
      ![ref, execution].every(row => row.caseId === caseId && row.mode === 'native' && row.backend === backend)) {
      throw new Error(platform + ': missing sealed CLI probe for ' + name)
    }
  }
}

// A report reference alone cannot establish a target. Re-open the immutable
// files and event archives, then evaluate the frozen requirements once across
// the three shards. Cross-platform tarball equality is checked by the caller.
export async function aggregateSealedEvidence(directories, sha, tree, options = {}) {
  const settings = typeof options === 'string' ? { profile: options } : (options ?? {})
  const root = candidateCheckout(settings.root)
  const workflow = workflowIdentity(settings)
  const managedSource = bindManagedSource(settings)
  const approval = managedSource?.inspectManagedEvidence()
  const plan = buildCertificationRequirements(root, settings.profile === undefined ? {} : { profile: settings.profile })
  const context = certificationTargetContext(plan)
  const { dshBaseline } = resolveCertificationProfile(root, { profile: plan.profile.id })
  const records = []
  let artifactManifest
  const seenRuns = new Set()
  const shards = []
  for (const platform of PLATFORMS) {
    const dir = directories.get(platform)
    const metaFile = join(dir, 's66-meta.json')
    const registryFile = join(dir, 'certification', 'index.json')
    if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, 'certification')).isDirectory() ||
      !lstatSync(metaFile).isFile() || !lstatSync(registryFile).isFile()) throw new Error(platform + ': invalid shard media')
    const metaBody = readFileSync(metaFile)
    const metaSha256 = createHash('sha256').update(metaBody).digest('hex')
    const meta = JSON.parse(metaBody.toString('utf8'))
    const errors = []
    checkRunnerMetadata(meta, platform, sha, tree, workflow, errors)
    if (errors.length) throw new Error(errors.join('; '))
    const file = join(dir, 'dual-manifest.json')
    if (!lstatSync(file).isFile()) throw new Error(platform + ': invalid dual manifest file')
    const body = readFileSync(file)
    const manifestSha256 = createHash('sha256').update(body).digest('hex')
    const registrySha256 = sha256File(registryFile)
    if (meta.manifestSha256 !== manifestSha256 || meta.registrySha256 !== registrySha256) {
      throw new Error(platform + ': manifest or certification index conflicts with this workflow attempt')
    }
    if ([metaSha256, manifestSha256, registrySha256].includes(approval?.authorizationSha256)) {
      throw new Error(platform + ': shard evidence cannot authorize its own use')
    }
    const pair = normalizeDualManifest(dir, JSON.parse(body.toString('utf8')))
    const { buildKey, inputDigest, libDigest, provenance } = pair
    if (provenance.source.commit !== sha || provenance.source.tree !== tree || provenance.build.platform !== BUILD_PLATFORM) {
      throw new Error(platform + ': wrong shared build source')
    }
    artifactManifest ??= pair
    for (const key of ['build', 'source', 'toolchain', 'artifacts', 'normalized']) {
      if (!isDeepStrictEqual(provenance[key], artifactManifest.provenance[key])) {
        throw new Error(platform + ': different shared provenance ' + key)
      }
    }
    for (const { name, tarball } of EXPECTED_PACKAGES) {
      const reference = artifactManifest.artifacts.find(item => item.name === name)
      const local = pair.artifacts.find(item => item.name === name)
      const path = join(dir, tarball)
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.size !== local.bytes || reference.tarballSha256 !== local.tarballSha256 ||
        local.tarballSha256 !== sha256File(path)) {
        throw new Error(platform + ': different raw tarball for ' + name)
      }
    }
    await verifyArchiveFingerprints(pair)
    const shard = readSealedDirectory(join(dir, 'certification'))
    const report = readJson(join(dir, 'certification-check.json'))
    const probe = readJson(join(dir, 'cli-rc5.json'))
    const targetId = 'CT-cli-' + platform + '-rc5'
    const lane = readJson(join(dir, 'certification-lanes.json')).results.find(row => row.targetId === targetId)
    if (!shard.length || shard.length !== report.currentRecords || report.records !== shard.length) {
      throw new Error(platform + ': missing or stale sealed records')
    }
    for (const record of shard) {
      if (seenRuns.has(record.runId)) throw new Error(platform + ': duplicate cross-platform run id ' + record.runId)
      seenRuns.add(record.runId)
      if (record.status === 'PASS' && record.environment.host === 'tui' &&
        !matchesTuiBackend(record, plan.supportMatrix, dshBaseline)) {
        throw new Error(platform + ': sealed TUI backend mismatch ' + record.runId)
      }
      if (!matchesRunner(record.environment, meta) ||
        record.specCommit !== sha || record.testedCommit !== sha || record.testedTree !== tree ||
        record.environment.platform !== platform || record.artifact.sourceCommit !== sha ||
        record.artifact.sourceTree !== tree || !recordArtifactMatchesManifest(record, pair)) {
        throw new Error(platform + ': sealed record identity mismatch ' + record.runId)
      }
    }
    for (const { name } of EXPECTED_PACKAGES) {
      if (!shard.some(r => r.status === 'PASS' && r.caseId === 'ACC-HOST-005' && r.targetId === targetId
        && r.artifact.name === name && r.environment.dshVersion === '0.2.2-rc.5' && r.environment.mode === 'native'
        && lane?.records?.some(ref => ref.runId === r.runId && ref.digest === r.digest && ref.status === 'PASS'))) {
        throw new Error(platform + ': missing sealed Registry lane execution for ' + name)
      }
    }
    assertCliProbe(platform, probe, shard, pair, meta, { profile: plan.profile.id })
    const verdicts = assessCertificationCoverage(shard, plan.targets, { ...plan, artifactManifest: pair })
    for (const v of verdicts) {
      const claimed = report.verdicts.find(row => row.targetId === v.targetId)
      if (claimed?.certified !== v.certified || claimed.status !== v.status || claimed.covered !== v.covered
        || claimed.required !== v.required || v.status === 'FAIL') throw new Error('Invalid shard verdict for ' + v.targetId)
    }
    verifyCertificationCheckReport(report, meta, sha, tree, errors, context)
    if (errors.length) throw new Error(platform + ': invalid shard certification totals or profile')
    const formalReport = readJson(join(dir, 'formal-certification.json'))
    verifyFormalCertificationReport(formalReport, meta, sha, tree, errors, context)
    if (errors.length || !sameCoverage(report, formalReport?.certification)) {
      throw new Error(platform + ': formal and registry coverage mismatch')
    }
    const { arch, node, abi, osBuild } = meta
    const artifacts = pair.artifacts.map(({ name, version, bytes, tarballSha256, coreDigest, packageDigest }) =>
      ({ name, version, bytes, tarballSha256, coreDigest, packageDigest }))
    if (metaSha256 !== sha256File(metaFile) || registrySha256 !== sha256File(registryFile) ||
      manifestSha256 !== sha256File(file) || pair.artifacts.some(entry => sha256File(entry.tarball) !== entry.tarballSha256)) {
      throw new Error(platform + ': artifact changed during recomputation')
    }
    shards.push({ platform, arch, node, abi, osBuild, records: shard.length,
      metaSha256, registrySha256, manifestSha256, buildKey, inputDigest, libDigest, artifacts })
    records.push(...shard)
  }
  if (managedSource) assertManagedCandidate(root, sha, tree)
  const verdicts = assessCertificationCoverage(records, plan.targets, { ...plan, artifactManifest })
  if (verdicts.some(v => v.status === 'FAIL')) throw new Error('Conflicting cross-platform certification evidence')
  const certifiedTargets = verdicts.filter(v => v.certified === true && v.status === 'PASS').length
  const allCertified = verdicts.length > 0 && certifiedTargets === verdicts.length
  const mandatory = Object.fromEntries(MANDATORY_CAPABILITIES.map(id => [id, 'UNVERIFIED']))
  let capabilitySummary = { ok: false, mandatory, counts: null, verdicts: null, gates: {}, unverifiedSourceSupported: 0, errors: [] }
  try {
    const inputs = loadCapabilityInputs(root, {
      managedSource,
      archiveFile: record => join(directories.get(record.environment.platform), 'certification', 'runs', record.runId + '.jsonl'),
      profile: plan.profile.id,
      records,
      identity: { testedCommit: sha, testedTree: tree, dirty: false },
      manifest: artifactManifest,
      targets: plan.targets,
      supportVersions: readSupportVersions(root).local,
    })
    const certifiedEvidenceIds = allCertified ? new Set(inputs.evidence.map(item => item.id)) : new Set()
    const catalog = buildCatalog({
      contexts: inputs.contexts,
      evidence: inputs.evidence,
      certifiedEvidenceIds,
    })
    const surfaces = readCapabilitySurfaces(root)
    const gates = runSixGates({
      catalog,
      targets: plan.targets,
      root,
      docs: surfaces.docs,
      ui: surfaces.ui,
      knownUnsupported: surfaces.knownUnsupported,
      expectedReports: inputs.expectedReports,
      certificationRecords: inputs.records,
      managedProof: inputs.managedProof,
      requireCertificationLinks: true,
    })
    const unverifiedContextIds = new Set(inputs.contexts.filter(context => context.source === 'SOURCE_MAPPING_UNVERIFIED').map(context => context.id))
    let unverifiedSourceSupported = 0
    for (const [contextId, compiled] of Object.entries(gates.compiled ?? {})) {
      if (!unverifiedContextIds.has(contextId)) continue
      for (const verdict of Object.values(compiled ?? {})) {
        if (verdict?.status === 'SUPPORTED' || verdict?.status === 'CONDITIONAL') unverifiedSourceSupported += 1
      }
    }
    const gateSummary = publicCapabilityGates(gates.gates)
    const errors = inputs.errors.length ? ['invalid capability inputs'] : []
    if (!inputs.managedProof) errors.push('missing independent management approval and observations')
    const ok = gates.ok === true && errors.length === 0 && unverifiedSourceSupported === 0
    if (ok && allCertified && inputs.contexts.length) {
      for (const id of MANDATORY_CAPABILITIES) {
        if (inputs.contexts.every(context => gates.compiled?.[context.id]?.[id]?.status === 'SUPPORTED')) {
          mandatory[id] = 'SUPPORTED'
        }
      }
    }
    capabilitySummary = {
      ok: ok && Object.values(mandatory).every(status => status === 'SUPPORTED'),
      mandatory,
      counts: gates.counts ?? null,
      verdicts: gates.verdicts ?? null,
      gates: gateSummary,
      unverifiedSourceSupported,
      errors,
      managedIndexSha256: inputs.managedProof?.indexSha256 ?? null,
      observations: managedObservations(inputs, plan.targets),
      contexts: inputs.contexts.length,
      evidence: inputs.evidence.length,
      links: inputs.links.length,
    }
  } catch {
    capabilitySummary.errors = ['aggregate capability computation failed']
  }
  if (managedSource) assertManagedCandidate(root, sha, tree)
  const formalErrors = []
  if (!allCertified) formalErrors.push('incomplete certification coverage')
  if (!capabilitySummary.ok) formalErrors.push('aggregate capability gates failed')
  const formal = {
    ok: formalErrors.length === 0,
    certified: certifiedTargets,
    targets: verdicts.length,
    requirements: plan.requirements.length,
    covered: verdicts.reduce((n, v) => n + v.covered, 0),
    capability: capabilitySummary.ok === true,
    supported: capabilitySummary.counts?.SUPPORTED ?? 0,
    errors: formalErrors,
  }
  return {
    schema: 1, sha, tree, ...workflow, profile: plan.profile.id, shards, records: records.length, targets: verdicts.length,
    certified: certifiedTargets,
    covered: formal.covered,
    requirements: plan.requirements.length, verdicts,
    capability: capabilitySummary,
    formal,
  }
}

export function originalShards(directory) {
  const names = PLATFORMS.map(os => 's66-evidence-' + os)
  if (typeof directory !== 'string' || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    const error = new Error('missing platform artifact for ' + PLATFORMS.join(', '))
    error.code = 'missing-platform-artifact'
    throw error
  }
  const entries = readdirSync(directory).sort()
  if (entries.every(name => names.includes(name)) && entries.length < names.length) {
    const missing = PLATFORMS.filter(platform => !entries.includes('s66-evidence-' + platform))
    const error = new Error('missing platform artifact for ' + missing.join(', '))
    error.code = 'missing-platform-artifact'
    throw error
  }
  if (!isDeepStrictEqual(entries, names) ||
    names.some(name => !lstatSync(join(directory, name)).isDirectory())) {
    throw new Error('missing independent three-platform evidence directory')
  }
  const root = realpathSync.native(directory)
  // Never let a nested link redirect a reader outside the preserved originals.
  const pending = [root]
  while (pending.length) {
    const parent = pending.pop()
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (entry.isDirectory()) pending.push(join(parent, entry.name))
      else if (!entry.isFile()) throw new Error('invalid platform evidence media')
    }
  }
  return new Map(PLATFORMS.map(os => [os, join(root, 's66-evidence-' + os)]))
}

function aggregateDestination(directory, file) {
  originalShards(directory)
  const evidence = lstatSync(directory, { bigint: true })
  const parent = realpathSync.native(dirname(resolve(file)))
  if (!lstatSync(parent).isDirectory()) throw new Error('invalid aggregate parent')
  // Compare directory identity, including aliases on case-insensitive volumes.
  for (let path = parent; ; path = dirname(path)) {
    const stat = lstatSync(path, { bigint: true })
    if (stat.dev === evidence.dev && stat.ino === evidence.ino) throw new Error('aggregate must be outside evidence')
    if (dirname(path) === path) break
  }
  const output = join(parent, basename(resolve(file)))
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error('aggregate already exists')
  return output
}

const publicErrors = new Set(['invalid capability inputs', 'missing independent management approval and observations',
  'aggregate capability computation failed', 'incomplete certification coverage', 'aggregate capability gates failed'])
const publicKeys = new Set([
  'schema', 'sha', 'tree', 'runId', 'attempt', 'profile', 'shards', 'records', 'targets', 'certified', 'covered',
  'requirements', 'verdicts', 'capability', 'formal', 'ok', 'errors', 'supported', 'mandatory', 'counts', 'gates',
  'unverifiedSourceSupported', 'managedIndexSha256', 'observations', 'contexts', 'evidence', 'links', 'code', 'issueCount', 'issues',
  'targetId', 'platform', 'host', 'mode', 'packageName', 'missing', 'status', 'required', 'conflicts', 'recordRunId', 'reason',
  'arch', 'node', 'abi', 'osBuild', 'metaSha256', 'registrySha256', 'manifestSha256', 'buildKey', 'inputDigest', 'libDigest',
  'artifacts', 'name', 'version', 'bytes', 'tarballSha256', 'coreDigest', 'packageDigest',
  ...MANDATORY_CAPABILITIES, ...FORMAL_CAPABILITY_GATES, 'SUPPORTED', 'UNSUPPORTED', 'UNVERIFIED', 'CONDITIONAL',
])

function completeInventory(summary) {
  const { sha, tree, runId, attempt, shards, capability, formal } = summary
  if (![sha, tree].every(value => typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value)) ||
    typeof runId !== 'string' || !/^[1-9]\d*$/u.test(runId) || !Number.isSafeInteger(Number(runId)) ||
    !Number.isSafeInteger(attempt) || attempt < 1 || !Array.isArray(shards) || shards.length !== PLATFORMS.length) return false
  const byPlatform = new Map(shards.map(row => [row?.platform, row]))
  for (const platform of PLATFORMS) {
    const row = byPlatform.get(platform)
    if (!row || !isFiniteCount(row.records) || row.records === 0 ||
      !['metaSha256', 'manifestSha256', 'registrySha256', 'buildKey', 'inputDigest', 'libDigest'].every(key => isSha256(row[key])) ||
      !['arch', 'osBuild', 'node', 'abi'].every(key => typeof row[key] === 'string') ||
      !Array.isArray(row.artifacts) || row.artifacts.length !== EXPECTED_PACKAGES.length) return false
    for (const { name } of EXPECTED_PACKAGES) {
      const pkg = row.artifacts.find(entry => entry?.name === name)
      if (!pkg || typeof pkg.version !== 'string' || !isFiniteCount(pkg.bytes) || pkg.bytes === 0 ||
        ![pkg.tarballSha256, pkg.coreDigest, pkg.packageDigest].every(isSha256)) return false
    }
  }
  if (summary.records !== shards.reduce((sum, row) => sum + row.records, 0) ||
    !isPlainObject(capability) || typeof capability.ok !== 'boolean' || !listOfStrings(capability.errors) ||
    !isPlainObject(capability.counts) || !isDeepStrictEqual(capability.counts, capability.verdicts) ||
    !['SUPPORTED', 'CONDITIONAL', 'UNSUPPORTED', 'UNVERIFIED'].every(key => isFiniteCount(capability.counts[key])) ||
    !['contexts', 'evidence', 'links', 'unverifiedSourceSupported'].every(key => isFiniteCount(capability[key])) ||
    !Array.isArray(capability.observations) || !capability.observations.length ||
    !MANDATORY_CAPABILITIES.every(id => ['SUPPORTED', 'UNVERIFIED'].includes(capability.mandatory?.[id])) ||
    !FORMAL_CAPABILITY_GATES.every(id => typeof capability.gates?.[id]?.ok === 'boolean') ||
    !(isSha256(capability.managedIndexSha256) || (capability.managedIndexSha256 === null && !capability.ok))) return false
  return formal.capability === capability.ok && formal.supported === capability.counts.SUPPORTED &&
    listOfStrings(formal.errors) && formal.ok === (capability.ok && summary.certified === summary.targets) &&
    formal.ok === (formal.errors.length === 0)
}

// Only typed, public fields may cross the upload boundary. Slot identifiers
// must be the exact serialized keys generated by the candidate plan.
function publicAggregate(summary) {
  if (!isPlainObject(summary) || !isPlainObject(summary.formal) || typeof summary.formal.ok !== 'boolean') return false
  if (!['full', 'dsh-0.2.2-rc.5'].includes(summary.profile) || summary.schema !== 1 || !completeInventory(summary)) return false
  const plan = buildCertificationRequirements(checkout, { profile: summary.profile })
  const context = certificationTargetContext(plan)
  const errors = []
  checkSlotTotals({ ...summary, profile: plan.profile }, context, 'aggregate', errors)
  if (errors.length || summary.targets !== context.expectedCount || !isPlainObject(summary.capability) ||
    ['targets', 'requirements', 'certified', 'covered'].some(key => summary[key] !== summary.formal[key])) return false
  const slots = new Set(assessCertificationCoverage([], plan.targets, plan).flatMap(row => row.missing))
  const allowed = {
    errors: text => publicErrors.has(text),
    sha: text => /^[a-f0-9]{40}$/u.test(text), tree: text => /^[a-f0-9]{40}$/u.test(text),
    runId: text => /^[1-9]\d{0,15}$/u.test(text), abi: text => /^[1-9]\d{0,4}$/u.test(text),
    recordRunId: text => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(text),
    node: text => /^\d+\.\d+\.\d+$/u.test(text), version: text => /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/u.test(text),
    osBuild: text => OS_BUILD.test(text), arch: text => ARCHES.includes(text), platform: text => PLATFORMS.includes(text),
    packageName: text => EXPECTED_PACKAGES.some(pkg => pkg.name === text),
    name: text => EXPECTED_PACKAGES.some(pkg => pkg.name === text),
    targetId: text => context.targetById.has(text), profile: text => text === plan.profile.id,
    mode: text => ['native', 'enhanced'].includes(text), host: text => ['cli', 'web', 'desktop', 'tui'].includes(text),
    missing: text => slots.has(text) || MANDATORY_CAPABILITIES.includes(text), conflicts: text => slots.has(text),
    status: text => CERTIFICATION_STATUSES.includes(text) || text === 'OBSERVED',
    code: text => ['ok', 'failed'].includes(text),
    reason: text => ['missing certification requirements', 'explicitly not certified', 'SOURCE_MAPPING_UNVERIFIED',
      'incomplete or failing certification evidence', 'conflicting certification evidence'].includes(text),
  }
  function valid(key, value) {
    if (key === 'issues') return Array.isArray(value) && value.length === 0
    if (Array.isArray(value)) return value.every(item => valid(key, item))
    if (isPlainObject(value)) return Object.entries(value).every(([field, item]) => publicKeys.has(field) && valid(field, item))
    if (typeof value !== 'string') return value === null || typeof value === 'boolean' || isFiniteCount(value)
    if (MANDATORY_CAPABILITIES.includes(key)) return ['SUPPORTED', 'UNVERIFIED'].includes(value)
    if (key.endsWith('Sha256') || key.endsWith('Digest') || key === 'buildKey') return isSha256(value)
    return allowed[key]?.(value) === true
  }
  return valid('', summary)
}

// Derive the candidate and attempt from the runner, never from the upload.
function uploadIdentity() {
  const { testedCommit: sha, testedTree: tree } = gitIdentity(checkout)
  if (sha !== process.env.GITHUB_SHA) throw new Error('aggregate candidate mismatch')
  return { sha, tree, ...workflowIdentity(), profile: resolveCertificationProfile(checkout).id }
}

function checkedUpload(file) {
  const bytes = readFileSyncChecked(file)
  const summary = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!publicAggregate(summary) || !bytes.equals(Buffer.from(JSON.stringify(summary, null, 2) + '\n'))) return
  const identity = uploadIdentity()
  if (Object.entries(identity).every(([key, value]) => summary[key] === value)) return { identity, bytes }
}

// This synchronous check only validates the envelope. CI must additionally
// verify its originals with verifyAggregateUpload before exposing a path.
export function completeAggregateFile(file) {
  try {
    return checkedUpload(file) !== undefined
  } catch {
    return false
  }
}

// Re-open this attempt's three originals and compare the exact bytes to what
// the reader can independently reproduce. Only the independent process can
// pass its already bound ports. Never fall back to ordinary CI on a bad port.
export async function verifyAggregateUpload(file, directory, management) {
  try {
    const managedSource = management === undefined ? undefined : bindManagedSource(management)
    if (management !== undefined && !managedSource) return false
    const checked = checkedUpload(file)
    if (!checked) return false
    const { identity, bytes } = checked
    const { sha, tree, profile, runId, attempt } = identity
    if (managedSource) assertManagedCandidate(checkout, sha, tree)
    const pin = managedSource?.inspectManagedEvidence()
    const actual = await aggregateSealedEvidence(originalShards(directory), sha, tree, {
      root: checkout, profile, runId, attempt, managedSource,
    })
    if (managedSource) {
      if (!actual.formal.ok || actual.capability.managedIndexSha256 !== pin.indexSha256 ||
        !isDeepStrictEqual(managedSource.inspectManagedEvidence(), pin)) return false
      assertManagedCandidate(checkout, sha, tree)
    }
    return bytes.equals(Buffer.from(JSON.stringify(actual, null, 2) + '\n')) &&
      isDeepStrictEqual(identity, uploadIdentity()) && bytes.equals(readFileSyncChecked(file))
  } catch {
    return false
  }
}

function readFileSyncChecked(file) {
  if (!lstatSync(file).isFile()) throw new Error('invalid aggregate media')
  return readFileSync(file)
}

export function writeAggregateReport(file, summary) {
  if (lstatSync(file, { throwIfNoEntry: false })) throw Object.assign(new Error('EEXIST: aggregate exists'), { code: 'EEXIST' })
  const bytes = Buffer.from(JSON.stringify(summary, null, 2) + '\n')
  if (!publicAggregate(JSON.parse(bytes))) throw new Error('unsafe aggregate diagnostics withheld')
  const temporary = join(dirname(file), '.s66-' + randomUUID())
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, bytes)
    } finally {
      closeSync(fd)
    }
    if (!readFileSyncChecked(temporary).equals(bytes)) throw new Error('incomplete aggregate write')
    // link, unlike rename, fails atomically if another writer won.
    linkSync(temporary, file)
  } finally {
    unlinkSync(temporary)
  }
}

export async function verifyS66Evidence(directory, options = {}) {
  let root
  try {
    root = candidateCheckout(options.root)
  } catch {
    return { ok: false, errors: ['candidate checkout mismatch'] }
  }
  const evidence = resolve(directory)
  const targetContext = certificationTargetContext(buildCertificationRequirements(root, { profile: options.profile, env: options.env }))
  const sha = options.sha ?? (options.env ?? process.env).GITHUB_SHA
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/u.test(sha)) throw new Error('GITHUB_SHA must be a full lowercase commit SHA')
  let tree = options.tree
  if (tree === undefined) {
    const result = spawnSync('git', ['-C', root, 'rev-parse', '--verify', `${sha}^{tree}`], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`cannot resolve tree for ${sha}: ${result.stderr.trim()}`)
    tree = result.stdout.trim()
  }
  if (!/^[0-9a-f]{40}$/u.test(tree)) throw new Error('Git tree must be a full lowercase object id')
  const workflow = workflowIdentity(options)
  const { requireCertified, aggregate } = options
  const output = aggregate && (options.managedSource === undefined || requireCertified === true)
    ? aggregateDestination(evidence, aggregate) : undefined
  if (output) {
    if (options.managedSource !== undefined) assertManagedCandidate(root, sha, tree)
    else {
      const identity = gitIdentity(root)
      if (identity.testedCommit !== sha || identity.testedTree !== tree) throw new Error('aggregate candidate mismatch')
    }
  }
  const directories = output ? PLATFORMS.map(os => join(evidence, 's66-evidence-' + os)) : findArtifactDirs(evidence)
  if (output) {
    for (const platform of PLATFORMS) {
      const meta = join(evidence, 's66-evidence-' + platform, 's66-meta.json')
      if (!lstatSync(meta, { throwIfNoEntry: false })?.isFile()) {
        const error = new Error('missing platform artifact for ' + platform)
        error.code = 'missing-platform-artifact'
        throw error
      }
    }
  }
  const seen = new Map()
  const errors = []
  for (const directory of directories) {
    const meta = readJson(join(directory, 's66-meta.json'))
    const logical = 's66-evidence-' + meta.platform
    const original = [logical, sha, workflow.runId, workflow.attempt].join('-')
    if (basename(directory).startsWith('s66-evidence-') && ![logical, original].includes(basename(directory))) {
      errors.push('platform directory mismatch for ' + meta.platform)
    }
    if (seen.has(meta.platform)) errors.push(`duplicate platform artifact for ${meta.platform}`)
    else seen.set(meta.platform, directory)
  }
  const results = []
  for (const platform of PLATFORMS) {
    const directory = seen.get(platform)
    if (directory === undefined) {
      errors.push(`missing platform artifact for ${platform}`)
      continue
    }
    const result = verifyPlatformArtifact(directory, platform, sha, tree, targetContext, workflow)
    results.push(result)
    errors.push(...result.errors)
  }
  for (const platform of seen.keys()) if (!PLATFORMS.includes(platform)) errors.push(`unexpected platform artifact ${platform}`)
  if (errors.length === 0) {
    const identities = PLATFORMS.map(platform => {
      const manifest = readJson(join(seen.get(platform), 'dual-manifest.json'))
      return {
        platform,
        raw: EXPECTED_PACKAGES.map(entry => createHash('sha256').update(readFileSync(join(seen.get(platform), entry.tarball))).digest('hex')),
        buildKey: manifest.build?.key,
        builderFlags: manifest.provenance?.toolchain?.flagsDigest,
        lockfile: manifest.provenance?.toolchain?.lockfileSha256,
        compiler: manifest.provenance?.toolchain?.compiler,
        scopedDigest: manifest.normalized?.scopedDigest,
        aliasDigest: manifest.normalized?.aliasDigest,
        inputDigest: manifest.build?.inputDigest,
        libDigest: manifest.build?.libDigest,
        toolchainInputDigest: manifest.provenance?.toolchain?.inputDigest,
        toolchainLibDigest: manifest.provenance?.toolchain?.libDigest,
        dependencyGraphDigest: manifest.provenance?.dependencyGraph?.digest,
        normalizedDigest: manifest.normalized?.normalizedDigest,
        memberCount: manifest.normalized?.memberCount,
        isolationDigest: manifest.isolation === undefined ? undefined : isolationSummaryDigest(manifest.isolation),
      }
    })
    const fields = [
      ...EXPECTED_PACKAGES.map((entry, index) => [entry.tarball + ' SHA-256', identity => identity.raw[index]]),
      ...['buildKey', 'builderFlags', 'lockfile', 'compiler', 'scopedDigest', 'aliasDigest']
        .map(key => [key, identity => identity[key]]),
      ['inputDigest', identity => identity.inputDigest],
      ['libDigest', identity => identity.libDigest],
      ['provenance.toolchain.inputDigest', identity => identity.toolchainInputDigest],
      ['provenance.toolchain.libDigest', identity => identity.toolchainLibDigest],
      ['provenance.dependencyGraph.digest', identity => identity.dependencyGraphDigest],
      ['normalizedDigest', identity => identity.normalizedDigest],
      ['memberCount', identity => identity.memberCount],
      ['isolation summary digest', identity => identity.isolationDigest],
    ]
    for (const [field, select] of fields) {
      const values = new Set(identities.map(select))
      if (values.size !== 1 || [...values][0] === undefined) {
        errors.push(`cross-platform ${field} mismatch: ${identities.map(identity => `${identity.platform}=${String(select(identity))}`).join(', ')}`)
      }
    }
  }
  if (requireCertified && !aggregate) errors.push('--require-certified requires --aggregate')
  if (options.managedSource !== undefined && (!aggregate || requireCertified !== true)) {
    errors.push('managed verification requires --aggregate and --require-certified')
  }
  let aggregateSummary
  if (!errors.length && aggregate) {
    aggregateSummary = await aggregateSealedEvidence(seen, sha, tree, {
      root, profile: targetContext.profile.id, ...workflow, managedSource: bindManagedSource(options),
    })
    if (aggregateDestination(evidence, aggregate) !== output) throw new Error('aggregate destination changed')
    if (options.managedSource !== undefined) assertManagedCandidate(root, sha, tree)
    writeAggregateReport(output, aggregateSummary)
    if (requireCertified && aggregateSummary.formal?.ok !== true) {
      const detail = Array.isArray(aggregateSummary.formal?.errors) ? aggregateSummary.formal.errors.join('; ') : 'aggregate formal certification failed'
      errors.push(`aggregate formal certification is not complete: ${detail}`)
    }
  }
  return { schema: 1, sha, tree, ...workflow, platforms: [...seen.keys()].sort(), results, errors, ok: errors.length === 0, ...(aggregateSummary === undefined ? {} : { aggregate: aggregateSummary }) }
}

async function main(args) {
  if (args[0] === '--write-meta') {
    const directory = args[1]
    const platform = args[2] ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux')
    if (platform !== process.platform) throw new Error('Evidence platform must match the executing runner')
    if (!directory) throw new Error('--write-meta requires a directory')
    if (!existsSync(directory)) throw new Error(`meta directory is missing: ${directory}`)
    const sha = process.env.GITHUB_SHA
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/u.test(sha)) throw new Error('GITHUB_SHA is required to write S6-6 metadata')
    const root = candidateCheckout(process.cwd())
    const identity = gitIdentity(root)
    if (identity.dirty || identity.testedCommit !== sha) throw new Error('S6-6 metadata requires a clean same-commit checkout')
    const staged = currentDualManifest(root)
    const manifestSha256 = sha256File(join(directory, 'dual-manifest.json'))
    if (!staged || manifestSha256 !== sha256File(staged.manifestFile)) {
      throw new Error('S6-6 metadata requires the active staged dual manifest')
    }
    // CI copies the append-only registry into certification/ immediately
    // after this check. Bind the original bytes before transfer.
    const registrySha256 = sha256File(join(root, '.engineering', 'certification', 'index.json'))
    const meta = {
      manifestSha256, registrySha256,
      schema: 1, sha, tree: identity.testedTree, ...workflowIdentity(), ...currentRunnerEnvironment(),
      source: 's66-evidence', generatedAt: new Date().toISOString(),
    }
    const errors = []
    checkRunnerMetadata(meta, platform, sha, identity.testedTree, workflowIdentity(), errors)
    if (errors.length) throw new Error('invalid runner metadata')
    writeFileSync(join(directory, 's66-meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { flag: 'wx' })
    console.log(JSON.stringify(meta))
    return 0
  }
  let directory
  let aggregate
  let profile
  let requireCertified = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--aggregate') {
      const value = args[++index]
      if (!value) throw new Error('--aggregate requires an output file')
      aggregate = value
    } else if (arg === '--profile') {
      const value = args[++index]
      if (!value) throw new Error('--profile requires a profile id')
      profile = value
    } else if (arg === '--require-certified') {
      requireCertified = true
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown argument: ${arg}`)
    } else if (directory === undefined) {
      directory = arg
    } else {
      throw new Error(`unexpected argument: ${arg}`)
    }
  }
  if (!directory) throw new Error('usage: node scripts/ci/verify-s66-evidence.mjs [--write-meta <dir> <platform>] [<evidence-dir>] [--aggregate <file>] [--profile <id>] [--require-certified]')
  const result = await verifyS66Evidence(directory, {
    root: process.cwd(),
    ...(aggregate === undefined ? {} : { aggregate }),
    ...(profile === undefined ? {} : { profile }),
    requireCertified,
  })
  console.log(JSON.stringify({ ok: result.ok, platforms: result.results?.length ?? 0, errors: result.errors.length }))
  if (!result.ok) {
    console.error('[ci:s66-evidence] evidence verification failed')
    return 1
  }
  console.log(`[ci:s66-evidence] verified all 3 platform S6-6 artifacts at ${result.sha} tree ${result.tree}`)
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(error?.code === 'missing-platform-artifact'
      ? '[ci:s66-evidence] ' + error.message
      : error.message?.startsWith('unknown argument:') ? '[ci:s66-evidence] unknown argument' : '[ci:s66-evidence] verification failed')
    process.exitCode = 1
  }
}
