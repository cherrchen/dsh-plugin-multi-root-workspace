import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import CaseReporter from '../scripts/ci/vitest-reporter.mjs'
import {
  boundedConsole, skipBreakdown, streamLog, summarize, vitestArgs,
} from '../scripts/test-agent.mjs'

describe('agent test summary', () => {
  it('builds counts and bounded failures from structured cases', () => {
    const summary = summarize({ cases: [
      { file: 'tests/a.spec.ts', name: 'passes', state: 'passed' },
      { file: 'tests/a.spec.ts', name: 'skips', state: 'skipped', note: 'requires Windows' },
      { file: 'tests/b.spec.ts', name: 'fails', state: 'failed', failure: 'AssertionError: expected 1 to be 2' },
    ] })
    expect(summary.files).toBe('2')
    expect(summary.tests).toBe('1 failed | 1 passed | 1 skipped')
    expect(summary.failure).toContain('tests/b.spec.ts > fails')
    expect(summary.failure).toContain('AssertionError')
    expect(boundedConsole('x'.repeat(100), 10)).toHaveLength(10 + '\n[console tail truncated; full log retained]'.length)
  })

  it('drops one leading separator and forwards the remaining arguments', () => {
    expect(vitestArgs(['--', '--coverage', 'tests/a.spec.ts'])).toEqual([
      'run', '--reporter=dot', '--reporter=./scripts/ci/vitest-reporter.mjs', '--coverage', 'tests/a.spec.ts',
    ])
    expect(vitestArgs(['tests/a.spec.ts'])).toContain('tests/a.spec.ts')
  })

  it('counts states and orders skip reasons by frequency', () => {
    const result = skipBreakdown([
      { state: 'passed' },
      { state: 'skipped', note: 'requires Windows' },
      { state: 'skipped', note: 'requires Windows' },
      { state: 'skipped' },
      { state: 'failed' },
    ])
    expect(result.states).toEqual({ passed: 1, skipped: 3, failed: 1 })
    expect(result.topReasons).toEqual([
      '2 × requires Windows',
      '1 × (no note: platform or environment gate)',
    ])
  })
})

describe('agent test execution', () => {
  it('honors an owning lane identity and report path', () => {
    const root = mkdtempSync(join(tmpdir(), 'test-agent-owner-'))
    const identity = { runId: 'lane-run', group: 'lane', scope: 'group', platform: process.platform, version: '1.0.0' }
    try {
      const result = spawnSync(process.execPath, ['scripts/test-agent.mjs', '--', '--definitely-not-a-vitest-option'], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 20_000,
        env: { ...process.env, DSH_TEST_LOG_DIR: root, DSH_TEST_EVIDENCE_ID: JSON.stringify(identity),
          DSH_CI_VITEST_REPORT: join(root, 'lane-report.json'), NO_COLOR: '1', FORCE_COLOR: '0' },
      })
      expect(result.status, result.stderr).not.toBe(0)
      const reportPath = join(root, 'lane-report.json')
      if (!existsSync(reportPath)) {
        throw new Error(`missing ${reportPath}: status=${String(result.status)} signal=${String(result.signal)} error=${result.error?.message ?? 'none'} stderr=${result.stderr}`)
      }
      const report = JSON.parse(readFileSync(reportPath, 'utf8'))
      expect(report.identity).toEqual(identity)
      expect(report.complete).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('runs a real filtered wrapper and keeps a complete structured log', { timeout: 30_000 }, () => {
    const logDir = mkdtempSync(join(tmpdir(), 'test-agent-'))
    try {
      const result = spawnSync(process.execPath, [
        'scripts/test-agent.mjs', '--', 'tests/test-agent.spec.ts', '-t', 'counts states and orders skip reasons',
      ], {
        cwd: process.cwd(), encoding: 'utf8',
        env: { ...process.env, DSH_TEST_LOG_DIR: logDir, DSH_TEST_EVIDENCE_ID: undefined, DSH_CI_VITEST_REPORT: undefined, NO_COLOR: '1', FORCE_COLOR: '0' },
        timeout: 25_000,
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain('tests: 1 passed')
      const files = readdirSync(logDir, { recursive: true })
      const log = files.find(name => String(name).endsWith('.log'))
      const report = files.find(name => String(name).endsWith('report.json'))
      expect(log).toBeDefined()
      expect(report).toBeDefined()
      expect(readFileSync(join(logDir, log!), 'utf8').length).toBeGreaterThan(0)
      const evidence = JSON.parse(readFileSync(join(logDir, report!), 'utf8'))
      expect(evidence.complete).toBe(true)
      expect(evidence.identity).toMatchObject({ scope: 'agent', platform: process.platform })
      expect(evidence.cases.length).toBeGreaterThan(0)
      expect(evidence.cases.find(item => item.name.includes('counts states'))?.state).toBe('passed')
    } finally {
      rmSync(logDir, { recursive: true, force: true })
    }
  })

  it('fails with incomplete evidence when Vitest rejects arguments', { timeout: 15_000 }, () => {
    const logDir = mkdtempSync(join(tmpdir(), 'test-agent-invalid-'))
    try {
      const result = spawnSync(process.execPath, [
        'scripts/test-agent.mjs', '--', '--definitely-not-a-vitest-option',
      ], {
        cwd: process.cwd(), encoding: 'utf8',
        env: { ...process.env, DSH_TEST_LOG_DIR: logDir, DSH_TEST_EVIDENCE_ID: undefined, DSH_CI_VITEST_REPORT: undefined, NO_COLOR: '1', FORCE_COLOR: '0' },
        timeout: 10_000,
      })
      expect(result.status).not.toBe(0)
      const files = readdirSync(logDir, { recursive: true })
      const log = files.find(name => String(name).endsWith('.log'))
      const report = files.find(name => String(name).endsWith('report.json'))
      expect(log).toBeDefined()
      expect(report).toBeDefined()
      expect(JSON.parse(readFileSync(join(logDir, report!), 'utf8')).complete).toBe(false)
    } finally {
      rmSync(logDir, { recursive: true, force: true })
    }
  })
})

describe('structured reporter and streaming', () => {
  it('writes identity, skip notes and failure details atomically', () => {
    const root = mkdtempSync(join(tmpdir(), 'vitest-reporter-'))
    const previousId = process.env.DSH_TEST_EVIDENCE_ID
    const previousReport = process.env.DSH_CI_VITEST_REPORT
    const identity = { runId: 'run-1', group: 'unit', scope: 'group', platform: process.platform, version: '1.0.0' }
    const path = join(root, 'report.json')
    try {
      process.env.DSH_TEST_EVIDENCE_ID = JSON.stringify(identity)
      process.env.DSH_CI_VITEST_REPORT = path
      const module = {
        relativeModuleId: 'tests/a.spec.ts',
        children: { allTests: () => [
          { fullName: 'skips', result: () => ({ state: 'skipped', note: 'gate' }) },
          { fullName: 'fails', result: () => ({ state: 'failed', errors: [{ message: 'boom', stack: 'stack' }] }) },
        ] },
      }
      new CaseReporter().onTestRunEnd([module])
      const report = JSON.parse(readFileSync(path, 'utf8'))
      expect(report.identity).toEqual(identity)
      expect(report.complete).toBe(true)
      expect(report.cases[0].note).toBe('gate')
      expect(report.cases[1].failure).toContain('boom')
      expect(readdirSync(root)).toEqual(['report.json'])
    } finally {
      if (previousId === undefined) delete process.env.DSH_TEST_EVIDENCE_ID
      else process.env.DSH_TEST_EVIDENCE_ID = previousId
      if (previousReport === undefined) delete process.env.DSH_CI_VITEST_REPORT
      else process.env.DSH_CI_VITEST_REPORT = previousReport
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('streams high-volume output without growing a console capture', async () => {
    const chunk = 'x'.repeat(64 * 1024) + '\n'
    let bytes = 0
    let peakBuffered = 0
    const sink = new Writable({
      highWaterMark: 1024,
      write(piece, _encoding, callback) {
        bytes += piece.length
        peakBuffered = Math.max(peakBuffered, sink.writableLength)
        setImmediate(callback)
      },
    })
    for (let index = 0; index < 512; index += 1) await streamLog(sink, chunk)
    expect(bytes).toBe(chunk.length * 512)
    expect(peakBuffered).toBeLessThan(chunk.length * 2)
  })
})
