/**
 * Capability input derivation from sealed, immutable certification records.
 *
 * Capability contexts and evidence are never invented from design cases or
 * shared-logic tests. A context/evidence pair exists only when a sealed PASS
 * record is bound to the current commit/tree and the current dual-artifact
 * manifest, and the evidence report carries the exact record/archive link.
 * TUI records whose source mapping is SOURCE_MAPPING_UNVERIFIED remain
 * unverified contexts and can never become SUPPORTED rules.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyCertificationRecord } from '../../packages/distribution/src/internal/certification.ts'
import {
  ACTIVE_CAPABILITIES,
  MANDATORY_CAPABILITIES,
  canonicalJson,
  digestReport,
  distinctCapabilityChecks,
  isHash,
  mapTargetsToContexts,
  normalizeTargetVersion,
  resolveSupportVersions,
  sealedHostVersions,
  matchesTuiBackend,
  stableId,
} from './capability-catalog.mjs'
import { managedCapabilities, readManagedCapabilityProof } from './managed-capability-proof.mjs'
import { resolveCertificationProfile } from './certification-profile.mjs'
import { caseEntries } from './acceptance-migration.mjs'
import { readSupportVersions } from './acceptance-matrix.mjs'
import {
  CERTIFICATION_ARTIFACTS,
  CERTIFICATION_RUNS,
  activeManifestIssue,
  gitIdentity,
  manifestProvenanceIssue,
  recordArtifactMatchesManifest,
  readDualArtifactManifest,
  readTargets,
  readValidatedCertificationRecords,
} from './certification.mjs'

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const SURFACES_FILE = 'scripts/certification/capability-surfaces.json'
export const SPEC_CONTEXT = 'stage-6'

const ACTIVE_SET = new Set(ACTIVE_CAPABILITIES)
const STATUSES = Object.freeze(['SUPPORTED', 'CONDITIONAL', 'UNSUPPORTED', 'UNVERIFIED'])
const SHA = /^[0-9a-f]{40}$/u
const SOURCE_MAPPINGS = new Set(['verified', 'SOURCE_MAPPING_UNVERIFIED'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function uniqueErrors(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    const text = String(value)
    if (seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** Validate explicit documentation/UI matrices and knownUnsupported declarations. */
export function validateCapabilitySurfaces(surfaces) {
  const errors = []
  if (!isPlainObject(surfaces)) return ['capability surfaces must be a JSON object']
  for (const key of Object.keys(surfaces)) {
    if (!['schema', 'source', 'docs', 'ui', 'knownUnsupported'].includes(key)) errors.push(`unknown field "${key}"`)
  }
  if (surfaces.schema !== 1) errors.push('schema must be 1')
  for (const matrix of ['docs', 'ui']) {
    const value = surfaces[matrix]
    if (!isPlainObject(value)) {
      errors.push(`${matrix} must be an object mapping every active capability to a status`)
      continue
    }
    for (const key of Object.keys(value)) {
      if (!ACTIVE_SET.has(key)) errors.push(`${matrix} declares unknown capability "${key}"`)
    }
    for (const cap of ACTIVE_CAPABILITIES) {
      if (!Object.prototype.hasOwnProperty.call(value, cap)) {
        errors.push(`${matrix} is missing capability "${cap}"`)
        continue
      }
      if (!STATUSES.includes(value[cap])) errors.push(`${matrix}.${cap} must be one of ${STATUSES.join(', ')}`)
    }
  }
  if (!Array.isArray(surfaces.knownUnsupported)) {
    errors.push('knownUnsupported must be an array of active capability ids')
  } else {
    const seen = new Set()
    for (const cap of surfaces.knownUnsupported) {
      if (!isText(cap) || !ACTIVE_SET.has(cap)) errors.push(`knownUnsupported entry "${String(cap)}" is not an active capability`)
      if (seen.has(cap)) errors.push(`duplicate knownUnsupported entry "${String(cap)}"`)
      seen.add(cap)
    }
  }
  return errors
}

/** Read the checked-in documentation/UI matrices and knownUnsupported declarations. */
export function readCapabilitySurfaces(root = REPO_ROOT) {
  const path = join(root, SURFACES_FILE)
  if (!existsSync(path)) throw new Error(`missing ${SURFACES_FILE}`)
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  const errors = validateCapabilitySurfaces(parsed)
  if (errors.length > 0) throw new Error(`invalid ${SURFACES_FILE}: ${errors.join('; ')}`)
  return {
    schema: parsed.schema,
    source: parsed.source,
    docs: { ...parsed.docs },
    ui: { ...parsed.ui },
    knownUnsupported: [...parsed.knownUnsupported],
  }
}

function normalizeIdentity(identity) {
  if (!isPlainObject(identity)) return undefined
  if (typeof identity.testedCommit !== 'string' || !SHA.test(identity.testedCommit)) return undefined
  if (typeof identity.testedTree !== 'string' || !SHA.test(identity.testedTree)) return undefined
  if (typeof identity.dirty !== 'boolean') return undefined
  return { testedCommit: identity.testedCommit, testedTree: identity.testedTree, dirty: identity.dirty }
}

function manifestArtifacts(manifest) {
  return Array.isArray(manifest?.artifacts) ? manifest.artifacts : []
}

function recordMatchesTargetAxes(target, environment, supportVersions) {
  if (!isPlainObject(target) || !isPlainObject(environment)) return { ok: false, reason: 'target or environment identity is missing' }
  if (environment.host !== target.host) return { ok: false, reason: `host ${String(environment.host)} does not match target host ${String(target.host)}` }
  if (environment.platform !== target.platform) return { ok: false, reason: `platform ${String(environment.platform)} does not match target platform ${String(target.platform)}` }
  if (!Array.isArray(target.modes) || !target.modes.includes(environment.mode)) return { ok: false, reason: `mode ${String(environment.mode)} is not declared by target ${target.id}` }
  if (!Array.isArray(target.backends) || !target.backends.includes(environment.backend)) return { ok: false, reason: `backend ${String(environment.backend)} is not declared by target ${target.id}` }
  if (!isText(target.artifact) || target.artifact !== environment.hostArtifact) {
    return { ok: false, reason: `host artifact ${String(environment.hostArtifact)} does not match target artifact ${String(target.artifact)}` }
  }
  const targetVersion = typeof target.dshVersion === 'string' ? target.dshVersion : ''
  const environmentVersion = environment.dshVersion
  if (environment.host === 'tui') {
    return targetVersion === 'tui-0.20.2' && environment.hostArtifact === 'tui-npm' && environmentVersion === '0.20.2'
      ? { ok: true } : { ok: false, reason: 'TUI target requires the exact frontend and npm artifact' }
  }
  if (targetVersion.startsWith('tui')) return { ok: false, reason: 'a TUI version cannot identify a DSH host' }
  if (targetVersion === 'support-matrix') {
    const supported = resolveSupportVersions(supportVersions).map(normalizeTargetVersion)
    if (!supported.includes(environmentVersion)) {
      return { ok: false, reason: `environment version ${String(environment.dshVersion)} is outside the support matrix` }
    }
    return { ok: true }
  }
  if (!isText(targetVersion)) return { ok: false, reason: 'target has no exact version' }
  if (normalizeTargetVersion(targetVersion) !== environmentVersion) {
    return { ok: false, reason: `environment version ${String(environment.dshVersion)} does not match target version ${targetVersion}` }
  }
  return { ok: true }
}

function caseMap(input) {
  if (input instanceof Map) return input
  if (Array.isArray(input)) return new Map(input.filter(item => isPlainObject(item) && isText(item.id)).map(item => [item.id, item]))
  if (isPlainObject(input)) return new Map(Object.entries(input))
  return new Map()
}

function emptyResult(targets, supportVersions, errors, records = []) {
  const { missingTargets } = mapTargetsToContexts(targets, [], supportVersions)
  return {
    contexts: [],
    evidence: [],
    expectedReports: {},
    missingTargets,
    links: [],
    errors: uniqueErrors(errors),
    records,
  }
}

/**
 * Pure derivation from already validated sealed records and explicit current
 * identity/manifest/targets/cases fixtures.
 */
export function deriveCapabilityInputs({
  records: rawRecords = [],
  managedProof,
  identity,
  manifest,
  targets = [],
  supportVersions,
  supportMatrix,
  dshBaseline,
  cases = [],
  errors: initialErrors = [],
} = {}) {
  const errors = [...(Array.isArray(initialErrors) ? initialErrors : [])]
  const targetList = Array.isArray(targets) ? targets : []
  const supportInput = supportVersions ?? supportMatrix
  const resolvedSupport = resolveSupportVersions(supportInput)
  const rawList = Array.isArray(rawRecords)
    ? rawRecords
    : isPlainObject(rawRecords) && Array.isArray(rawRecords.records) ? rawRecords.records : []
  const currentIdentity = normalizeIdentity(identity)

  if (rawList.length > 0 && currentIdentity === undefined) {
    errors.push('current commit/tree identity is unavailable or invalid; sealed certification records cannot map')
    return emptyResult(targetList, resolvedSupport, errors)
  }
  if (currentIdentity?.dirty === true && rawList.length > 0) {
    errors.push('working tree is dirty; sealed certification evidence cannot map to uncommitted changes')
    return emptyResult(targetList, resolvedSupport, errors)
  }

  // Evidence IDs and certification links both rely on a unique sealed run.
  const runs = new Set()
  for (const record of rawList) {
    if (!isText(record?.runId)) continue
    if (runs.has(record.runId)) {
      errors.push('duplicate certification run ' + record.runId)
      return emptyResult(targetList, resolvedSupport, errors)
    }
    runs.add(record.runId)
  }

  const artifacts = manifestArtifacts(manifest)
  const casesById = caseMap(cases)
  const contextsById = new Map()
  const evidence = []
  const expectedReports = {}
  const links = []
  const eligibleRecords = []
  const observed = []

  rawList.forEach((record, index) => {
    const label = isPlainObject(record) && isText(record.runId) ? `record ${record.runId}` : `record #${index}`
    if (!isPlainObject(record)) {
      errors.push(`${label} must be an object`)
      return
    }
    if (record.fixture === true) {
      errors.push(`${label}: fixture records never count as certification evidence`)
      return
    }
    if (record.status !== 'PASS') {
      errors.push(`${label}: status ${String(record.status)} cannot produce capability context or evidence`)
      return
    }
    if (!isText(record.runId) || !isText(record.targetId) || !isText(record.caseId)) {
      errors.push(`${label}: missing runId, targetId, or caseId`)
      return
    }
    if (!isHash(record.digest) || !isPlainObject(record.archive) || !isHash(record.archive.sha256)) {
      errors.push(`${label}: missing sealed digest or archive sha256`)
      return
    }
    if (record.specCommit !== currentIdentity?.testedCommit || record.testedCommit !== currentIdentity?.testedCommit ||
      record.testedTree !== currentIdentity?.testedTree) {
      errors.push(`${label}: stale commit/tree (${String(record.testedCommit)}/${String(record.testedTree)}) does not match current ${currentIdentity?.testedCommit}/${currentIdentity?.testedTree}`)
      return
    }
    if (!isPlainObject(record.artifact) || !isPlainObject(record.environment)) {
      errors.push(`${label}: missing artifact or environment identity`)
      return
    }
    if (!Array.isArray(record.checks) || record.checks.length === 0) {
      errors.push(`${label}: missing checks`)
      return
    }
    if (record.checks.some(check => !isPlainObject(check) || check.result !== 'pass')) {
      errors.push(`${label}: not every sealed check passed`)
      return
    }
    if (!SOURCE_MAPPINGS.has(record.sourceMapping)) {
      errors.push(`${label}: invalid sourceMapping ${String(record.sourceMapping)}`)
      return
    }
    if (record.sourceMapping === 'SOURCE_MAPPING_UNVERIFIED' && record.environment.host !== 'tui') {
      errors.push(`${label}: only TUI may carry SOURCE_MAPPING_UNVERIFIED`)
      return
    }

    const { artifact, environment, build } = record
    const tarball = artifact.tarballSha256
    const core = artifact.coreDigest
    const provider = artifact.packageDigest
    // adapter = sealed build input digest; runtime = sealed build flags digest
    // (node/abi/platform/arch/buildKey). Keeping runtime stable across cases of
    // the same build lets exact-environment evidence share one context; the
    // per-run record digest and archive sha stay in the report certification link.
    const adapter = build?.inputDigest
    const runtime = build?.flagsDigest
    if (!isText(artifact.name) || !isText(artifact.version) || !isHash(tarball) || !isHash(core) || !isHash(provider) || !isHash(adapter) || !isHash(runtime)) {
      errors.push(`${label}: artifact/build identity is incomplete or malformed`)
      return
    }

    const target = targetList.find(item => isPlainObject(item) && item.id === record.targetId)
    if (target === undefined) {
      errors.push(`${label}: target ${record.targetId} is not a current release target`)
      return
    }
    const targetAxes = recordMatchesTargetAxes(target, environment, resolvedSupport)
    if (!targetAxes.ok) {
      errors.push(`${label}: ${targetAxes.reason}`)
      return
    }

    if (artifacts.length === 0) {
      errors.push(`${label}: no current dual-artifact manifest entry is available`)
      return
    }
    const manifestArtifact = artifacts.find(item => isPlainObject(item)
      && item.name === artifact.name
      && item.version === artifact.version
      && item.tarballSha256 === tarball)
    if (manifestArtifact === undefined) {
      errors.push(`${label}: stale artifact identity ${artifact.name}@${artifact.version} (${tarball}) does not match the current dual-artifact manifest`)
      return
    }
    if (isHash(manifestArtifact.coreDigest) && manifestArtifact.coreDigest !== core) {
      errors.push(`${label}: stale artifact coreDigest does not match the current dual-artifact manifest`)
      return
    }
    if (isHash(manifestArtifact.packageDigest) && manifestArtifact.packageDigest !== provider) {
      errors.push(`${label}: stale artifact packageDigest does not match the current dual-artifact manifest`)
      return
    }

    const issue = manifestProvenanceIssue(manifest, currentIdentity)
    if (issue || !recordArtifactMatchesManifest(record, manifest)) {
      errors.push(`${label}: ${issue ?? 'stale artifact, source, toolchain or runtime identity'}`)
      return
    }
    const versions = sealedHostVersions(record)
    if (!versions || (environment.host === 'tui' && !matchesTuiBackend(record, resolvedSupport, dshBaseline))) {
      errors.push(`${label}: missing or mismatched sealed TUI backend version`)
      return
    }
    try {
      verifyCertificationRecord(record)
    } catch {
      errors.push(`${label}: invalid sealed certification record or digest`)
      return
    }
    // The frozen Certification schema has no backend/hostArtifact field; those
    // axes belong to target/requirement coverage, not the capability context.
    // Keeping them out of the seed prevents duplicate contexts with identical
    // public fields for different backends or host artifacts.
    const contextSeed = {
      targetId: record.targetId,
      mode: environment.mode,
      host: environment.host,
      ...versions,
      os: environment.platform,
      osBuild: environment.osBuild,
      arch: environment.arch,
      node: environment.node,
      abi: environment.abi,
      packageName: artifact.name,
      version: artifact.version,
      tarball,
      core,
      adapter,
      provider,
      runtime,
      source: record.sourceMapping,
    }
    const contextId = stableId(`context|${canonicalJson(contextSeed)}`)
    const context = {
      id: contextId,
      mode: environment.mode,
      host: environment.host,
      ...versions,
      os: environment.platform,
      osBuild: environment.osBuild,
      arch: environment.arch,
      node: environment.node,
      abi: environment.abi,
      packageName: artifact.name,
      version: artifact.version,
      tarball,
      core,
      adapter,
      provider,
      runtime,
      source: record.sourceMapping,
    }
    if (!contextsById.has(contextId)) contextsById.set(contextId, context)
    eligibleRecords.push(record)
    observed.push({ contextId, targetId: record.targetId, mode: environment.mode, packageName: artifact.name })

    const caseItem = casesById.get(record.caseId)
    if (caseItem === undefined) {
      errors.push(`${label}: acceptance case ${record.caseId} was not found; no capability evidence produced`)
      return
    }
    // A case declares an obligation. Only observed, capability-specific
    // positive/negative pairs can supply evidence for it. Other Host facts
    // remain in the sealed record without a broader claim.
    const tags = [...new Set(record.checks.flatMap(check => check.capabilities ?? []))]
    const unknown = tags.filter(cap => !ACTIVE_SET.has(cap))
    if (unknown.length) errors.push(label + ': unknown observed capabilities ' + unknown.join(', '))
    const paired = tags.filter(cap => ACTIVE_SET.has(cap) && distinctCapabilityChecks(record, cap)).sort()
    const native = managedCapabilities(managedProof, record)
    for (const scope of ['native', 'portable']) {
      const caps = paired.filter(cap => (scope === 'native') === native.includes(cap))
      if (caps.length === 0) continue
      const denyChecks = caps.flatMap(cap => distinctCapabilityChecks(record, cap).deny)
      const negatives = denyChecks.map(check => ({
        id: stableId(`negative|${record.runId}|${check.id}`),
        result: 'pass',
        code: check.denialCode,
        observedAbsent: true,
      }))
      const markers = record.checks.map(check => ({
        name: `${String(check.kind)}:${String(check.id)}`,
        ok: check.result === 'pass' && (check.kind !== 'deny' || (check.zeroSideEffect === true && isText(check.denialCode))),
      }))
      const caseUuid = stableId(`case|${record.caseId}`)
      const report = {
        testedCommit: record.testedCommit,
        specContext: SPEC_CONTEXT,
        contexts: [contextId],
        caps,
        cases: [{ id: caseUuid, result: 'pass' }],
        negative: negatives,
        markers,
        artifact: {
          packageName: artifact.name,
          version: artifact.version,
          node: environment.node,
          abi: environment.abi,
          arch: environment.arch,
          tarball,
          core,
          adapter,
          provider,
          runtime,
        },
        host: environment.host,
        os: environment.platform,
        mode: environment.mode,
        result: 'pass',
        certification: {
          runId: record.runId,
          recordDigest: record.digest,
          archiveSha256: record.archive.sha256,
          targetId: record.targetId,
        },
        ...(scope === 'native' ? { managedIndexSha256: managedProof.indexSha256 } : {}),
        sealedRecordDigest: record.digest,
        runId: record.runId,
        targetId: record.targetId,
        environment,
        sealedArtifact: artifact,
        checks: record.checks,
        obligations: Array.isArray(record.obligations) ? [...record.obligations] : [],
        archive: record.archive,
        sourceMapping: record.sourceMapping,
      }
      const reportDigest = digestReport(report)
      const evidenceId = stableId(`evidence|${record.runId}|${contextId}|${caps.join(',')}`)
      const evidenceRecord = {
        id: evidenceId,
        report: reportDigest,
        revision: record.testedCommit,
        contexts: [contextId],
        caps,
        scope,
        cases: [caseUuid],
        negative: negatives.map(item => item.id),
        result: 'pass',
      }
      evidence.push(evidenceRecord)
      expectedReports[evidenceId] = report
      links.push({
        evidenceId,
        contextId,
        targetId: record.targetId,
        runId: record.runId,
        recordDigest: record.digest,
        archiveSha256: record.archive.sha256,
        caseId: record.caseId,
        capabilities: [...caps],
      })
    }
  })

  const contexts = [...contextsById.values()]
  const { missingTargets } = mapTargetsToContexts(targetList, contexts, resolvedSupport)
  return {
    contexts,
    evidence,
    expectedReports,
    missingTargets,
    links,
    errors: uniqueErrors(errors),
    records: eligibleRecords,
    observed,
    managedProof,
  }
}

function normalizeValidatedResult(loaded) {
  if (Array.isArray(loaded)) return { records: loaded, errors: [] }
  if (isPlainObject(loaded)) {
    const records = Array.isArray(loaded.records) ? loaded.records : Array.isArray(loaded.validated) ? loaded.validated : []
    const errors = Array.isArray(loaded.errors) ? loaded.errors.map(error => (typeof error === 'string' ? error : error?.message ?? String(error))) : []
    return { records, errors }
  }
  return { records: [], errors: ['readValidatedCertificationRecords returned an invalid result'] }
}

/**
 * Load sealed certification records, current identity, dual-artifact manifest,
 * release targets, support matrix, and acceptance cases for a repository root.
 */
export function loadCapabilityInputs(root = REPO_ROOT, options = {}) {
  const errors = []
  let records = []
  if (options.records !== undefined) {
    const normalized = normalizeValidatedResult(options.records)
    records = normalized.records
    errors.push(...normalized.errors)
  } else {
    try {
      const loaded = normalizeValidatedResult(readValidatedCertificationRecords(root))
      records = loaded.records
      errors.push(...loaded.errors)
    } catch (error) {
      errors.push(`validated certification records unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let identity = options.identity
  if (identity === undefined) {
    try {
      const value = gitIdentity(root)
      identity = { testedCommit: value.testedCommit, testedTree: value.testedTree, dirty: value.dirty }
    } catch (error) {
      errors.push(`git identity unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let manifest = options.manifest
  if (manifest === undefined) {
    try {
      const current = readDualArtifactManifest(root)
      if (current !== undefined) {
        const issue = activeManifestIssue(root, current)
        if (issue) throw new Error(issue)
        manifest = current
      }
    } catch (error) {
      errors.push(`dual-artifact manifest invalid: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (manifest === undefined) errors.push('dual-artifact manifest is missing; run build:artifacts')
  }

  let targets = options.targets
  if (targets === undefined) {
    try {
      targets = readTargets(root, {
        profile: options.profile,
        ...(options.env === undefined ? {} : { env: options.env }),
      })
    } catch (error) {
      errors.push(`release targets unavailable: ${error instanceof Error ? error.message : String(error)}`)
      targets = []
    }
  }

  let supportVersions = options.supportVersions ?? options.supportMatrix
  if (supportVersions === undefined) {
    try {
      supportVersions = readSupportVersions(root).local
    } catch (error) {
      errors.push(`support matrix unavailable: ${error instanceof Error ? error.message : String(error)}`)
      supportVersions = []
    }
  }

  let cases = options.cases
  if (cases === undefined) {
    try {
      cases = caseEntries(root)
    } catch (error) {
      errors.push(`acceptance cases unavailable: ${error instanceof Error ? error.message : String(error)}`)
      cases = []
    }
  }

  const profile = resolveCertificationProfile(root, { profile: options.profile, env: options.env, fallbackTargets: targets })
  let managedProof
  try {
    managedProof = readManagedCapabilityProof({
      source: options.managedSource,
      identity,
      records,
      mandatory: MANDATORY_CAPABILITIES,
      archiveFile: options.archiveFile ?? (record => join(root, CERTIFICATION_RUNS, record.runId + '.jsonl')),
    })
  } catch (error) {
    errors.push(error?.message?.startsWith('managed capability proof: ')
      ? error.message : 'managed capability proof: invalid or unreadable independent observations')
  }
  const derived = deriveCapabilityInputs({
    records,
    managedProof,
    identity,
    manifest,
    targets,
    supportVersions,
    dshBaseline: profile.dshBaseline,
    cases,
    errors,
  })
  return { ...derived, targets }
}


/** Diagnostics only. Never turn the cross product into certification slots. */
export function managedObservations(inputs, targets) {
  return targets.flatMap(target => target.modes.flatMap(mode => CERTIFICATION_ARTIFACTS.map(packageName => {
    const records = (inputs.observed ?? []).filter(record => record.targetId === target.id && record.mode === mode &&
      record.packageName === packageName)
    const ids = new Set(records.map(record => record.contextId))
    const missing = MANDATORY_CAPABILITIES.filter(cap => !ids.size || [...ids].some(id =>
      !inputs.evidence.some(row => row.scope === 'native' && row.contexts.includes(id) && row.caps.includes(cap))))
    return {
      targetId: target.id, platform: target.platform, host: target.host, mode, packageName,
      records: records.length, missing,
      status: records.length === 0 ? 'NOT_RUN' : missing.length ? 'UNVERIFIED' : 'OBSERVED',
    }
  })))
}
