import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeCoverageMap } from '../../scripts/lib/coverage-map.mjs'
import { COVERAGE_THRESHOLDS } from '../../scripts/lib/coverage-thresholds.mjs'

const temporary = []
afterEach(() => { for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'coverage-map-'))
  temporary.push(root)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: {} }))
  writeFileSync(join(root, 'src/index.ts'), 'export {}\n')
  return root
}

describe('workspace coverage map', () => {
  it('retains the global and security denominators without lowering thresholds', () => {
    const root = fixture()
    const rules = {
      global: { glob: 'src/**/*.ts' },
      groups: { security: { kind: 'threshold', glob: 'src/index.ts' } },
      nonCovered: [],
    }
    const analysis = analyzeCoverageMap({ root, rules })
    expect(analysis.issues).toEqual([])
    expect(analysis.groups.find(group => group.name === 'global').files).toEqual(['src/index.ts'])
    expect(analysis.groups.find(group => group.name === 'security').files).toEqual(['src/index.ts'])
    expect(COVERAGE_THRESHOLDS.lines).toBe(74)
    expect(COVERAGE_THRESHOLDS.statements).toBe(70)
    expect(COVERAGE_THRESHOLDS.functions).toBe(73)
    expect(COVERAGE_THRESHOLDS.branches).toBe(64)
  })

  it('fails a future production file omitted from every group', () => {
    const root = fixture()
    writeFileSync(join(root, 'src/unclassified.ts'), 'export const future = true\n')
    const analysis = analyzeCoverageMap({ root, rules: { global: { glob: 'src/index.ts' }, groups: {}, nonCovered: [] } })
    expect(analysis.issues).toContain('unclassified production file: src/unclassified.ts')
  })

  it('accepts explicit non-covered classification only with a rationale', () => {
    const root = fixture()
    const rules = { global: { glob: 'src/**/*.ts' }, groups: {}, nonCovered: [{ name: 'platform', reason: 'Windows-only fixture', globs: ['src/index.ts'] }] }
    expect(analyzeCoverageMap({ root, rules }).issues).toEqual([])
    rules.nonCovered[0].reason = ''
    expect(analyzeCoverageMap({ root, rules }).issues).toContain('non-covered group platform needs a rationale')
  })

  it('maps every current production file', () => {
    const analysis = analyzeCoverageMap()
    expect(analysis.issues).toEqual([])
    expect(analysis.classified).toHaveLength(analysis.files.length)
    expect(analysis.files.length).toBeGreaterThan(300)
    expect(readFileSync('vitest.config.ts', 'utf8')).toContain("include: ['src/**/*.ts', 'src/**/*.tsx', 'packages/*/src/**/*.{ts,tsx}']")
  })
})
