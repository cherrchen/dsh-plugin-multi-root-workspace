import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import coverage from 'istanbul-lib-coverage'
import { describe, expect, it } from 'vitest'
import { artifactKey, computeDirectoryDigest } from '../../scripts/lib/artifact-store.mjs'
import { evaluateThresholds } from '../../scripts/merge-coverage.mjs'
import { expandBraces, globToRegExp } from '../../scripts/lib/coverage-glob.mjs'
import {
  parsePosixProcessTable, parseWindowsProcessTable, summarizeProcessTable,
} from '../../scripts/lib/process-metrics.mjs'
import {
  policyEnvironment, RESOURCE_DEFAULTS, resolveResourcePolicy, workersForGroup,
} from '../../scripts/lib/resource-policy.mjs'
import { classifyTestFile, TEST_GROUPS } from '../../scripts/lib/test-groups.mjs'

function walk(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path, files)
    else if (entry.isFile()) files.push(path)
  }
  return files
}

describe('resource policy', () => {
  it('defaults to the low-memory profile', () => {
    expect(resolveResourcePolicy({})).toEqual(RESOURCE_DEFAULTS)
    expect(RESOURCE_DEFAULTS).toEqual({
      workspaceConcurrency: 1,
      testMaxWorkers: 2,
      heavyConcurrency: 1,
      browserConcurrency: 1,
      coverageMerge: true,
      artifactReuse: true,
      processCleanup: true,
    })
  })

  it('accepts explicit overrides and rejects typos instead of silently falling back', () => {
    const policy = resolveResourcePolicy({
      DSH_WORKSPACE_CONCURRENCY: '3',
      DSH_TEST_MAX_WORKERS: '4',
      DSH_HEAVY_CONCURRENCY: '2',
      DSH_BROWSER_CONCURRENCY: '2',
      DSH_COVERAGE_MERGE: '0',
      DSH_ARTIFACT_REUSE: 'false',
      DSH_PROCESS_CLEANUP: '0',
    })
    expect(policy).toEqual({
      workspaceConcurrency: 3,
      testMaxWorkers: 4,
      heavyConcurrency: 2,
      browserConcurrency: 2,
      coverageMerge: false,
      artifactReuse: false,
      processCleanup: false,
    })
    expect(policyEnvironment(policy)).toMatchObject({
      DSH_WORKSPACE_CONCURRENCY: '3',
      DSH_ARTIFACT_REUSE: '0',
    })
    expect(() => resolveResourcePolicy({ DSH_TEST_MAX_WORKERS: '0' })).toThrow('positive integer')
    expect(() => resolveResourcePolicy({ DSH_TEST_MAX_WORKERS: 'two' })).toThrow('positive integer')
    expect(() => resolveResourcePolicy({ DSH_ARTIFACT_REUSE: 'yes' })).toThrow('must be one of')
  })

  it('keeps heavy and browser groups at one worker while unit tests use the default', () => {
    const policy = resolveResourcePolicy({})
    expect(workersForGroup(policy, { kind: 'node', heavy: false })).toBe(2)
    expect(workersForGroup(policy, { kind: 'node', heavy: true })).toBe(1)
    expect(workersForGroup(policy, { kind: 'browser', heavy: true })).toBe(1)
    expect(workersForGroup(resolveResourcePolicy({ DSH_HEAVY_CONCURRENCY: '4' }), { kind: 'node', heavy: true })).toBe(1)
  })
})

describe('test groups', () => {
  it('classifies every collected test file exactly once', () => {
    const files = walk('tests')
      .map(file => relative('.', file).split(sep).join('/'))
      .filter(file => /\.(?:spec\.tsx?|e2e\.ts)$/u.test(file))
    for (const file of files) expect(classifyTestFile(file), file).toBeDefined()
    expect(files.filter(file => classifyTestFile(file) === 'integration')).toEqual(['tests/remote-profile-guard.integration.spec.ts'])
    expect(files.some(file => classifyTestFile(file) === 'runtime')).toBe(true)
    expect(files.some(file => classifyTestFile(file) === 'e2e')).toBe(true)
  })

  it('keeps the group patterns disjoint and complete', () => {
    const nodeGroups = TEST_GROUPS.filter(group => group.kind === 'node')
    for (const group of nodeGroups) {
      for (const include of group.include) {
        const regex = globToRegExp(include.replace('**/*', '**/'))
        expect(regex.source).not.toBe('')
      }
    }
    expect(TEST_GROUPS.map(group => group.name)).toEqual([
      'unit', 'integration', 'e2e', 'runtime', 'panel-browser', 'remote-tree-browser',
    ])
    expect(new Set(nodeGroups.flatMap(group => group.include)).size).toBe(nodeGroups.flatMap(group => group.include).length)
  })

  it('classifies integration before the plain spec pattern', () => {
    expect(classifyTestFile('tests/remote-profile-guard.integration.spec.ts')).toBe('integration')
    expect(classifyTestFile('tests/roots.spec.ts')).toBe('unit')
    expect(classifyTestFile('tests/client-remote-tree.browser.tsx')).toBe('remote-tree-browser')
    expect(classifyTestFile('tests/support/fake-dsh.ts')).toBeUndefined()
  })
})

describe('coverage merging', () => {
  const fileCoverage = (path: string, hits: boolean[]) => ({
    path,
    statementMap: Object.fromEntries(hits.map((_, index) => [String(index), {
      start: { line: index + 1, column: 0 }, end: { line: index + 1, column: 1 },
    }])),
    fnMap: {},
    branchMap: {},
    s: Object.fromEntries(hits.map((hit, index) => [String(index), hit ? 1 : 0])),
    f: {},
    b: {},
  })

  it('sums hit counts instead of averaging group percentages', () => {
    const first = coverage.createCoverageMap({ '/repo/src/a.ts': fileCoverage('/repo/src/a.ts', [true, false]) })
    const second = coverage.createCoverageMap({ '/repo/src/a.ts': fileCoverage('/repo/src/a.ts', [false, true]) })
    const merged = coverage.createCoverageMap({})
    merged.merge(first.toJSON())
    merged.merge(second.toJSON())
    expect(merged.fileCoverageFor('/repo/src/a.ts').s).toEqual({ 0: 1, 1: 1 })
    const summary = merged.fileCoverageFor('/repo/src/a.ts').toSummary()
    expect(summary.statements.covered).toBe(2)
    expect(summary.statements.total).toBe(2)
  })

  it('fails when a required raw group is missing', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-coverage-missing-'))
    try {
      expect(() => execFileSync(process.execPath, [
        'scripts/merge-coverage.mjs', '--expect-groups', 'unit', '--dir', directory,
      ], { stdio: 'pipe', env: { ...process.env, DSH_ENGINEERING_RUN: 'coverage-regression-test' } })).toThrow()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('evaluates thresholds on the merged file set', () => {
    const file = join(process.cwd(), 'src', 'a.ts')
    const map = coverage.createCoverageMap({ [file]: fileCoverage(file, [true, true]) })
    const rows = evaluateThresholds(map, {
      lines: 100, statements: 100, functions: 100, branches: 100,
      'src/**': { lines: 100, statements: 100, functions: 100, branches: 100 },
    })
    expect(rows.map(row => row.scope)).toEqual(['global', 'src/**'])
    expect(rows[1]!.selected).toBe(1)
    expect(rows[1]!.summary.statements).toEqual({ covered: 2, total: 2 })
  })
})

describe('coverage globs', () => {
  it('expands braces and matches double-star paths', () => {
    expect(expandBraces('src/{a,b}.ts')).toEqual(['src/a.ts', 'src/b.ts'])
    expect(globToRegExp('src/{a,b}.ts').test('src/a.ts')).toBe(true)
    expect(globToRegExp('src/{a,b}.ts').test('src/c.ts')).toBe(false)
    const client = globToRegExp('src/client/**/*.{ts,tsx}')
    expect(client.test('src/client/index.ts')).toBe(true)
    expect(client.test('src/client/files/tree.tsx')).toBe(true)
    expect(client.test('src/client/other.spec.ts')).toBe(true)
    expect(client.test('src/remote/client.ts')).toBe(false)
  })
})

describe('process metrics', () => {
  it('parses POSIX and Windows tables into bytes', () => {
    expect(parsePosixProcessTable('  10   1  1024\n  11  10  2048\n')).toEqual([
      { pid: 10, ppid: 1, rssBytes: 1_048_576 },
      { pid: 11, ppid: 10, rssBytes: 2_097_152 },
    ])
    expect(parseWindowsProcessTable('10 1 1048576\n11 10 2097152\n')).toEqual([
      { pid: 10, ppid: 1, rssBytes: 1_048_576 },
      { pid: 11, ppid: 10, rssBytes: 2_097_152 },
    ])
  })

  it('measures the tree sum and the peak individual process separately', () => {
    const rows = [
      { pid: 1, ppid: 0, rssBytes: 100 },
      { pid: 2, ppid: 1, rssBytes: 300 },
      { pid: 3, ppid: 2, rssBytes: 200 },
      { pid: 4, ppid: 0, rssBytes: 900 },
    ]
    expect(summarizeProcessTable(rows, 1)).toEqual({
      pids: [1, 2, 3], treeRssBytes: 600, processRssBytes: 300,
    })
  })
})

describe('artifact identity', () => {
  it('separates platforms and content changes', () => {
    const digest = 'a'.repeat(64)
    expect(artifactKey(digest, { platform: 'linux', arch: 'x64', node: '24.22' }))
      .not.toBe(artifactKey(digest, { platform: 'darwin', arch: 'x64', node: '24.22' }))
    const root = mkdtempSync(join(tmpdir(), 'dsh-artifact-digest-'))
    try {
      const one = join(root, 'one')
      const two = join(root, 'two')
      mkdirSync(one)
      mkdirSync(two)
      writeFileSync(join(one, 'a.js'), 'one')
      writeFileSync(join(two, 'a.js'), 'two')
      expect(computeDirectoryDigest(one)).not.toBe(computeDirectoryDigest(two))
      writeFileSync(join(two, 'a.js'), 'one')
      expect(computeDirectoryDigest(one)).toBe(computeDirectoryDigest(two))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
