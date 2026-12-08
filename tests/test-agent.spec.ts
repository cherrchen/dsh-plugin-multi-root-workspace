import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { skipBreakdown, summarize, vitestArgs } from '../scripts/test-agent.mjs'

describe('agent test summary', () => {
  it('extracts counts, duration and the failure block without ANSI escapes', () => {
    const output = [
      '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯',
      '\u001B[31m FAIL \u001B[39m tests/a.spec.ts > does a thing',
      'AssertionError: expected 1 to be 2',
      '',
      ' Test Files  1 failed | 2 passed (3)',
      '      Tests  1 failed | 9 passed | 2 skipped (12)',
      '   Duration  12.34s',
    ].join('\n')
    const summary = summarize(output)
    expect(summary.files).toBe('1 failed | 2 passed (3)')
    expect(summary.tests).toBe('1 failed | 9 passed | 2 skipped (12)')
    expect(summary.duration).toBe('12.34s')
    expect(summary.failure).toContain('AssertionError: expected 1 to be 2')
    expect(summary.failure).not.toContain('\u001B')
  })

  it('drops one leading separator and forwards the remaining arguments', () => {
    expect(vitestArgs(['--', '--coverage', 'tests/a.spec.ts'])).toEqual([
      'run', '--reporter=dot', '--reporter=./scripts/ci/vitest-reporter.mjs', '--coverage', 'tests/a.spec.ts',
    ])
    expect(vitestArgs(['tests/a.spec.ts'])).toContain('tests/a.spec.ts')
  })

  it('runs a real filtered wrapper and keeps a complete log', { timeout: 30_000 }, () => {
    const logDir = mkdtempSync(join(tmpdir(), 'test-agent-'))
    try {
      const result = spawnSync(process.execPath, [
        'scripts/test-agent.mjs', '--', 'tests/test-agent.spec.ts', '-t', 'counts states and orders skip reasons',
      ], {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, DSH_TEST_LOG_DIR: logDir, NO_COLOR: '1', FORCE_COLOR: '0' },
        timeout: 25_000,
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain('tests: 1 passed')
      const log = readdirSync(logDir).find(name => name.endsWith('.log'))
      expect(log).toBeDefined()
      expect(readdirSync(logDir).filter(name => name.endsWith('.log'))).toHaveLength(1)
      expect(readFileSync(join(logDir, log!), 'utf8').length).toBeGreaterThan(0)
    } finally {
      rmSync(logDir, { recursive: true, force: true })
    }
  })

  it('keeps the log when Vitest rejects the arguments', { timeout: 15_000 }, () => {
    const logDir = mkdtempSync(join(tmpdir(), 'test-agent-invalid-'))
    try {
      const result = spawnSync(process.execPath, [
        'scripts/test-agent.mjs', '--', '--definitely-not-a-vitest-option',
      ], {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, DSH_TEST_LOG_DIR: logDir, NO_COLOR: '1', FORCE_COLOR: '0' },
        timeout: 10_000,
      })
      expect(result.status).not.toBe(0)
      const log = readdirSync(logDir).find(name => name.endsWith('.log'))
      expect(log).toBeDefined()
      expect(readdirSync(logDir).filter(name => name.endsWith('.log'))).toHaveLength(1)
      expect(readFileSync(join(logDir, log!), 'utf8').length).toBeGreaterThan(0)
    } finally {
      rmSync(logDir, { recursive: true, force: true })
    }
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
