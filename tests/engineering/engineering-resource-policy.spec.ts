import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import coverage from 'istanbul-lib-coverage'
import { describe, expect, it } from 'vitest'
import { artifactKey, computeDirectoryDigest, ensureBuild } from '../../scripts/lib/artifact-store.mjs'
import { evaluateThresholds, mergeCoverageRecord } from '../../scripts/merge-coverage.mjs'
import { expandBraces, globToRegExp } from '../../scripts/lib/coverage-glob.mjs'
import {
  parsePosixProcessTable, parseWindowsProcessTable, summarizeProcessTable,
} from '../../scripts/lib/process-metrics.mjs'
import {
  policyEnvironment, RESOURCE_DEFAULTS, resolveResourcePolicy, workersForGroup,
} from '../../scripts/lib/resource-policy.mjs'
import { checkProcessCases, classifyTestFile, combineActivationReports, groupProcesses, TEST_GROUPS } from '../../scripts/lib/test-groups.mjs'
import { runtimeTimeout } from '../../scripts/lib/dsh-runtime.mjs'
import { aggregateTestReports, atomicWriteJson, readTestReport, testEvidence } from '../../scripts/lib/test-evidence.mjs'

function walk(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path, files)
    else if (entry.isFile()) files.push(path)
  }
  return files
}

describe('test evidence', () => {
  const report = (group: string, overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    identity: { runId: 'run-1', group, scope: 'group', platform: process.platform, version: '1.0.0' },
    complete: true,
    cases: [{ file: 'tests/a.spec.ts', name: 'works', state: 'passed' }],
    ...overrides,
  })

  it('separates runs, groups, platforms and versions', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-test-evidence-'))
    try {
      const unit = testEvidence({ root, group: 'unit', scope: 'group', runId: 'run-1', version: '1.0.0' })
      const integration = testEvidence({ root, group: 'integration', scope: 'group', runId: 'run-1', version: '1.0.0' })
      const next = testEvidence({ root, group: 'unit', scope: 'group', runId: 'run-2', version: '1.0.0' })
      expect(new Set([unit.reportPath, integration.reportPath, next.reportPath]).size).toBe(3)
      expect(unit.reportPath).toContain(join('run-1', 'unit', process.platform, '1.0.0'))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects missing groups, incomplete reports and mismatched identity', () => {
    expect(() => aggregateTestReports([report('unit')], ['unit', 'integration'])).toThrow('missing required groups')
    expect(() => aggregateTestReports([report('unit', { complete: false })], ['unit'])).toThrow('incomplete report')
    const mismatch = report('integration')
    mismatch.identity.runId = 'run-2'
    expect(() => aggregateTestReports([report('unit'), mismatch], ['unit', 'integration'])).toThrow('identity mismatch')
    expect(() => aggregateTestReports([report('unit'), report('unit')], ['unit'])).toThrow('duplicate group')
  })

  it('bounds reads and retains failed case evidence', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-test-report-'))
    try {
      const path = join(root, 'report.json')
      atomicWriteJson(path, report('unit', { cases: [{ file: 'tests/a.spec.ts', name: 'fails', state: 'failed', failure: 'boom' }] }))
      expect(readTestReport(path).cases[0]!.failure).toBe('boom')
      expect(() => readTestReport(path, { maxFileReadBytes: 1 })).toThrow('report exceeds')
      atomicWriteJson(path, { cases: [] })
      expect(() => readTestReport(path)).toThrow('invalid report')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('resource policy', () => {
  it('uses governed profile timeouts and validates explicit overrides', () => {
    const previous = process.env.DSH_SMOKE_TIMEOUT_MS
    try {
      delete process.env.DSH_SMOKE_TIMEOUT_MS
      expect(runtimeTimeout('probe')).toBe(300_000)
      expect(runtimeTimeout('tui')).toBe(3_600_000)
      process.env.DSH_SMOKE_TIMEOUT_MS = '25'
      expect(runtimeTimeout('live')).toBe(25)
      process.env.DSH_SMOKE_TIMEOUT_MS = '0'
      expect(() => runtimeTimeout('smoke')).toThrow('invalid DSH_SMOKE_TIMEOUT_MS')
    } finally {
      if (previous === undefined) delete process.env.DSH_SMOKE_TIMEOUT_MS
      else process.env.DSH_SMOKE_TIMEOUT_MS = previous
    }
  })

  it('defaults to the low-memory profile', () => {
    expect(resolveResourcePolicy({})).toEqual(RESOURCE_DEFAULTS)
    expect(RESOURCE_DEFAULTS).toMatchObject({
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
    expect(policy).toMatchObject({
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
    expect(files.filter(file => classifyTestFile(file) === 'integration').sort()).toEqual([
      'tests/integration/adapters-feature-fs.integration.spec.ts',
      'tests/integration/adapters-git.integration.spec.ts',
      'tests/integration/adapters-ssh.integration.spec.ts',
      'tests/integration/adapters-windows-initiator.integration.spec.ts',
      'tests/integration/execution-authority.integration.spec.ts',
      'tests/integration/features-composition.integration.spec.ts',
      'tests/integration/features-context.integration.spec.ts',
      'tests/integration/features-files.integration.spec.ts',
      'tests/integration/features-ops.integration.spec.ts',
      'tests/integration/features-remote.integration.spec.ts',
      'tests/integration/features-review.integration.spec.ts',
      'tests/integration/features-worktrees.integration.spec.ts',
      'tests/integration/file-effects-stage6.integration.spec.ts',
      'tests/integration/execution-fs.integration.spec.ts',
      'tests/integration/execution-native.integration.spec.ts',
      'tests/integration/execution-platform.integration.spec.ts',
      'tests/integration/execution-runtime.integration.spec.ts',
      'tests/integration/installation-console.integration.spec.ts',
      'tests/integration/installation-continuity.integration.spec.ts',
      'tests/integration/installation-recovery.integration.spec.ts',
      'tests/integration/installed-session-ids-stage6.integration.spec.ts',
      'tests/integration/production-composition.integration.spec.ts',
      'tests/integration/lifecycle-activation.integration.spec.ts',
      'tests/integration/lifecycle-composition.integration.spec.ts',
      'tests/integration/lifecycle-hosts.integration.spec.ts',
      'tests/integration/lifecycle-retirement.integration.spec.ts',
      'tests/integration/managed-boot-approval.integration.spec.ts',
      'tests/integration/managed-boot.integration.spec.ts',
      'tests/integration/managed-file-dispatch.integration.spec.ts',
      'tests/integration/managed-tool-limits.integration.spec.ts',
      'tests/integration/managed-worktree-settings.integration.spec.ts',
      'tests/integration/ssh-helper-production.integration.spec.ts',
      'tests/remote-profile-guard.integration.spec.ts',
    ].sort())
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

  it('requires all Windows integration reports and unique successful Host journeys', () => {
    const group = TEST_GROUPS.find(row => row.name === 'integration')!
    const [host, extra, rest] = groupProcesses(group, 'win32', false, true)
    const file = 'tests/integration/lifecycle-activation.integration.spec.ts'
    expect(host.filters[0]).toBe(file)
    expect(extra.filters[0]).toBe(file)
    expect(rest.filters).toEqual(['--exclude', file])
    const cases = ['joint', 'activity'].map(mode => ({
      file, name: `binds the inspected catalog to the inherited Host (context-${mode}-mode)`, state: 'passed',
    }))
    checkProcessCases(host, cases)
    checkProcessCases(rest, [{ file: 'tests/other.integration.spec.ts' }])
    expect(() => checkProcessCases(rest, cases)).toThrow()
    const inventory = [...cases, { file, name: 'other', state: 'passed' }]
    const parts = [host, extra].map(part => ({
      identity: { group: part.name },
      cases: inventory.map(row => ({ ...row, state: new RegExp(part.filters[2]).test(row.name) ? 'passed' : 'skipped' })),
    }))
    expect(combineActivationReports(parts).flatMap(row => row.cases)).toEqual([inventory[2], ...cases])
    expect(() => combineActivationReports(parts.slice(1))).toThrow()
    const bad = structuredClone(parts)
    bad[1]!.cases[0]!.state = 'skipped'
    expect(() => combineActivationReports(bad)).toThrow()
    bad[1]!.cases.push(cases[0]!)
    expect(() => combineActivationReports(bad)).toThrow()
    expect(groupProcesses(group, 'linux', false, true)).toEqual([group])
    expect(groupProcesses(group, 'win32', true, true)).toEqual([group])
    expect(groupProcesses(group, 'win32', false, false)).toEqual([group])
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

  it('reports both groups and the first conflicting branch without merging their hits', () => {
    const file = join(process.cwd(), 'src', 'roots.ts')
    const record = (line: number) => {
      const loc = { start: { line, column: 1 }, end: { line, column: 3 } }
      return { ...fileCoverage(file, [true]), branchMap: { 0: { loc, locations: [loc] } }, b: { 0: [1] } }
    }
    expect(() => mergeCoverageRecord(file, record(7), record(9), 'unit', 'runtime'))
      .toThrow(/branchMap differs between groups at #0: unit .*7:1:7:3.* vs runtime .*9:1:9:3/)
    expect(mergeCoverageRecord(file, record(7), record(7)).b[0]).toEqual([2])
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
    expect(parsePosixProcessTable('  10   1  S  1024\n  11  10  Z  2048\n')).toEqual([
      { pid: 10, ppid: 1, state: 'S', rssBytes: 1_048_576 },
      { pid: 11, ppid: 10, state: 'Z', rssBytes: 2_097_152 },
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
  it('reuses a verified build with the same identity and lib digest', async () => {
    const policy = resolveResourcePolicy({})
    const first = await ensureBuild({ policy })
    const second = await ensureBuild({ policy })
    expect(second.reused).toBe(true)
    expect(second.key).toBe(first.key)
    expect(second.libDigest).toBe(first.libDigest)
  })

  it('separates platforms and content changes', async () => {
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
      expect(await computeDirectoryDigest(one)).not.toBe(await computeDirectoryDigest(two))
      writeFileSync(join(two, 'a.js'), 'one')
      expect(await computeDirectoryDigest(one)).toBe(await computeDirectoryDigest(two))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
