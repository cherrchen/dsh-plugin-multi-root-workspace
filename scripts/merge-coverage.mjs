/**
 * Coverage merge + single global gate.
 *
 * Each Node test group writes raw V8 coverage (`coverage/.raw/<group>/coverage-final.json`,
 * Istanbul JSON format). This script merges the hit counts file by file — it
 * never averages group percentages — then writes the final report and applies
 * the shared thresholds to the merged map. A missing raw group file fails the
 * run, so an incomplete pipeline can never produce a green gate.
 *
 * Usage: `node scripts/merge-coverage.mjs --expect-groups unit,integration,e2e,runtime [--no-gate]`.
 *
 * @module scripts/merge-coverage
 */

import coverage from 'istanbul-lib-coverage'
import libReport from 'istanbul-lib-report'
import reports from 'istanbul-reports'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { COVERAGE_METRICS, COVERAGE_THRESHOLDS } from './lib/coverage-thresholds.mjs'
import { globToRegExp } from './lib/coverage-glob.mjs'
import { recordEngineeringEvent } from './lib/engineering-ledger.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

function parseArgs(argv) {
  let expectGroups
  let gate = true
  let directory = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--expect-groups') expectGroups = argv[++index]
    else if (arg === '--no-gate') gate = false
    else if (arg === '--dir') directory = argv[++index]
    else throw new Error(`[coverage] unknown argument ${JSON.stringify(arg)}`)
  }
  if (expectGroups === undefined || expectGroups === '') throw new Error('[coverage] --expect-groups is required')
  return { directory, gate, groups: expectGroups.split(',').map(name => name.trim()).filter(Boolean) }
}

function relativeFile(file) {
  return relative(REPO_ROOT, file).split(sep).join('/')
}

function percentage(covered, total) {
  return total === 0 ? 100 : (covered / total) * 100
}

export function summarizeCoverage(map, files) {
  const totals = Object.fromEntries(COVERAGE_METRICS.map(metric => [metric, { covered: 0, total: 0 }]))
  for (const file of files) {
    const summary = map.fileCoverageFor(file).toSummary()
    for (const metric of COVERAGE_METRICS) {
      totals[metric].covered += summary[metric].covered
      totals[metric].total += summary[metric].total
    }
  }
  return totals
}

export function evaluateThresholds(map, thresholds = COVERAGE_THRESHOLDS) {
  const files = map.files()
  const relativeFiles = new Map(files.map(file => [file, relativeFile(file)]))
  const rows = []
  for (const [scope, threshold] of Object.entries(thresholds)) {
    if (COVERAGE_METRICS.includes(scope)) continue
    const pattern = globToRegExp(scope)
    const selected = files.filter(file => pattern.test(relativeFiles.get(file)))
    rows.push({ scope, threshold, summary: summarizeCoverage(map, selected), selected: selected.length })
  }
  const globalThreshold = Object.fromEntries(COVERAGE_METRICS.map(metric => [metric, thresholds[metric]]))
  rows.unshift({ scope: 'global', threshold: globalThreshold, summary: summarizeCoverage(map, files), selected: files.length })
  return rows
}

function cleanReports(directory) {
  mkdirSync(directory, { recursive: true })
  for (const entry of readdirSync(directory)) {
    if (entry === '.raw') continue
    rmSync(join(directory, entry), { recursive: true, force: true })
  }
}

function main() {
  const { directory, gate, groups } = parseArgs(process.argv.slice(2))
  const rawRoot = join(directory, '.raw')
  const missing = []
  const map = coverage.createCoverageMap({})
  for (const group of groups) {
    const file = join(rawRoot, group, 'coverage-final.json')
    if (!existsSync(file)) {
      missing.push(`${group} (${relative(REPO_ROOT, file)})`)
      continue
    }
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    map.merge(raw)
    recordEngineeringEvent('coverage-source', { group, file: relative(REPO_ROOT, file) })
  }
  if (map.files().length === 0 && missing.length === 0) throw new Error('[coverage] every raw group file is empty')

  cleanReports(directory)
  const context = libReport.createContext({ dir: directory, coverageMap: map })
  reports.create('html').execute(context)
  reports.create('json', { file: 'coverage-final.json' }).execute(context)
  reports.create('json-summary', { file: 'coverage-summary.json' }).execute(context)
  reports.create('text-summary').execute(context)

  const rows = evaluateThresholds(map)
  const failures = []
  console.log('[coverage] merged gate')
  console.log('| scope | files | lines | statements | functions | branches |')
  console.log('| --- | ---: | ---: | ---: | ---: | ---: |')
  for (const row of rows) {
    if (row.selected === 0) failures.push(`${row.scope}: the threshold glob matched no covered file`)
    const cells = COVERAGE_METRICS.map(metric => {
      const value = row.summary[metric]
      const pct = percentage(value.covered, value.total)
      if (row.selected > 0 && pct + 1e-9 < row.threshold[metric]) {
        failures.push(`${row.scope}: ${metric} ${pct.toFixed(2)}% < ${row.threshold[metric]}% (${value.covered}/${value.total})`)
      }
      return `${pct.toFixed(2)}%`
    })
    console.log(`| \`${row.scope}\` | ${row.selected} | ${cells.join(' | ')} |`)
  }

  if (missing.length > 0) {
    for (const group of missing) console.error(`[coverage] missing required raw coverage for ${group}`)
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error(`[coverage] FAIL ${failure}`)
  }

  recordEngineeringEvent('coverage-merge', {
    groups,
    files: map.files().length,
    missing,
    failures: failures.length,
    gate: gate && missing.length === 0 && failures.length === 0,
  })

  if (!gate) {
    console.log('[coverage] report written; gate skipped because a required group failed or --no-gate was passed')
    return
  }
  if (missing.length > 0 || failures.length > 0) process.exitCode = 1
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main()
  } catch (error) {
    console.error(`[coverage] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
