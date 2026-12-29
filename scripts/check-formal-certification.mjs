#!/usr/bin/env node
/**
 * Strict formal certification gate (S6-6).
 *
 * Requires: a current dual-artifact manifest; all declared release targets
 * certified by verified immutable sealed records for the exact current
 * commit/tree; an existing capability catalog; all six capability gates green
 * with certification links verified against the sealed records; and no
 * SUPPORTED/CONDITIONAL capability backed by an unverified source or a record
 * outside the exact certified target/artifact. This command never writes files.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import {
  CATALOG_FILE,
  REPO_ROOT,
  MANDATORY_CAPABILITIES,
  buildCatalog,
  matchesSealedVersions,
  runSixGates,
  targetMatchesContext,
  validateCatalogSchema,
} from './lib/capability-catalog.mjs'
import { loadCapabilityInputs, managedObservations, readCapabilitySurfaces } from './lib/capability-inputs.mjs'
import { readSupportVersions } from './lib/acceptance-matrix.mjs'
import { resolveCertificationProfile } from './lib/certification-profile.mjs'
import {
  checkCertificationRegistry,
  activeManifestIssue,
  gitIdentity,
  manifestProvenanceIssue,
  normalizeDualManifest,
  readDualArtifactManifest,
  readTargets,
} from './lib/certification.mjs'

const USAGE = 'usage: node scripts/check-formal-certification.mjs [--json] [--root <dir>] [--manifest <file>] [--profile <id>]'

function parseArgs(argv) {
  const options = { json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--root') options.root = argv[++index]
    else if (arg === '--manifest') options.manifest = argv[++index]
    else if (arg === '--profile') {
      const value = argv[++index]
      if (value === undefined || value.trim().length === 0) throw new Error('--profile requires a profile id')
      options.profile = value
    } else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

function uniqueStrings(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    if (value === undefined || value === null) continue
    const text = typeof value === 'string' ? value : String(value)
    if (seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

function loadManifest(root, provided) {
  if (provided !== undefined) {
    const path = resolve(root, provided)
    if (!existsSync(path)) throw new Error(`dual-artifact manifest not found: ${provided}`)
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    return normalizeDualManifest(dirname(path), raw)
  }
  const manifest = readDualArtifactManifest(root)
  if (manifest === undefined) throw new Error('dual-artifact manifest is missing; run build:artifacts')
  return manifest
}

function emptyCertification(identity, manifestLabel) {
  return {
    manifest: manifestLabel,
    manifestPresent: false,
    certification: false,
    status: 'UNVERIFIED',
    testedCommit: identity?.testedCommit ?? '',
    testedTree: identity?.testedTree ?? '',
    targets: 0,
    certified: 0,
    records: 0,
    currentRecords: 0,
    staleRecords: 0,
    missing: [],
    conflicts: [],
    distributions: { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0, UNVERIFIED: 0 },
    verdicts: [],
  }
}

// Keep the administrator's original receiver and both read ports across
// callbacks and asynchronous shard checks. Only the proof reader can validate
// the index and observations. This binding never supplies an approval.
export function bindManagedSource(options) {
  if (!Object.hasOwn(options, 'managedSource')) return undefined
  const source = options.managedSource
  if (source === undefined) return undefined
  const inspect = source?.inspectManagedEvidence
  const read = source?.readManagedEvidence
  if (typeof inspect !== 'function' || typeof read !== 'function') {
    throw new Error('missing independent management source')
  }
  const attached = () => {
    if (!Object.hasOwn(options, 'managedSource') || options.managedSource !== source ||
      source.inspectManagedEvidence !== inspect || source.readManagedEvidence !== read) {
      throw new Error('independent management source changed')
    }
  }
  let pin
  return Object.freeze({
    inspectManagedEvidence() {
      attached()
      const current = structuredClone(inspect.call(source))
      attached()
      if (!current || typeof current !== 'object') throw new Error('missing independent management approval')
      if (pin === undefined) pin = structuredClone(current)
      else if (!isDeepStrictEqual(current, pin)) throw new Error('management approval changed during review')
      return current
    },
    readManagedEvidence() {
      attached()
      const bytes = read.call(source)
      attached()
      return bytes
    },
  })
}

/**
 * Evaluate the strict formal certification gate without writing anything.
 * @returns structured `{ok,errors,testedCommit,testedTree,supported,conditional,certification,capability}`.
 */
export function checkFormalCertification(root = REPO_ROOT, options = {}) {
  const errors = []
  const capabilityErrors = []
  let managedSource
  try {
    managedSource = bindManagedSource(options)
  } catch {
    capabilityErrors.push('missing independent management source')
  }
  if (managedSource && ['identity', 'targets', 'cases', 'records'].some(key => options[key] !== undefined)) {
    capabilityErrors.push('managed certification requires the clean checkout and sealed registry')
    managedSource = undefined
  }
  if (managedSource) root = realpathSync.native(root)
  let identity
  if (options.identity !== undefined) identity = options.identity
  else {
    try {
      identity = gitIdentity(root)
    } catch (error) {
      errors.push(`git identity unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (identity?.dirty === true) errors.push('working tree is dirty; formal certification requires a clean commit/tree')

  let manifest
  let manifestLabel = options.manifest ?? null
  try {
    manifest = options.manifestValue ?? loadManifest(root, options.manifest)
    if (manifestLabel === null) manifestLabel = typeof manifest?.directory === 'string' ? relative(root, manifest.directory).split('\\').join('/') : null
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }
  if (manifest !== undefined) {
    try {
      const issue = manifestProvenanceIssue(manifest, identity) ?? activeManifestIssue(root, manifest)
      if (issue) errors.push('dual artifact manifest: ' + issue)
    } catch (error) {
      errors.push('dual artifact manifest: ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  let profile
  try {
    profile = resolveCertificationProfile(root, { profile: options.profile })
  } catch (error) {
    errors.push(`certification profile unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  let declaredTargets = []
  try {
    declaredTargets = readTargets(root, profile === undefined ? { profile: options.profile } : { profile: profile.id })
  } catch (error) {
    errors.push(`release targets unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const targets = Array.isArray(options.targets) ? options.targets : declaredTargets
  const expectedTargetCount = profile?.expectedTargets ?? 0

  const certificationResult = emptyCertification(identity, manifestLabel)
  if (manifest === undefined) {
    errors.push('dual-artifact manifest is required for formal certification')
  } else {
    certificationResult.manifestPresent = true
    let check
    try {
      const registryProfile = profile?.id ?? options.profile
      check = checkCertificationRegistry(root, {
        manifest,
        specCommit: identity?.testedCommit,
        ...(options.identity === undefined ? {} : { identity: options.identity }),
        ...(registryProfile === undefined ? {} : { profile: registryProfile }),
      })
    } catch (error) {
      errors.push(`certification registry invalid: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (check !== undefined) {
      const verdicts = Array.isArray(check.verdicts) ? check.verdicts : []
      const missingVerdicts = verdicts
        .filter(verdict => verdict?.certified !== true || verdict?.status !== 'PASS')
        .map(verdict => verdict?.targetId)
        .filter(value => typeof value === 'string')
      const extraMissing = Array.isArray(check.missing)
        ? check.missing.map(item => (typeof item === 'string' ? item : item?.targetId)).filter(value => typeof value === 'string')
        : []
      let conflicts = []
      if (Array.isArray(check.conflicts)) {
        conflicts = check.conflicts.map(item => (typeof item === 'string' ? item : item?.targetId ?? JSON.stringify(item)))
      } else if (Number.isInteger(check.conflicts) && check.conflicts > 0) {
        conflicts = [`${check.conflicts} conflicting certification record(s)`]
      }
      const distributions = { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0, UNVERIFIED: 0, ...(check.distributions ?? {}) }
      certificationResult.manifestPresent = true
      certificationResult.certification = check.certification === true
      certificationResult.status = check.status ?? (certificationResult.certification ? 'PASS' : 'NOT_RUN')
      certificationResult.testedCommit = check.testedCommit ?? identity?.testedCommit ?? ''
      certificationResult.testedTree = check.testedTree ?? identity?.testedTree ?? ''
      certificationResult.targets = Number.isInteger(check.targets) ? check.targets : verdicts.length
      certificationResult.certified = Number.isInteger(check.certified)
        ? check.certified
        : verdicts.filter(verdict => verdict?.certified === true).length
      certificationResult.records = Number.isInteger(check.records) ? check.records : 0
      certificationResult.currentRecords = Number.isInteger(check.currentRecords) ? check.currentRecords : 0
      certificationResult.staleRecords = Number.isInteger(check.staleRecords) ? check.staleRecords : 0
      certificationResult.missing = uniqueStrings([...missingVerdicts, ...extraMissing])
      certificationResult.conflicts = uniqueStrings(conflicts)
      certificationResult.distributions = distributions
      certificationResult.profile = check.profile
      certificationResult.requirements = check.requirements
      certificationResult.covered = check.covered
      certificationResult.verdicts = verdicts

      if (!certificationResult.certification) errors.push('certification registry does not certify all targets for the current commit/tree')
      if (profile === undefined) errors.push('certification profile is unavailable')
      else if (declaredTargets.length !== profile.expectedTargets) errors.push(`expected ${profile.expectedTargets} profile certification targets, found ${declaredTargets.length}`)
      if (certificationResult.targets !== expectedTargetCount) errors.push(`certification target count ${certificationResult.targets} does not match profile targets ${expectedTargetCount}`)
      if (certificationResult.certified !== expectedTargetCount) errors.push(`certified target count ${certificationResult.certified}/${expectedTargetCount} is incomplete`)
      if (certificationResult.staleRecords !== 0) errors.push(`certification registry has ${certificationResult.staleRecords} stale record(s)`)
      if (Number.isInteger(check.staleArtifactRecords) && check.staleArtifactRecords !== 0) {
        errors.push(`certification registry has ${check.staleArtifactRecords} record(s) with stale artifact identity`)
      }
      if (certificationResult.missing.length > 0) errors.push(`missing certified targets: ${certificationResult.missing.join(', ')}`)
      if (certificationResult.conflicts.length > 0) errors.push(`conflicting certification records: ${certificationResult.conflicts.join(', ')}`)
    }
  }

  let supportVersions
  try {
    supportVersions = readSupportVersions(root).local
  } catch (error) {
    capabilityErrors.push(`support matrix unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  let inputs
  try {
    inputs = loadCapabilityInputs(root, {
      managedSource,
      identity,
      manifest,
      targets,
      supportVersions,
      ...(options.profile === undefined && profile === undefined ? {} : { profile: options.profile ?? profile?.id }),
      ...(options.cases === undefined ? {} : { cases: options.cases }),
      ...(options.records === undefined ? {} : { records: options.records }),
    })
  } catch (error) {
    capabilityErrors.push(`capability inputs unavailable: ${error instanceof Error ? error.message : String(error)}`)
    inputs = { contexts: [], evidence: [], expectedReports: {}, missingTargets: targets, links: [], errors: [], records: [] }
  }
  for (const message of inputs.errors ?? []) capabilityErrors.push(message)

  let surfaces
  try {
    surfaces = readCapabilitySurfaces(root)
  } catch (error) {
    capabilityErrors.push(error instanceof Error ? error.message : String(error))
  }

  const catalogPath = resolve(root, CATALOG_FILE)
  const catalogPresent = existsSync(catalogPath)
  let catalogValue
  let catalogObject
  if (catalogPresent) {
    catalogValue = readFileSync(catalogPath, 'utf8')
    const schema = validateCatalogSchema(catalogValue)
    catalogObject = schema.catalog
    if (!schema.ok) capabilityErrors.push(`capability catalog schema invalid: ${schema.issues.length} issue(s)`)
  } else {
    capabilityErrors.push(`capability catalog not found at ${CATALOG_FILE}`)
    catalogValue = buildCatalog({ contexts: [] })
  }

  const targetsForGates = targets.length > 0 ? targets : declaredTargets
  const result = runSixGates({
    catalog: catalogValue,
    targets: targetsForGates,
    root,
    supportVersions,
    docs: surfaces?.docs,
    ui: surfaces?.ui,
    knownUnsupported: surfaces?.knownUnsupported,
    expectedReports: inputs.expectedReports,
    certificationRecords: inputs.records,
    managedProof: inputs.managedProof,
    requireCertificationLinks: true,
    testedCommit: identity?.testedCommit,
    specContext: 'stage-6',
  })

  if (!inputs.managedProof) capabilityErrors.push('missing independent management approval and observations')
  for (const id of MANDATORY_CAPABILITIES) {
    if (!inputs.contexts.length || inputs.contexts.some(context => result.compiled?.[context.id]?.[id]?.status !== 'SUPPORTED')) {
      capabilityErrors.push('missing verified mandatory capability in one or more observed contexts: ' + id)
    }
  }
  let unverifiedSourceSupported = 0
  if (catalogObject !== undefined && Array.isArray(catalogObject.rules)) {
    const derivedEvidence = new Map((inputs.evidence ?? []).map(record => [record.id, record]))
    const reports = inputs.expectedReports ?? {}
    const recordsByRunId = new Map((inputs.records ?? []).map(record => [record.runId, record]))
    const catalogContexts = new Map((Array.isArray(catalogObject.contexts) ? catalogObject.contexts : [])
      .filter(context => context !== null && typeof context === 'object')
      .map(context => [context.id, context]))
    const certifiedTargets = new Set((certificationResult.verdicts ?? [])
      .filter(verdict => verdict?.certified === true && verdict?.status === 'PASS')
      .map(verdict => verdict.targetId))
    const findTarget = targetId => targetsForGates.find(target => target?.id === targetId)

    catalogObject.rules.forEach((rule, ruleIndex) => {
      if (rule === null || typeof rule !== 'object') return
      const status = rule.verdict?.status
      if (status !== 'SUPPORTED' && status !== 'CONDITIONAL') return
      const ruleContexts = Array.isArray(rule.contexts) ? rule.contexts : []
      for (const contextId of ruleContexts) {
        const context = catalogContexts.get(contextId)
        if (context === undefined) {
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) references missing context ${String(contextId)}`)
        } else if (context.source !== 'verified') {
          if (context.source === 'SOURCE_MAPPING_UNVERIFIED') unverifiedSourceSupported += 1
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) claims ${status} in unverified-source context ${String(contextId)} (${String(context.source)})`)
        }
      }
      const evidenceIds = Array.isArray(rule.verdict?.evidence) ? rule.verdict.evidence : []
      if (evidenceIds.length === 0) capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) claims ${status} without certification evidence`)
      for (const evidenceId of evidenceIds) {
        const derived = derivedEvidence.get(evidenceId)
        if (derived === undefined) {
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} is not backed by a current sealed certification record`)
          continue
        }
        if (!Array.isArray(derived.caps) || !derived.caps.includes(rule.cap)) {
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} does not cover that capability`)
        }
        const report = reports[evidenceId]
        const link = report?.certification
        const record = link === undefined ? undefined : recordsByRunId.get(link.runId)
        if (report === undefined || link === undefined || record === undefined) {
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} is missing a sealed certification link`)
          continue
        }
        if (link.recordDigest !== record.digest || link.archiveSha256 !== record.archive?.sha256 || link.targetId !== record.targetId) {
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} has a forged or cross-record certification link`)
        }
        if (record.sourceMapping !== 'verified') {
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} uses unverified source mapping ${String(record.sourceMapping)}`)
        }
        if (!certifiedTargets.has(link.targetId)) {
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} targets uncertified ${String(link.targetId)}`)
        }
        const recordTarget = findTarget(link.targetId)
        if (recordTarget === undefined) {
          capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} targets unknown ${String(link.targetId)}`)
        }
        for (const contextId of Array.isArray(derived.contexts) ? derived.contexts : []) {
          const context = catalogContexts.get(contextId)
          if (context === undefined) {
            capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} references missing context ${String(contextId)}`)
            continue
          }
          if (context.source !== 'verified') {
            capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} uses unverified-source context ${String(contextId)}`)
          }
          if (record.sourceMapping !== 'verified' && context.source === 'verified') {
            capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} promotes SOURCE_MAPPING_UNVERIFIED evidence`)
          }
          if (recordTarget !== undefined && !targetMatchesContext(recordTarget, context, supportVersions)) {
            capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} context ${String(contextId)} does not match certified target ${String(link.targetId)}`)
          }
          const artifact = record.artifact
          if (artifact !== undefined && (context.packageName !== artifact.name
            || context.version !== artifact.version
            || context.tarball !== artifact.tarballSha256
            || context.core !== artifact.coreDigest
            || context.provider !== artifact.packageDigest
            || context.adapter !== record.build?.inputDigest || context.runtime !== record.build?.flagsDigest)) {
            capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} context ${String(contextId)} is not the exact certified artifact`)
          }
          if (artifact !== undefined && record.environment !== undefined) {
            if (context.host !== record.environment.host || context.os !== record.environment.platform || context.mode !== record.environment.mode
              || ['node', 'abi', 'arch', 'osBuild'].some(key => context[key] !== record.environment[key])
              || !matchesSealedVersions(context, record)) {
              capabilityErrors.push(`rule ${ruleIndex} (${String(rule.cap)}) evidence ${String(evidenceId)} context ${String(contextId)} is not the exact certified environment`)
            }
          }
        }
      }
    })
  }

  for (const [name, gate] of Object.entries(result.gates ?? {})) {
    if (gate.ok === true) continue
    const first = gate.issues?.[0] ? `: ${gate.issues[0].pointer || '/'}: ${gate.issues[0].reason}` : ''
    errors.push(`capability gate ${name} failed (${gate.code}): ${gate.issues?.length ?? 0} issue(s)${first}`)
  }
  for (const message of capabilityErrors) errors.push(message)

  const capability = {
    ok: catalogPresent && result.ok === true && capabilityErrors.length === 0,
    catalogPath: relative(root, catalogPath).split('\\').join('/'),
    catalogPresent,
    managedIndexSha256: inputs.managedProof?.indexSha256 ?? null,
    observations: managedObservations(inputs, targetsForGates),
    gates: result.gates,
    counts: result.counts,
    verdicts: result.verdicts,
    contexts: Array.isArray(catalogObject?.contexts) ? catalogObject.contexts.length : 0,
    evidence: Array.isArray(catalogObject?.evidence) ? catalogObject.evidence.length : 0,
    supported: result.verdicts?.SUPPORTED ?? 0,
    conditional: result.verdicts?.CONDITIONAL ?? 0,
    unverifiedSourceSupported,
    errors: uniqueStrings(capabilityErrors),
  }

  const verifiedTargetCount = (certificationResult.verdicts ?? [])
    .filter(verdict => verdict?.certified === true && verdict?.status === 'PASS').length
  const finalErrors = uniqueStrings(errors)
  const ok = finalErrors.length === 0
    && certificationResult.manifestPresent === true
    && certificationResult.certification === true
    && certificationResult.missing.length === 0
    && certificationResult.conflicts.length === 0
    && certificationResult.staleRecords === 0
    && verifiedTargetCount === expectedTargetCount
    && profile !== undefined
    && expectedTargetCount === profile.expectedTargets
    && capability.ok === true
    && result.ok === true
  return {
    ok,
    errors: finalErrors,
    testedCommit: certificationResult.testedCommit || identity?.testedCommit || '',
    testedTree: certificationResult.testedTree || identity?.testedTree || '',
    supported: capability.supported,
    conditional: capability.conditional,
    certification: certificationResult,
    capability,
  }
}

// Gate diagnostics may contain runner paths, evidence text or exception
// details. The public CLI and aggregate carry only fixed codes and counts.
export function publicCapabilityGates(gates = {}) {
  return Object.fromEntries(['schema', 'completeness', 'evidence', 'condition', 'consistency', 'regression']
    .map(name => {
      const gate = gates[name]
      const ok = gate?.ok === true
      return [name, ok ? { ok, code: 'ok', issues: [] }
        : { ok, code: 'failed', issueCount: Array.isArray(gate?.issues) ? gate.issues.length : 0 }]
    }))
}

function publicFormalReport(result) {
  const { certification, capability } = result
  const { certification: complete, manifestPresent, testedCommit, testedTree, targets, certified, records,
    currentRecords, staleRecords, profile, requirements, covered } = certification
  const { ok, supported, conditional, contexts, evidence, counts, verdicts, unverifiedSourceSupported,
    catalogPresent, managedIndexSha256, observations } = capability
  const missingApproval = 'missing independent management approval and observations'
  return {
    ok: result.ok, testedCommit: result.testedCommit, testedTree: result.testedTree, supported, conditional,
    errors: result.errors.length ? ['formal certification failed'] : [], errorCount: result.errors.length,
    certification: {
      certification: complete, manifestPresent, testedCommit, testedTree, targets, certified, records, currentRecords,
      staleRecords, profile, requirements, covered, status: certification.status,
      missing: certification.missing, conflicts: certification.conflicts,
      verdicts: certification.verdicts.map(({ targetId, status, certified, required, covered }) =>
        ({ targetId, status, certified, required, covered })),
    },
    capability: {
      ok, supported, conditional, contexts, evidence, counts, verdicts, unverifiedSourceSupported,
      catalogPresent, managedIndexSha256, observations, gates: publicCapabilityGates(capability.gates),
      errors: capability.errors.includes(missingApproval) ? [missingApproval] : capability.errors.length ? ['invalid capability inputs'] : [],
      errorCount: capability.errors.length,
    },
  }
}

export function main(argv = process.argv.slice(2), root = REPO_ROOT) {
  let options
  try {
    options = parseArgs(argv)
  } catch {
    console.error('[certification:gate] invalid arguments')
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  const effectiveRoot = options.root === undefined ? root : resolve(root, options.root)
  let result
  try {
    result = checkFormalCertification(effectiveRoot, {
      ...(options.manifest === undefined ? {} : { manifest: options.manifest }),
      ...(options.profile === undefined ? {} : { profile: options.profile }),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    result = {
      ok: false,
      errors: [message],
      testedCommit: '',
      testedTree: '',
      supported: 0,
      conditional: 0,
      certification: emptyCertification(undefined, options.manifest ?? null),
      capability: {
        ok: false,
        catalogPath: CATALOG_FILE,
        catalogPresent: false,
        gates: {},
        counts: { SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 0 },
        verdicts: { SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 0 },
        contexts: 0,
        evidence: 0,
        supported: 0,
        conditional: 0,
        unverifiedSourceSupported: 0,
        errors: [message],
      },
    }
  }
  result = publicFormalReport(result)
  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`[certification:gate] ok=${result.ok} certification=${result.certification.certification} certified=${result.certification.certified}/${result.certification.targets} stale=${result.certification.staleRecords} supported=${result.supported} conditional=${result.conditional}`)
    for (const message of result.errors) console.error(`[certification:gate] ${message}`)
  }
  return result.ok ? 0 : 1
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main()
}
