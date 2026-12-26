#!/usr/bin/env node
/**
 * Capability registry CLI (S6-6E).
 *
 * Usage:
 *   node scripts/check-capabilities.mjs --help
 *   node scripts/check-capabilities.mjs generate [--contexts contexts.json] [--input input.json]
 *       [--output .engineering/certification/capability-registry.json] [--json] [--allow-not-run]
 *   node scripts/check-capabilities.mjs check [--catalog file] [--input input.json] [--json]
 *   node scripts/check-capabilities.mjs verify [--catalog file] [--input input.json] [--json]
 *
 * By default inputs are derived only from verified immutable sealed certification
 * records for the current commit/tree and current dual-artifact manifest, while
 * documentation/UI matrices and knownUnsupported declarations come from
 * scripts/certification/capability-surfaces.json.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CATALOG_FILE,
  REPO_ROOT,
  buildCatalog,
  gateCompleteness,
  gateEvidence,
  runSixGates,
  stableJson,
  summarizeCapabilityState,
  validateCatalogSchema,
} from './lib/capability-catalog.mjs'
import { SURFACES_FILE, loadCapabilityInputs, readCapabilitySurfaces } from './lib/capability-inputs.mjs'
import { checkCertificationRegistry, readTargets } from './lib/certification.mjs'

const USAGE = `Usage:
  node scripts/check-capabilities.mjs [generate|check|verify] [options]

Commands:
  generate   Deterministically write a capability registry from verified sealed records
             (or explicit --input/--contexts fixtures). Without verified evidence this writes
             zero contexts/rules (UNVERIFIED only).
  check      Run all six capability gates (default) and exit nonzero if any gate fails.
  verify     Like check, and require the catalog file to already exist.

Options:
  --help, -h              Show this help.
  --catalog <file>        Catalog path for check/verify (default: ${CATALOG_FILE}).
  --output <file>         Output path for generate (default: ${CATALOG_FILE}).
  --contexts <file>       JSON array of explicit Certification contexts (or {contexts:[...]}).
  --input <file>          JSON object with explicit contexts, evidence/reports, targets,
                          docs/ui/knownUnsupported matrices, baseline, approvedChanges, or filters.
  --profile <id>          Certification matrix profile for default targets/inputs (default: full).
  --json                  Emit the machine-readable result instead of human summary lines.
  --allow-not-run         For generate: permit exit 0 when no verified evidence exists so the
                          honest UNVERIFIED catalog can still be written explicitly.
`

function parseArgs(argv) {
  const args = [...argv]
  const command = args[0] !== undefined && !args[0].startsWith('-') ? args.shift() : 'check'
  const options = { command, json: false, allowNotRun: false }
  while (args.length > 0) {
    const arg = args.shift()
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--json') options.json = true
    else if (arg === '--allow-not-run') options.allowNotRun = true
    else if (arg === '--catalog') options.catalog = args.shift()
    else if (arg === '--output') options.output = args.shift()
    else if (arg === '--contexts') options.contexts = args.shift()
    else if (arg === '--input') options.input = args.shift()
    else if (arg === '--profile') {
      const value = args.shift()
      if (value === undefined || value.trim() === '') throw new Error('--profile requires a profile id')
      options.profile = value
    } else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

function readJsonFile(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new Error('missing JSON file path')
  if (!existsSync(path)) throw new Error(`file not found: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

function loadExplicitInputs(options, root) {
  const input = {}
  if (options.input !== undefined) {
    const parsed = readJsonFile(resolve(root, options.input))
    if (Array.isArray(parsed)) input.evidenceRuns = parsed
    else if (parsed !== null && typeof parsed === 'object') Object.assign(input, parsed)
    else throw new Error('--input must contain a JSON object or array')
  }
  if (options.contexts !== undefined) {
    const parsed = readJsonFile(resolve(root, options.contexts))
    input.contexts = Array.isArray(parsed) ? parsed : parsed.contexts
    if (!Array.isArray(input.contexts)) throw new Error('--contexts must contain a context array or {contexts: [...]}')
  }
  return input
}

function loadCommandInputs(options, root, managedSource) {
  const usingDefaults = options.input === undefined && options.contexts === undefined
  if (!usingDefaults && managedSource !== undefined) throw new Error('managed evidence requires the sealed registry')
  if (!usingDefaults) return { usingDefaults, input: loadExplicitInputs(options, root), defaults: undefined }
  const defaults = loadCapabilityInputs(root, {
    managedSource,
    ...(options.profile === undefined ? {} : { profile: options.profile }),
  })
  const input = {
    contexts: defaults.contexts,
    evidence: defaults.evidence,
    expectedReports: defaults.expectedReports,
    certificationRecords: defaults.records,
    requireCertificationLinks: true,
    targets: defaults.targets,
    _defaults: defaults,
  }
  return { usingDefaults, input, defaults }
}

function publicInput(input) {
  const out = { ...input }
  delete out.contexts
  delete out.definitions
  delete out.requirements
  delete out.evidence
  delete out.rules
  delete out.evidenceRuns
  delete out.targets
  delete out._defaults
  return out
}

function formatSummary(result) {
  const lines = []
  const gateSummary = Object.entries(result.gates)
    .map(([name, gate]) => `${name}=${gate.ok ? 'ok' : 'FAIL'}(positive=${gate.positive},negative=${gate.negative})`)
    .join(' ')
  lines.push(`[capabilities] gates: ${gateSummary}`)
  lines.push(`[capabilities] capabilities: SUPPORTED=${result.verdicts.SUPPORTED} CONDITIONAL=${result.verdicts.CONDITIONAL} UNSUPPORTED=${result.verdicts.UNSUPPORTED} UNVERIFIED=${result.verdicts.UNVERIFIED}`)
  lines.push(`[capabilities] rules: SUPPORTED=${result.verdictDistribution.rules.SUPPORTED} CONDITIONAL=${result.verdictDistribution.rules.CONDITIONAL} UNSUPPORTED=${result.verdictDistribution.rules.UNSUPPORTED} UNVERIFIED=${result.verdictDistribution.rules.UNVERIFIED}`)
  for (const [name, gate] of Object.entries(result.gates)) {
    if (gate.ok) continue
    lines.push(`[capabilities] FAIL ${name} (${gate.code}): ${gate.issues.length} issue(s)`)
    const shown = gate.issues.slice(0, 40)
    for (const issue of shown) lines.push(`  ${issue.pointer || '/'}: ${issue.reason}`)
    if (gate.issues.length > shown.length) lines.push(`  ... ${gate.issues.length - shown.length} more`)
  }
  lines.push(`[capabilities] result: ${result.ok ? 'PASS' : 'FAIL'}`)
  return lines
}

function emitError(options, message, extra = {}) {
  if (options.json) console.log(JSON.stringify({ ok: false, error: message, errors: [message], ...extra }, null, 2))
  else console.error(`[capabilities] ${message}`)
}

export function main(argv = process.argv.slice(2), root = REPO_ROOT, managedSource) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`[capabilities] ${error.message}`)
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE.trimEnd())
    return 0
  }
  if (!['generate', 'check', 'verify'].includes(options.command)) {
    console.error(`[capabilities] unknown command ${options.command}`)
    console.error(USAGE)
    return 2
  }

  let loaded
  try {
    loaded = loadCommandInputs(options, root, managedSource)
  } catch (error) {
    emitError(options, error.message)
    return 1
  }
  const { input, defaults } = loaded
  const inputErrors = defaults?.errors ?? (Array.isArray(input.errors) ? input.errors : [])

  if (options.command === 'generate') {
    const contexts = Array.isArray(input.contexts) ? input.contexts : []
    const targets = input.targets ?? readTargets(root, options.profile === undefined ? {} : { profile: options.profile })
    // A sealed case can be retained as evidence without certifying its target.
    // A platform shard can certify an individual target. Preserve the verdict
    // and its links, but only a complete registry can publish support rules.
    let certifiedEvidenceIds
    if (defaults !== undefined) {
      const registry = checkCertificationRegistry(root, options.profile === undefined ? {} : { profile: options.profile })
      const certified = new Set(registry.verdicts.filter(v => v.certified === true && v.status === 'PASS').map(v => v.targetId))
      certifiedEvidenceIds = registry.certification === true && inputErrors.length === 0
        ? new Set(defaults.links.filter(link => certified.has(link.targetId)).map(link => link.evidenceId))
        : new Set()
    }
    const catalog = buildCatalog({
      certifiedEvidenceIds,
      targets,
      definitions: input.definitions,
      requirements: input.requirements,
      contexts,
      evidence: input.evidence,
      rules: input.rules,
      evidenceRuns: input.evidenceRuns,
    })
    const schema = validateCatalogSchema(catalog)
    if (!schema.ok) {
      const report = {
        ok: false,
        gates: { schema: { gate: 'schema', ok: false, issues: schema.issues } },
        errors: [...inputErrors, ...schema.issues.map(issue => `${issue.pointer || '/'}: ${issue.reason}`)],
      }
      if (options.json) console.log(JSON.stringify(report, null, 2))
      else {
        console.error('[capabilities] generated catalog failed schema validation:')
        for (const issue of schema.issues) console.error(`  ${issue.pointer || '/'}: ${issue.reason}`)
      }
      return 1
    }
    const outputPath = resolve(root, options.output ?? CATALOG_FILE)
    mkdirSync(dirname(outputPath), { recursive: true })
    writeFileSync(outputPath, stableJson(catalog))
    const completeness = gateCompleteness(catalog, {
      root,
      targets,
      entries: input.entries,
      callGraph: input.callGraph,
      supportVersions: input.supportVersions ?? input.supportMatrix,
    })
    const evidenceGate = gateEvidence(catalog, {
      expectedReports: input.expectedReports,
      certificationRecords: input.certificationRecords ?? input.records,
      managedProof: defaults?.managedProof,
      requireCertificationLinks: input.requireCertificationLinks === true,
      testedCommit: input.testedCommit,
      targets,
      supportVersions: input.supportVersions ?? input.supportMatrix,
    })
    const summary = summarizeCapabilityState(catalog)
    const verified = catalog.evidence.some(record => record?.result === 'pass')
      && catalog.rules.some(rule => rule?.verdict?.status === 'SUPPORTED' || rule?.verdict?.status === 'CONDITIONAL')
    const notRun = !verified
    const report = {
      ok: schema.ok && inputErrors.length === 0 && (notRun ? Boolean(options.allowNotRun) : completeness.ok && evidenceGate.ok),
      output: outputPath,
      notRun,
      contexts: catalog.contexts.length,
      rules: catalog.rules.length,
      evidence: catalog.evidence.length,
      missingTargets: completeness.issues.filter(issue => issue.reason.startsWith('missing certification context')).length,
      counts: summary.counts,
      verdicts: summary.verdicts,
      verdictDistribution: { rules: summary.rules, capabilities: summary.capabilities },
      links: defaults?.links?.length ?? 0,
      certifiedEvidence: certifiedEvidenceIds?.size,
      errors: inputErrors,
      completeness,
      evidenceGate,
    }
    if (options.json) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`[capabilities] wrote ${outputPath}`)
      console.log(`[capabilities] contexts=${catalog.contexts.length} rules=${catalog.rules.length} evidence=${catalog.evidence.length} missingTargets=${report.missingTargets}`)
      console.log(`[capabilities] capabilities: SUPPORTED=${summary.counts.SUPPORTED} CONDITIONAL=${summary.counts.CONDITIONAL} UNSUPPORTED=${summary.counts.UNSUPPORTED} UNVERIFIED=${summary.counts.UNVERIFIED}`)
      if (completeness.issues.length > 0) {
        console.log(`[capabilities] completeness issues: ${completeness.issues.length}`)
        for (const issue of completeness.issues.slice(0, 30)) console.log(`  ${issue.pointer || '/'}: ${issue.reason}`)
        if (completeness.issues.length > 30) console.log(`  ... ${completeness.issues.length - 30} more`)
      }
      if (!evidenceGate.ok && verified) {
        console.log(`[capabilities] evidence issues: ${evidenceGate.issues.length}`)
        for (const issue of evidenceGate.issues.slice(0, 30)) console.log(`  ${issue.pointer || '/'}: ${issue.reason}`)
      }
      if (notRun) console.log(`[capabilities] not-run: no verified evidence; catalog contains UNVERIFIED/empty rules only${options.allowNotRun ? '' : ' (use --allow-not-run to accept exit 0)'}`)
    }
    return report.ok ? 0 : 1
  }

  // check / verify
  let surfaces = { docs: undefined, ui: undefined, knownUnsupported: [] }
  if (existsSync(resolve(root, SURFACES_FILE))) {
    try {
      surfaces = readCapabilitySurfaces(root)
    } catch (error) {
      emitError(options, error.message)
      return 1
    }
  } else if (input.docs === undefined || input.ui === undefined) {
    emitError(options, `missing ${SURFACES_FILE}`)
    return 1
  }
  const catalogPath = resolve(root, options.catalog ?? CATALOG_FILE)
  let catalog
  let catalogMissing = false
  if (existsSync(catalogPath)) {
    const text = readFileSync(catalogPath, 'utf8')
    const schema = validateCatalogSchema(text)
    catalog = schema.catalog
  } else {
    catalogMissing = true
    catalog = buildCatalog({ contexts: [] })
  }
  const targets = input.targets ?? readTargets(root, options.profile === undefined ? {} : { profile: options.profile })
  const certificationRecords = input.certificationRecords ?? input.records
  const result = runSixGates({
    ...publicInput(input),
    catalog,
    targets,
    root,
    docs: input.docs ?? surfaces.docs,
    ui: input.ui ?? surfaces.ui,
    knownUnsupported: input.knownUnsupported ?? surfaces.knownUnsupported ?? [],
    expectedReports: input.expectedReports,
    certificationRecords,
    managedProof: defaults?.managedProof,
    requireCertificationLinks: loaded.usingDefaults ? true : input.requireCertificationLinks === true,
  })
  if (defaults !== undefined) {
    result.certificationInputs = {
      contexts: defaults.contexts.length,
      evidence: defaults.evidence.length,
      links: defaults.links.length,
      missingTargets: defaults.missingTargets.map(target => target.id),
      errors: defaults.errors,
    }
  }
  if (inputErrors.length > 0) result.inputsErrors = inputErrors
  if (inputErrors.length > 0) result.ok = false
  if (catalogMissing) {
    result.gates.completeness.issues.unshift({ pointer: '/catalog', reason: `catalog file missing at ${catalogPath}; checked an honest empty catalog` })
    result.gates.completeness.ok = false
    result.gates.completeness.code = 'capability-incomplete'
    result.gates.completeness.negative = result.gates.completeness.issues.length
    result.ok = false
  }
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else for (const line of formatSummary(result)) console.log(line)
  return result.ok ? 0 : 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main()
}
