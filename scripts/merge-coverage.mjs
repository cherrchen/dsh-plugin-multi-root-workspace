/**
 * Coverage merge + single global gate.
 *
 * Each Node test group writes raw V8 coverage (`coverage/.raw/<group>/coverage-final.json`,
 * Istanbul JSON format). Records are streamed one file at a time and hit counts
 * are summed — group percentages are never averaged. Identical file mappings
 * are required across groups. Missing or conflicting raw evidence fails closed.
 *
 * Usage: `node scripts/merge-coverage.mjs --expect-groups unit,integration [--no-report|--report-only] [--no-gate]`.
 *
 * @module scripts/merge-coverage
 */

import coverage from 'istanbul-lib-coverage'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { COVERAGE_METRICS, COVERAGE_THRESHOLDS } from './lib/coverage-thresholds.mjs'
import { globToRegExp } from './lib/coverage-glob.mjs'
import { recordEngineeringEvent } from './lib/engineering-ledger.mjs'
import { readCoverageRecords } from './lib/coverage-records.mjs'
import { auditCoverageDenominator } from './lib/coverage-denominator.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

function parseArgs(argv) {
  let expectGroups
  let gate = true
  let report = true
  let directory = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--expect-groups') expectGroups = argv[++index]
    else if (arg === '--no-gate') gate = false
    else if (arg === '--no-report') report = false
    else if (arg === '--report-only') { gate = false; report = true }
    else if (arg === '--dir') directory = argv[++index]
    else throw new Error(`[coverage] unknown argument ${JSON.stringify(arg)}`)
  }
  if (expectGroups === undefined || expectGroups === '') throw new Error('[coverage] --expect-groups is required')
  return { directory, gate, report, groups: expectGroups.split(',').map(name => name.trim()).filter(Boolean) }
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

function validateRecord(file, record) {
  if (record === null || typeof record !== 'object' || record.path !== file) {
    throw new Error(`[coverage] mapping identity mismatch for ${file}: record.path does not match its key`)
  }
  for (const [field, counts] of [['statementMap', 's'], ['fnMap', 'f'], ['branchMap', 'b']]) {
    const ids = Object.keys(record[field] ?? {})
    const hits = Object.keys(record[counts] ?? {})
    if (ids.length !== hits.length || ids.some(id => !hits.includes(id))) {
      throw new Error(`[coverage] mapping identity mismatch for ${file}: ${field} keys differ from hit counts`)
    }
  }
  return record
}

function mappingDetail(map, id) {
  const item = map?.[id]
  const range = loc => [loc?.start?.line, loc?.start?.column, loc?.end?.line, loc?.end?.column]
    .map(n => Number.isSafeInteger(n) ? n : '-').join(':')
  const locations = item ? [item.loc ?? item, ...(item.locations ?? [])].map(range).join(',') : 'missing'
  return `${Object.keys(map ?? {}).length} entries [${locations}]`
}

export function mergeCoverageRecord(file, first, second, source = 'previous', group = 'current') {
  validateRecord(file, first)
  validateRecord(file, second)
  const result = { ...second }
  for (const field of ['statementMap', 'fnMap', 'branchMap']) {
    if (!isDeepStrictEqual(first[field], second[field])) {
      const left = first[field]
      const right = second[field]
      const id = [...Object.keys(left ?? {}), ...Object.keys(right ?? {})]
        .find(key => !isDeepStrictEqual(left?.[key], right?.[key]))
      throw new Error(`[coverage] mapping conflict for ${relativeFile(file)}: ${field} differs between groups` +
        ` at #${id}: ${source} ${mappingDetail(left, id)} vs ${group} ${mappingDetail(right, id)}`)
    }
  }
  for (const field of ['s', 'f']) {
    result[field] = Object.fromEntries(Object.keys(first[field]).map(id => [id, first[field][id] + second[field][id]]))
  }
  result.b = Object.fromEntries(Object.keys(first.b).map(id => [id, first.b[id].map((hit, index) => hit + second.b[id][index])]))
  return result
}

export async function mergeCoverageGroups(directory, groups) {
  const rawRoot = join(directory, '.raw')
  const missing = []
  const records = new Map()
  const sources = new Map()
  for (const group of groups) {
    const rawFile = join(rawRoot, group, 'coverage-final.json')
    if (!existsSync(rawFile)) {
      missing.push(`${group} (${relative(REPO_ROOT, rawFile)})`)
      continue
    }
    let count = 0
    for await (const [file, rawRecord] of readCoverageRecords(rawFile)) {
      const record = validateRecord(file, rawRecord)
      const previous = records.get(file)
      if (previous) records.set(file, mergeCoverageRecord(file, previous, record, sources.get(file), group))
      else {
        sources.set(file, group)
        records.set(file, record)
      }
      count += 1
    }
    if (count === 0) throw new Error(`[coverage] every raw group file is empty: ${group}`)
    recordEngineeringEvent('coverage-source', { group, file: relative(REPO_ROOT, rawFile) })
  }
  return { map: coverage.createCoverageMap(Object.fromEntries(records)), missing }
}

function cleanReports(directory) {
  mkdirSync(directory, { recursive: true })
  for (const entry of readdirSync(directory)) {
    if (entry === '.raw') continue
    rmSync(join(directory, entry), { recursive: true, force: true })
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { directory, gate, report, groups } = parseArgs(argv)
  const { map, missing } = await mergeCoverageGroups(directory, groups)

  if (report) {
    cleanReports(directory)
    const { default: libReport } = await import('istanbul-lib-report')
    const { default: reports } = await import('istanbul-reports')
    const context = libReport.createContext({ dir: directory, coverageMap: map })
    reports.create('html').execute(context)
    reports.create('json', { file: 'coverage-final.json' }).execute(context)
    reports.create('json-summary', { file: 'coverage-summary.json' }).execute(context)
    reports.create('text-summary').execute(context)
  }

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

  if (gate && report && missing.length === 0 && failures.length === 0) {
    const audit = await auditCoverageDenominator({
      root: REPO_ROOT,
      coverageFile: join(directory, 'coverage-final.json'),
    })
    if (audit.ok) {
      const { total, required, covered, zeroHit, excluded, unaccounted, extra } = audit.counts
      console.log(`[coverage] denominator ${total} production files: ${required} required, ${covered} covered, ${zeroHit} zero-hit, ${excluded} excluded, ${unaccounted} unaccounted, ${extra} extra`)
    } else {
      for (const failure of audit.failures) failures.push(`denominator: ${failure}`)
    }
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
    console.log(`[coverage] report ${report ? 'written' : 'skipped'}; gate skipped because a required group failed or --no-gate/--report-only was passed`)
    return
  }
  if (missing.length > 0 || failures.length > 0) process.exitCode = 1
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await main()
  } catch (error) {
    console.error(`[coverage] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
