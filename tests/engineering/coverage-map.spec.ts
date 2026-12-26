import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { analyzeCoverageMap, reportCoverageMap } from '../../scripts/lib/coverage-map.mjs'
import { COVERAGE_THRESHOLDS } from '../../scripts/lib/coverage-thresholds.mjs'
import { AUTO_REVIEW_CONTRACT_DATA } from '../../scripts/lib/auto-review-development.mjs'
import { coverageExclusions } from '../../scripts/lib/coverage-denominator.mjs'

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
    const groupKeys = Object.keys(COVERAGE_THRESHOLDS).filter(key => !['lines', 'statements', 'functions', 'branches'].includes(key))
    expect(groupKeys).toHaveLength(6)
    expect(COVERAGE_THRESHOLDS['src/{instructions,skills,lsp,review-context}.ts']).toEqual({ lines: 90, statements: 86, functions: 90, branches: 75 })
    expect(COVERAGE_THRESHOLDS['src/{workspace-files,files-search,contract,command}.ts']).toEqual({ lines: 88, statements: 86, functions: 93, branches: 78 })
    expect(COVERAGE_THRESHOLDS['src/remote/{files-service,files-contract,transfer,exec,tools,manifest,protocol,plane,records}.ts']).toEqual({ lines: 75, statements: 73, functions: 72, branches: 60 })
    expect(COVERAGE_THRESHOLDS['src/client/**/*.{ts,tsx}']).toEqual({ lines: 85, statements: 82, functions: 78, branches: 72 })
    expect(COVERAGE_THRESHOLDS['packages/features/src/**/*.ts']).toEqual({ lines: 80, statements: 72, functions: 85, branches: 63 })
    expect(COVERAGE_THRESHOLDS['{src/{roots,scope,fs,sandbox,dialects,providers,registry,registry-operation,registry-lease,process-fence}.ts,packages/{domain,application}/src/**/*.{ts,tsx},packages/authority/src/*.ts,packages/adapters/src/{sqlite/*,ipc/channel,ipc/crypto,ipc/native,ipc/protocol,ipc/transport,platform/acl,platform/lease,platform/protected-store,platform/shared,dsh}.ts,packages/distribution/src/{launcher,internal/boot,internal/supervisor}.ts,packages/execution/src/{native,enhanced,runtime,internal/{brand,dialects,errors,file-effects,frame,path,scope,windows-profile}}.ts}']).toEqual({ lines: 90, statements: 88, functions: 90, branches: 78 })
  })

  it('counts named threshold files once and never treats a coverage rationale as an exclusion', () => {
    const root = fixture()
    writeFileSync(join(root, 'src/platform.ts'), 'export const platform = true\n')
    const rules = {
      groups: {
        inherited: { kind: 'threshold', glob: 'src/**/*.ts' },
        security: { kind: 'threshold', glob: 'src/index.ts' },
      },
      nonCovered: [
        { name: 'platform', reason: 'platform-specific checks', globs: ['src/platform.ts'] },
        { name: 'smoke', reason: 'also exercised by smoke', globs: ['src/platform.ts'] },
      ],
    }
    const analysis = analyzeCoverageMap({ root, rules })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(reportCoverageMap(analysis)).toBe(true)
      expect(log).toHaveBeenCalledWith('[coverage] 2 production files classified, 1 in named threshold groups, 1 with separate coverage rationale')
      expect(log).toHaveBeenCalledWith(expect.stringContaining('pnpm coverage:denominator'))
      expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/explicitly non-covered|global denominator/u))
    } finally { log.mockRestore() }
  })

  it('classifies migrated domain and application sources in the core-auth group', () => {
    const root = fixture()
    mkdirSync(join(root, 'packages/domain/src'), { recursive: true })
    mkdirSync(join(root, 'packages/application/src'), { recursive: true })
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - .\n  - packages/*\n')
    writeFileSync(join(root, 'packages/domain/package.json'), JSON.stringify({ name: '@dsh-plugin-multi-root-workspace/domain', exports: { '.': { types: './lib/types/index.d.ts', import: './lib/index.js' } } }))
    writeFileSync(join(root, 'packages/application/package.json'), JSON.stringify({ name: '@dsh-plugin-multi-root-workspace/application', exports: { './ports': { types: './lib/types/ports.d.ts', import: './lib/ports.js' } } }))
    writeFileSync(join(root, 'packages/domain/src/index.ts'), 'export const domain = true\n')
    writeFileSync(join(root, 'packages/application/src/ports.ts'), 'export const ports = true\n')
    writeFileSync(join(root, 'src/roots.ts'), 'export const roots = true\n')
    const analysis = analyzeCoverageMap({ root })
    expect(analysis.issues).toEqual([])
    const core = analysis.groups.find(group => group.name === 'core-auth')
    expect(core.glob).toBe('{src/{roots,scope,fs,sandbox,dialects,providers,registry,registry-operation,registry-lease,process-fence}.ts,packages/{domain,application}/src/**/*.{ts,tsx},packages/authority/src/*.ts,packages/adapters/src/{sqlite/*,ipc/channel,ipc/crypto,ipc/native,ipc/protocol,ipc/transport,platform/acl,platform/lease,platform/protected-store,platform/shared,dsh}.ts,packages/distribution/src/{launcher,internal/boot,internal/supervisor}.ts,packages/execution/src/{native,enhanced,runtime,internal/{brand,dialects,errors,file-effects,frame,path,scope,windows-profile}}.ts}')
    expect(core.files).toEqual(['packages/application/src/ports.ts', 'packages/domain/src/index.ts', 'src/roots.ts'])
    expect(analysis.classified).toHaveLength(analysis.files.length)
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

  it('owns Vitest coverage exclusions through the shared denominator policy', () => {
    const pin = JSON.parse(readFileSync('package.json', 'utf8')).devDependencies['@deepseek-ai/dsh']
    const policy = coverageExclusions(pin)
    const activeBaseline = AUTO_REVIEW_CONTRACT_DATA.baselineOf(pin)
    expect(policy.activeBaseline).toBe(activeBaseline)
    expect(policy.inactivePatterns).toEqual([
      ...(activeBaseline === '0.2.1' ? [] : ['src/auto-review/legacy/**']),
      ...(activeBaseline === '0.2.2' ? [] : ['src/auto-review/current/**']),
    ])
    for (const path of [
      'src/windows-runner.ts', 'src/windows-deny.ts',
      'packages/execution/src/windows-runner.ts', 'src/remote/broker/main.ts',
      'src/auto-review/legacy/upstream.ts', 'src/auto-review/current/upstream.ts',
    ]) expect(policy.patterns).toContain(path)
    const config = readFileSync('vitest.config.ts', 'utf8')
    expect(config).toContain("import { coverageExclusions } from './scripts/lib/coverage-denominator.mjs'")
    expect(config).toContain('exclude: coveragePolicy.patterns')
    expect(config).toContain("thresholds: rawCoverage ? {} : COVERAGE_THRESHOLDS")
    expect(config).toContain("include: ['src/**/*.ts', 'src/**/*.tsx', 'packages/*/src/**/*.{ts,tsx}']")
  })

  it('maps every current production file', () => {
    const analysis = analyzeCoverageMap()
    expect(analysis.issues).toEqual([])
    expect(analysis.classified).toHaveLength(analysis.files.length)
    expect(analysis.files.length).toBeGreaterThan(300)
    expect(readFileSync('vitest.config.ts', 'utf8')).toContain("include: ['src/**/*.ts', 'src/**/*.tsx', 'packages/*/src/**/*.{ts,tsx}']")
    expect(analysis.groups.map(group => group.name)).toEqual(['global', 'inherited', 'core-auth', 'context', 'workspace-files', 'remote-core', 'client', 'features-s65'])
    const core = analysis.groups.find(group => group.name === 'core-auth')
    for (const file of ['packages/authority/src/owner.ts', 'packages/authority/src/follower.ts',
      'packages/authority/src/protocol.ts', 'packages/adapters/src/sqlite/store.ts', 'packages/adapters/src/sqlite/identity.ts',
      'packages/adapters/src/ipc/transport.ts', 'packages/adapters/src/platform/protected-store.ts', 'packages/authority/src/admission.ts', 'packages/adapters/src/platform/lease.ts', 'src/roots.ts', 'src/scope.ts', 'src/fs.ts', 'src/sandbox.ts', 'src/dialects.ts', 'src/providers.ts', 'src/registry.ts', 'src/registry-operation.ts', 'src/registry-lease.ts', 'src/process-fence.ts']) {
      expect(core.files).toContain(file)
    }
  })
})

it('keeps every shared execution module in core-auth and tracks Windows-only runners separately', () => {
  const map = analyzeCoverageMap()
  const files = map.files.filter(file => file.startsWith('packages/execution/src/'))
  const dedicated = [
    'windows-runner.ts', 'internal/windows-broker.ts', 'internal/windows-deny-preflight.ts',
    'internal/windows-deny.ts', 'internal/windows-native.ts', 'internal/windows-path-guard.ts',
  ].map(file => 'packages/execution/src/' + file)
  const shared = files.filter(file => !dedicated.includes(file))
  expect(files).toEqual(expect.arrayContaining(dedicated))
  expect(shared).toContain('packages/execution/src/internal/windows-profile.ts')
  expect(map.groups.find(group => group.name === 'core-auth').files.filter(file =>
    file.startsWith('packages/execution/src/'))).toEqual(shared)
  expect(map.groups.find(group => group.name === 'global').files).toEqual(expect.arrayContaining(files))
})
