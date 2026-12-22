import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AUTO_REVIEW_CONTRACT_DATA } from '../../scripts/lib/auto-review-development.mjs'
import { COVERAGE_THRESHOLDS } from '../../scripts/lib/coverage-thresholds.mjs'
import {
  auditCoverageDenominator,
  coverageExclusions,
  COVERAGE_WAIVER_FILE,
  STANDALONE_PROCESS_ENTRIES,
  VENDORED_REVIEWER_SOURCES,
} from '../../scripts/lib/coverage-denominator.mjs'

const PIN = '0.2.3-alpha.4'
const REQUIRED_FILES = ['src/auto-review/current/fork.ts', 'src/index.ts']
const EXCLUDED_FILES = [
  'packages/execution/src/windows-runner.ts',
  'src/auto-review/current/upstream.ts',
  'src/auto-review/legacy/fork.ts',
  'src/auto-review/legacy/upstream.ts',
  'src/remote/broker/main.ts',
  'src/windows-deny.ts',
  'src/windows-runner.ts',
]
const temporary = []
afterEach(() => { for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function write(root, path, content = 'export const value = 1\n') {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

function fixture({ files = [...REQUIRED_FILES, ...EXCLUDED_FILES], pin = PIN } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'coverage-denominator-'))
  temporary.push(root)
  write(root, 'package.json', JSON.stringify({ name: 'fixture', devDependencies: { '@deepseek-ai/dsh': pin } }))
  write(root, 'pnpm-workspace.yaml', 'packages:\n  - .\n  - packages/*\n')
  write(root, 'packages/execution/package.json', JSON.stringify({ name: '@fixture/execution' }))
  for (const file of files) write(root, file)
  return root
}

function coverageRecord(hit) {
  return {
    path: 'omitted',
    statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } },
    fnMap: {},
    branchMap: {},
    s: { 0: hit ? 1 : 0 },
    f: {},
    b: {},
  }
}

function writeCoverage(root, entries) {
  const body = Object.fromEntries(entries.map(([file, hit = true]) => [join(root, file), coverageRecord(hit)]))
  write(root, 'coverage/coverage-final.json', JSON.stringify(body))
}

describe('coverage exclusions policy', () => {
  it('derives the inactive Auto Review generation from the developed pin baseline', () => {
    const current = coverageExclusions(PIN)
    expect(current.activeBaseline).toBe('0.2.2')
    expect(current.inactivePatterns).toEqual(['src/auto-review/legacy/**'])
    expect(current.patterns).toEqual(expect.arrayContaining([
      'src/**/*.d.ts',
      ...VENDORED_REVIEWER_SOURCES,
      'src/auto-review/legacy/**',
      ...STANDALONE_PROCESS_ENTRIES,
    ]))
    expect(current.patterns).not.toContain('src/auto-review/current/**')
    for (const rule of current.rules) expect(rule.reason.trim().length).toBeGreaterThan(0)

    const legacy = coverageExclusions('0.2.1-rc.5')
    expect(legacy.activeBaseline).toBe('0.2.1')
    expect(legacy.inactivePatterns).toEqual(['src/auto-review/current/**'])
    expect(legacy.patterns).not.toContain('src/auto-review/legacy/**')
    expect(legacy.patterns).toEqual(expect.arrayContaining(['src/auto-review/current/**', ...VENDORED_REVIEWER_SOURCES]))
  })

  it('reports stable reasons for shared and generation-specific exclusions', () => {
    const policy = coverageExclusions(PIN)
    for (const path of STANDALONE_PROCESS_ENTRIES) expect(policy.reasons[path]).toContain('Standalone process')
    for (const path of VENDORED_REVIEWER_SOURCES) expect(policy.reasons[path]).toContain('Vendored upstream')
    expect(policy.reasons['src/auto-review/legacy/**']).toContain('Inactive Auto Review generation')
    expect(policy.reasons['src/**/*.d.ts']).toContain('Type-only')
  })
})

describe('coverage denominator audit', () => {
  it('accepts a complete map partition and reports the exact exclusions', async () => {
    const root = fixture()
    writeCoverage(root, REQUIRED_FILES.map(file => [file, true]))
    const audit = await auditCoverageDenominator({ root })
    expect(audit.ok).toBe(true)
    expect(audit.failures).toEqual([])
    expect(audit.pin).toBe(PIN)
    expect(audit.activeBaseline).toBe(AUTO_REVIEW_CONTRACT_DATA.baselineOf(PIN))
    expect(audit.counts).toEqual({
      total: 9,
      required: 2,
      covered: 2,
      zeroHit: 0,
      excluded: 7,
      unaccounted: 0,
      extra: 0,
      excludedPresent: 0,
      coverageRecords: 2,
    })
    expect(audit.files.excluded).toEqual(EXCLUDED_FILES)
    expect(audit.files.required).toEqual(REQUIRED_FILES)
    const overlapping = audit.exclusions.entries.find(entry => entry.path === 'src/auto-review/legacy/upstream.ts')
    expect(overlapping.ruleIds).toEqual(['inactive-auto-review', 'vendored-reviewer'])
    expect(overlapping.reasons).toHaveLength(2)
  })

  it('counts zero-hit required files instead of omitting them', async () => {
    const root = fixture()
    writeCoverage(root, [['src/index.ts', false], ['src/auto-review/current/fork.ts', true]])
    const audit = await auditCoverageDenominator({ root })
    expect(audit.ok).toBe(true)
    expect(audit.counts.covered).toBe(2)
    expect(audit.counts.zeroHit).toBe(1)
    expect(audit.files.zeroHit).toEqual(['src/index.ts'])
  })

  it('fails when a required production file is missing from merged coverage', async () => {
    const root = fixture()
    writeCoverage(root, [['src/index.ts', true]])
    const audit = await auditCoverageDenominator({ root })
    expect(audit.ok).toBe(false)
    expect(audit.counts.unaccounted).toBe(1)
    expect(audit.files.missing).toEqual(['src/auto-review/current/fork.ts'])
    expect(audit.failures).toContain('missing required production file in merged coverage: src/auto-review/current/fork.ts')
  })

  it('fails on stale coverage records outside the current production map', async () => {
    const root = fixture()
    writeCoverage(root, [...REQUIRED_FILES.map(file => [file, true]), ['src/stale.ts', true]])
    const audit = await auditCoverageDenominator({ root })
    expect(audit.ok).toBe(false)
    expect(audit.counts.extra).toBe(1)
    expect(audit.files.extra).toEqual(['src/stale.ts'])
    expect(audit.failures).toContain('stale merged coverage record is not a current production file: src/stale.ts')
  })

  it('fails when a static exclusion no longer refers to a production file', async () => {
    const root = fixture({ files: [...REQUIRED_FILES, ...EXCLUDED_FILES.filter(file => file !== 'src/windows-deny.ts')] })
    writeCoverage(root, REQUIRED_FILES.map(file => [file, true]))
    const audit = await auditCoverageDenominator({ root })
    expect(audit.ok).toBe(false)
    expect(audit.files.staleExclusions).toEqual(['src/windows-deny.ts'])
    expect(audit.failures).toContain('stale coverage exclusion refers to no current production file: src/windows-deny.ts')
  })

  it('allows and reports a statically excluded file that nevertheless has a record', async () => {
    const root = fixture()
    writeCoverage(root, [...REQUIRED_FILES.map(file => [file, true]), ['src/windows-runner.ts', true]])
    const audit = await auditCoverageDenominator({ root })
    expect(audit.ok).toBe(true)
    expect(audit.counts.excludedPresent).toBe(1)
    expect(audit.counts.covered).toBe(2)
    expect(audit.files.excludedPresent).toEqual(['src/windows-runner.ts'])
    expect(audit.files.extra).toEqual([])
  })

  it('resolves the default merged coverage file from root even when a raw coverage directory is exported', async () => {
    const root = fixture()
    writeCoverage(root, REQUIRED_FILES.map(file => [file, true]))
    const previous = process.env.DSH_COVERAGE_DIR
    process.env.DSH_COVERAGE_DIR = join(root, 'elsewhere')
    try {
      const audit = await auditCoverageDenominator({ root })
      expect(audit.ok).toBe(true)
      expect(audit.counts.covered).toBe(2)
    } finally {
      if (previous === undefined) delete process.env.DSH_COVERAGE_DIR
      else process.env.DSH_COVERAGE_DIR = previous
    }
  })

  it('rejects any temporary coverage waiver entry and accepts an empty list', async () => {
    const root = fixture()
    writeCoverage(root, REQUIRED_FILES.map(file => [file, true]))
    write(root, COVERAGE_WAIVER_FILE, JSON.stringify([{ path: 'src/index.ts' }]))
    const rejected = await auditCoverageDenominator({ root })
    expect(rejected.ok).toBe(false)
    expect(rejected.failures).toContain('temporary coverage exemptions must remain zero: scripts/engineering/coverage-waivers.json contains 1 entry')
    write(root, COVERAGE_WAIVER_FILE, '[]')
    const accepted = await auditCoverageDenominator({ root })
    expect(accepted.ok).toBe(true)
    expect(accepted.waivers.entries).toEqual([])
  })

  it('fails when threshold globs do not match the coverage map security groups', async () => {
    const root = fixture()
    writeCoverage(root, REQUIRED_FILES.map(file => [file, true]))
    const shared = 'src/{instructions,skills,lsp,review-context}.ts'
    const thresholds = Object.fromEntries(Object.entries(COVERAGE_THRESHOLDS).filter(([key]) => key !== shared))
    const audit = await auditCoverageDenominator({ root, thresholds })
    expect(audit.ok).toBe(false)
    expect(audit.failures).toContain(`coverage map security group is not thresholded: ${shared}`)
  })
})
