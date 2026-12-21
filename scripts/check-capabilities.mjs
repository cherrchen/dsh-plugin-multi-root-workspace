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
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CATALOG_FILE,
  REPO_ROOT,
  buildCatalog,
  gateCompleteness,
  generateCatalog,
  loadReleaseTargets,
  runSixGates,
  stableJson,
  validateCatalogSchema,
} from './lib/capability-catalog.mjs'

const USAGE = `Usage:
  node scripts/check-capabilities.mjs [generate|check|verify] [options]

Commands:
  generate   Deterministically write a capability registry from explicit contexts/evidence.
             Without verified evidence this writes zero contexts/rules (UNVERIFIED only).
  check      Run all six capability gates (default) and exit nonzero if any gate fails.
  verify     Like check, but require the catalog file to already exist.

Options:
  --help, -h              Show this help.
  --catalog <file>        Catalog path for check/verify (default: ${CATALOG_FILE}).
  --output <file>         Output path for generate (default: ${CATALOG_FILE}).
  --contexts <file>       JSON array of explicit Certification contexts (or {contexts:[...]}).
  --input <file>          JSON object with explicit contexts, evidence/reports, targets,
                          docs/ui/runtime matrices, baseline, approvedChanges, or filters.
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
    else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

function readJsonFile(path) {
  if (!isTextPath(path)) throw new Error('missing JSON file path')
  if (!existsSync(path)) throw new Error(`file not found: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

function isTextPath(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function loadInputs(options, root) {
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

function publicInput(input) {
  const out = { ...input }
  delete out.contexts
  delete out.definitions
  delete out.requirements
  delete out.evidence
  delete out.rules
  delete out.evidenceRuns
  delete out.targets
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

export function main(argv = process.argv.slice(2), root = REPO_ROOT) {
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
  if (options.command === 'generate') {
    let input
    try {
      input = loadInputs(options, root)
    } catch (error) {
      console.error(`[capabilities] ${error.message}`)
      return 1
    }
    const contexts = Array.isArray(input.contexts) ? input.contexts : []
    const catalog = buildCatalog({
      targets: input.targets ?? loadReleaseTargets(root),
      definitions: input.definitions,
      requirements: input.requirements,
      contexts,
      evidence: input.evidence,
      rules: input.rules,
      evidenceRuns: input.evidenceRuns,
    })
    const schema = validateCatalogSchema(catalog)
    if (!schema.ok) {
      if (options.json) console.log(JSON.stringify({ ok: false, gates: { schema: { gate: 'schema', ok: false, issues: schema.issues } } }, null, 2))
      else {
        console.error('[capabilities] generated catalog failed schema validation:')
        for (const issue of schema.issues) console.error(`  ${issue.pointer || '/'}: ${issue.reason}`)
      }
      return 1
    }
    const outputPath = resolve(root, options.output ?? CATALOG_FILE)
    mkdirSync(dirname(outputPath), { recursive: true })
    writeFileSync(outputPath, stableJson(catalog))
    const completeness = gateCompleteness(catalog, { root, targets: input.targets, entries: input.entries, callGraph: input.callGraph })
    const verified = catalog.evidence.some(record => record?.result === 'pass')
      && catalog.rules.some(rule => rule?.verdict?.status === 'SUPPORTED' || rule?.verdict?.status === 'CONDITIONAL')
    const notRun = !verified
    const report = {
      ok: schema.ok && (notRun ? Boolean(options.allowNotRun) : completeness.ok),
      output: outputPath,
      notRun,
      contexts: catalog.contexts.length,
      rules: catalog.rules.length,
      evidence: catalog.evidence.length,
      missingTargets: completeness.issues.filter(issue => issue.reason.startsWith('missing certification context')).length,
      completeness,
    }
    if (options.json) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`[capabilities] wrote ${outputPath}`)
      console.log(`[capabilities] contexts=${catalog.contexts.length} rules=${catalog.rules.length} evidence=${catalog.evidence.length} missingTargets=${report.missingTargets}`)
      if (completeness.issues.length > 0) {
        console.log(`[capabilities] completeness issues: ${completeness.issues.length}`)
        for (const issue of completeness.issues.slice(0, 30)) console.log(`  ${issue.pointer || '/'}: ${issue.reason}`)
        if (completeness.issues.length > 30) console.log(`  ... ${completeness.issues.length - 30} more`)
      }
      if (notRun) console.log(`[capabilities] not-run: no verified evidence; catalog contains UNVERIFIED/empty rules only${options.allowNotRun ? '' : ' (use --allow-not-run to accept exit 0)'}`)
    }
    return report.ok ? 0 : 1
  }

  // check / verify
  let input
  try {
    input = loadInputs(options, root)
  } catch (error) {
    console.error(`[capabilities] ${error.message}`)
    return 1
  }
  const catalogPath = resolve(root, options.catalog ?? CATALOG_FILE)
  let catalog
  let catalogMissing = false
  if (existsSync(catalogPath)) {
    const text = readFileSync(catalogPath, 'utf8')
    const schema = validateCatalogSchema(text)
    catalog = schema.catalog
  } else if (options.command === 'verify') {
    console.error(`[capabilities] catalog not found: ${catalogPath}`)
    return 1
  } else {
    catalogMissing = true
    catalog = generateCatalog({ root, contexts: [] })
  }
  const targets = input.targets ?? loadReleaseTargets(root)
  const result = runSixGates({
    ...publicInput(input),
    catalog,
    targets,
    root,
  })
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
