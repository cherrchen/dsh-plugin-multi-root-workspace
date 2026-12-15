/**
 * The source import graph is a contract surface: the dependency reference
 * claims no NEW runtime cycle, no unresolved relative import, no static SSH
 * import in a host entry, and no optional peer leaking into the host barrel.
 * These assertions make that claim executable instead of review-only.
 *
 * @module tests/import-graph.spec
 */
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { analyzeImportGraph, cycles, IMPORT_GRAPH_CACHE_FILE, KNOWN_RUNTIME_CYCLES, OPTIONAL_PEERS, parseImports } from '../scripts/check-import-graph.mjs'
import { readImportGraphCache, validImportGraphCache } from '../scripts/lib/import-graph-cache.mjs'
import { resolveExportTarget } from '../scripts/lib/workspace-graph.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'import-graph-'))
  mkdirSync(join(root, 'src'))
  const cacheFile = join(root, '.engineering', 'import-graph.json')
  return { root, cacheFile, analyze: async () => await analyzeImportGraph({ root, cacheFile }) }
}

describe('source import graph', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  it('derives the optional-peer set from the manifest, including services and native peers', () => {
    for (const name of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-permission-presets', '@deepseek-ai/dsh-session-query', 'koffi']) {
      expect(OPTIONAL_PEERS.has(name)).toBe(true)
    }
  })
  it('resolves every relative import and reports only the recorded runtime cycles', async () => {
    const analysis = await analyzeImportGraph()
    expect(analysis.unresolved).toEqual([])
    expect(analysis.newRuntimeCycles).toEqual([])
    expect(analysis.forbidden).toEqual([])
    expect(analysis.runtimeCycles).toEqual(
      [...KNOWN_RUNTIME_CYCLES].map(cycle => [...cycle].sort()).sort((a, b) => a.join('|').localeCompare(b.join('|'))),
    )
  })
  it('treats type-only and type-query imports as non-runtime edges', async () => {
    const parsed = await parseImports(`
      import type { A } from './a.ts'
      import { type B } from './b.ts'
      import { type C, value } from './c.ts'
      export type { D } from './d.ts'
      type E = typeof import('./e.ts')
      const lazy = () => import('./f.ts')
    `, 'fixture.ts')
    expect(parsed.staticEdges).toEqual([
      { specifier: './a.ts', typeOnly: true },
      { specifier: './b.ts', typeOnly: true },
      { specifier: './c.ts', typeOnly: false },
      { specifier: './d.ts', typeOnly: true },
      { specifier: './e.ts', typeOnly: true },
    ])
    expect(parsed.dynamicEdges).toEqual([{ specifier: './f.ts', typeOnly: false }])
  })
  it('treats import-equals and literal require calls as static runtime edges', async () => {
    const parsed = await parseImports(`
      import fs = require('node:fs')
      import type fsTypes = require('./types.ts')
      const lazy = require('./lazy.ts')
      const duplicate = import('./lazy.ts')
    `, 'fixture.ts')
    expect(parsed.staticEdges).toEqual([
      { specifier: 'node:fs', typeOnly: false },
      { specifier: './types.ts', typeOnly: true },
      { specifier: './lazy.ts', typeOnly: false },
    ])
    expect(parsed.dynamicEdges).toEqual([{ specifier: './lazy.ts', typeOnly: false }])
  })

  it('reports an unresolved dynamic relative import', async () => {
    const root = mkdtempSync(join(tmpdir(), 'import-graph-'))
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'index.ts'), "export const load = () => import('./missing.ts')\n")
      expect((await analyzeImportGraph({ root })).unresolved).toEqual([
        { file: 'src/index.ts', specifier: './missing.ts', kind: 'dynamic' },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('rejects an optional peer subpath in the host barrel', async () => {
    const root = mkdtempSync(join(tmpdir(), 'import-graph-'))
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'index.ts'), "import '@deepseek-ai/dsh-llm/public'\n")
      expect((await analyzeImportGraph({ root })).forbidden).toEqual([
        { file: 'src/index.ts', specifier: '@deepseek-ai/dsh-llm/public', rule: 'host-barrel-optional-peer' },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('rejects a bare Node builtin imported by the browser entry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'import-graph-'))
    try {
      mkdirSync(join(root, 'src', 'client'), { recursive: true })
      writeFileSync(join(root, 'src', 'index.ts'), 'export {}\n')
      writeFileSync(join(root, 'src', 'client', 'index.ts'), "import fs from 'fs'\nexport { fs }\n")
      expect((await analyzeImportGraph({ root })).forbidden).toEqual([
        { file: 'src/client/index.ts', specifier: 'fs', rule: 'client-node-builtin' },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('rejects bare package imports from subpath-only exports', () => {
    expect(resolveExportTarget({ './ports': './lib/ports.js' }, '.')).toBeUndefined()
    expect(resolveExportTarget({ './ports': './lib/ports.js' }, 'ports')).toBe('./lib/ports.js')
  })

  it('finds multi-node components and self loops', () => {
    const adjacency = new Map([
      ['a', ['b']],
      ['b', ['a']],
      ['c', ['c']],
      ['d', ['a']],
    ])
    expect(cycles(['a', 'b', 'c', 'd'], adjacency).map(component => [...component].sort()).sort())
      .toEqual([['a', 'b'], ['c']])
  })
  it('records compact content-hashed imports without retaining ASTs or source text', async () => {
    const { root, cacheFile, analyze } = fixture()
    try {
      writeFileSync(join(root, 'src', 'index.ts'), "import { a } from './a.ts'\nexport const load = () => import('./lazy.ts')\n")
      await analyze()
      const serialized = readFileSync(cacheFile, 'utf8')
      expect(serialized).not.toContain('import { a }')
      const payload = JSON.parse(serialized)
      expect(validImportGraphCache(payload)).toBe(true)
      expect(payload.records).toEqual([[
        'src/index.ts',
        createHash('sha256').update("import { a } from './a.ts'\nexport const load = () => import('./lazy.ts')\n").digest('hex'),
        [['./a.ts', false]],
        ['./lazy.ts'],
      ]])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('reuses unchanged records and invalidates content, additions, deletions and renames', async () => {
    const { root, cacheFile, analyze } = fixture()
    try {
      const write = (name, source) => writeFileSync(join(root, 'src', name), source)
      write('index.ts', "import './a.ts'\n")
      write('a.ts', 'export {}\n')
      await analyze()
      const first = readFileSync(cacheFile, 'utf8')
      const warm = await analyze()
      expect(warm.files).toBe(2)
      expect(warm.cache).toMatchObject({ hit: true, parsedFiles: 0, reusedFiles: 2 })
      expect(JSON.parse(readFileSync(cacheFile, 'utf8')).records).toEqual(JSON.parse(first).records)
      write('index.ts', "import './b.ts'\n")
      write('b.ts', 'export {}\n')
      expect((await analyze()).unresolved).toEqual([])
      expect(readFileSync(cacheFile, 'utf8')).not.toBe(first)
      write('index.ts', "import './renamed.ts'\n")
      rmSync(join(root, 'src', 'b.ts'))
      write('renamed.ts', 'export {}\n')
      expect((await analyze()).unresolved).toEqual([])
      write('renamed.ts', "import './missing.ts'\n")
      expect((await analyze()).unresolved).toEqual([{ file: 'src/renamed.ts', specifier: './missing.ts' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('reruns cycle and forbidden gates from cached records after environment changes', async () => {
    const { root, cacheFile, analyze } = fixture()
    try {
      writeFileSync(join(root, 'src', 'index.ts'), "export * from './a.ts'\n")
      writeFileSync(join(root, 'src', 'a.ts'), "import 'environment-optional'\nexport {}\n")
      expect((await analyze()).forbidden).toEqual([])
      const first = readFileSync(cacheFile, 'utf8')

      vi.stubEnv('DSH_IMPORT_GRAPH_OPTIONAL_PEERS', 'environment-optional')
      expect((await analyze()).forbidden).toEqual([
        { file: 'src/a.ts', specifier: 'environment-optional', rule: 'host-barrel-optional-peer' },
      ])
      expect(readFileSync(cacheFile, 'utf8')).not.toBe(first)

      writeFileSync(join(root, 'src', 'a.ts'), "export * from './index.ts'\n")
      expect((await analyze()).newRuntimeCycles).toEqual([['src/a.ts', 'src/index.ts']])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('rejects malformed optional-peer environment values', async () => {
    const { root } = fixture()
    try {
      writeFileSync(join(root, 'src', 'index.ts'), 'export {}\n')
      vi.stubEnv('DSH_IMPORT_GRAPH_OPTIONAL_PEERS', 'valid,not valid')
      await expect(analyzeImportGraph({ root, cache: false }))
        .rejects.toThrow('DSH_IMPORT_GRAPH_OPTIONAL_PEERS contains an invalid package name')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('recovers from malformed, truncated and stale-identity cache files', async () => {
    const { root, cacheFile, analyze } = fixture()
    try {
      writeFileSync(join(root, 'src', 'index.ts'), "import './a.ts'\n")
      writeFileSync(join(root, 'src', 'a.ts'), 'export {}\n')
      await analyze()
      const valid = readFileSync(cacheFile, 'utf8')
      const payload = JSON.parse(valid)
      writeFileSync(cacheFile, '{')
      expect((await analyze()).unresolved).toEqual([])
      expect(JSON.parse(readFileSync(cacheFile, 'utf8')).records).toEqual(payload.records)
      writeFileSync(cacheFile, valid.slice(0, valid.length - 5))
      expect((await analyze()).unresolved).toEqual([])
      expect(JSON.parse(readFileSync(cacheFile, 'utf8')).records).toEqual(payload.records)
      payload.identity = 'stale'
      writeFileSync(cacheFile, JSON.stringify(payload))
      expect((await analyze()).unresolved).toEqual([])
      expect(readFileSync(cacheFile, 'utf8')).not.toContain('stale')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('reads cache state with an exact-sized bounded buffer', async () => {
    const { root, cacheFile, analyze } = fixture()
    try {
      writeFileSync(join(root, 'src', 'index.ts'), "import './a.ts'\n")
      writeFileSync(join(root, 'src', 'a.ts'), 'export {}\n')
      await analyze()
      const bytes = readFileSync(cacheFile)
      expect(readImportGraphCache(cacheFile, bytes.length)).toMatchObject({ version: 1 })
      expect(readImportGraphCache(cacheFile, bytes.length - 1)).toBeUndefined()
      const allocate = vi.spyOn(Buffer, 'alloc')
      try {
        expect(readImportGraphCache(cacheFile, 1024 ** 3)).toBeDefined()
        expect(allocate.mock.calls[0][0]).toBe(bytes.length)
        expect(allocate.mock.calls.every(([size]) => size <= bytes.length)).toBe(true)
      } finally {
        allocate.mockRestore()
      }
      writeFileSync(cacheFile, `${JSON.stringify({ padding: 'x'.repeat(4096) })}\n`)
      expect(readImportGraphCache(cacheFile, 1024)).toBeUndefined()
      expect((await analyze()).unresolved).toEqual([])
      expect(readImportGraphCache(cacheFile, bytes.length * 4)).toBeDefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps cache state isolated from the repository cache used by imports:check', async () => {
    const { root, cacheFile } = fixture()
    try {
      expect(cacheFile).not.toBe(IMPORT_GRAPH_CACHE_FILE)
      writeFileSync(join(root, 'src', 'index.ts'), 'export {}\n')
      expect((await analyzeImportGraph({ root, cacheFile })).files).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
 })


function workspaceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'import-workspace-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@dsh-electron/dsh-plugin-multi-root-workspace', scripts: {}, peerDependenciesMeta: {} }))
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - .\n  - packages/*\n')
  copyFileSync('workspace-boundaries.json', join(root, 'workspace-boundaries.json'))
  writeFileSync(join(root, 'workspace-coverage.json'), JSON.stringify({ global: { glob: '{src,packages}/**/*.{ts,tsx}' }, groups: { inherited: { kind: 'threshold', glob: '{src,packages/*/src}/**/*.{ts,tsx}' } }, nonCovered: [] }))
  const cacheFile = join(root, '.engineering', 'import-graph.json')
  const addPackage = (name, subpath, source = 'export {}\n', dependencies = {}) => {
    const short = name.split('/')[1]
    const directory = join(root, 'packages', short)
    mkdirSync(join(directory, 'src'), { recursive: true })
    const exports = Object.fromEntries((subpath === '.' ? ['.'] : ['./ports', './use-cases', './views']).map(key => [key, './lib/' + (key === '.' ? 'index' : key.slice(2)) + '.js']))
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, type: 'module', exports, dependencies }))
    writeFileSync(join(directory, 'src', subpath === '.' ? 'index.ts' : subpath + '.ts'), source)
    return directory
  }
  return { root, cacheFile, addPackage, analyze: async () => await analyzeImportGraph({ root, cacheFile }) }
}

describe('workspace import graph', () => {
  it('resolves bare package exports, type edges, dynamic edges and typeof queries to real files', async () => {
    const { root, addPackage, analyze } = workspaceFixture()
    try {
      addPackage('@dsh-plugin-multi-root-workspace/application', 'ports')
      addPackage('@dsh-plugin-multi-root-workspace/application', 'use-cases')
      addPackage('@dsh-plugin-multi-root-workspace/application', 'views')
      addPackage('@dsh-plugin-multi-root-workspace/domain', '.')
      writeFileSync(join(root, 'src/index.ts'), [
        "import { port } from '@dsh-plugin-multi-root-workspace/application/ports'",
        "import type { Domain } from '@dsh-plugin-multi-root-workspace/domain'",
        "type Query = typeof import('@dsh-plugin-multi-root-workspace/domain')",
        "export const lazy = () => import('@dsh-plugin-multi-root-workspace/application/ports')",
        'export { port, type Domain, type Query, lazy }',
      ].join('\n'))
      const analysis = await analyze()
      expect(analysis.violations).toEqual([])
      expect(analysis.unresolved).toEqual([])
      expect(analysis.files).toBe(5)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects deep imports, reverse dependencies and relative package escapes', async () => {
    for (const [specifier, rule] of [
      ['@dsh-plugin-multi-root-workspace/domain/internal', 'unexported-subpath'],
      ['@dsh-plugin-multi-root-workspace/domain', 'reverse-dependency'],
      ['../../domain/package/src/index.ts', 'package-relative-import'],
    ]) {
      const { root, addPackage, analyze } = workspaceFixture()
      try {
        const directory = addPackage('@dsh-plugin-multi-root-workspace/application', 'ports', rule === 'package-relative-import' ? 'export {}\n' : "import '" + specifier + "'\n")
        const domain = addPackage('@dsh-plugin-multi-root-workspace/domain', '.')
        if (rule !== 'package-relative-import') addPackage('@dsh-plugin-multi-root-workspace/application', 'use-cases')
        if (rule !== 'package-relative-import') addPackage('@dsh-plugin-multi-root-workspace/application', 'views')
        if (rule === 'reverse-dependency') writeFileSync(join(domain, 'src/index.ts'), "import '@dsh-plugin-multi-root-workspace/application/ports'\n")
        if (rule === 'package-relative-import') {
          writeFileSync(join(domain, 'src/index.ts'), "import '../../application/src/ports.ts'\nexport {}\n")
          writeFileSync(join(directory, 'src/ports.ts'), 'export {}\n')
        }
        const analysis = await analyze()
        expect(analysis.violations.map(item => item.rule)).toContain(rule)
        expect(analysis.violations.some(item => item.file.startsWith('packages/'))).toBe(true)
        expect(directory).toContain('packages')
      } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })

  it('deduplicates root production files and excludes package declarations', async () => {
    const root = mkdtempSync(join(tmpdir(), 'import-workspace-dedupe-'))
    try {
      mkdirSync(join(root, 'src'), { recursive: true })
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@dsh-electron/dsh-plugin-multi-root-workspace', scripts: {} }))
      writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - .\n  - packages/*\n')
      writeFileSync(join(root, 'src/index.ts'), 'export {}\n')
      expect((await analyzeImportGraph({ root, cache: false })).files).toBe(1)
      mkdirSync(join(root, 'packages/domain/src'), { recursive: true })
      writeFileSync(join(root, 'packages/domain/package.json'), JSON.stringify({ name: '@dsh-plugin-multi-root-workspace/domain', exports: { '.': './lib/index.js' } }))
      writeFileSync(join(root, 'packages/domain/src/index.ts'), 'export {}\n')
      writeFileSync(join(root, 'packages/domain/src/types.d.ts'), 'export {}\n')
      expect((await analyzeImportGraph({ root, cache: false })).files).toBe(2)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('applies package-relative and direction rules to dynamic relative imports', async () => {
    for (const [specifier, expected] of [
      ['../../domain/src/index.ts', 'package-relative-import'],
      ['../../application/src/ports.ts', 'reverse-dependency'],
    ]) {
      const { root, addPackage, analyze } = workspaceFixture()
      try {
        const application = addPackage('@dsh-plugin-multi-root-workspace/application', 'ports')
        addPackage('@dsh-plugin-multi-root-workspace/application', 'use-cases')
        addPackage('@dsh-plugin-multi-root-workspace/application', 'views')
        const domain = addPackage('@dsh-plugin-multi-root-workspace/domain', '.')
        const from = expected === 'reverse-dependency' ? domain : application
        const sourcePath = expected === 'reverse-dependency' ? 'index.ts' : 'ports.ts'
        writeFileSync(join(from, 'src', sourcePath), `export const load = () => import('${specifier}')\n`)
        const analysis = await analyze()
        expect(analysis.violations.map(item => item.rule)).toContain(expected)
      } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })

  it('rejects package SCCs across type edges', async () => {
    const { root, addPackage, analyze } = workspaceFixture()
    try {
      addPackage('@dsh-plugin-multi-root-workspace/domain', '.', "import type { X } from '@dsh-plugin-multi-root-workspace/application/ports'\nexport type {}\n")
      addPackage('@dsh-plugin-multi-root-workspace/application', 'ports', "import type { X } from '@dsh-plugin-multi-root-workspace/domain'\nexport type {}\n")
      const analysis = await analyze()
      expect(analysis.packageCycles).toHaveLength(1)
      expect(analysis.violations.some(item => item.rule === 'package-cycle')).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects undeclared peers and Node builtins in universal packages', async () => {
    const { root, addPackage, analyze } = workspaceFixture()
    try {
      addPackage('@dsh-plugin-multi-root-workspace/domain', '.', "import 'undeclared-peer'\nimport fs from 'node:fs'\n")
      const analysis = await analyze()
      expect(analysis.violations.map(item => item.rule)).toEqual(expect.arrayContaining(['peer-declaration', 'client-node-builtin']))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('recomputes workspace rules on a parse-cache hit', async () => {
    const { root, addPackage, analyze } = workspaceFixture()
    try {
      addPackage('@dsh-plugin-multi-root-workspace/domain', '.')
      writeFileSync(join(root, 'src/index.ts'), "import '@dsh-plugin-multi-root-workspace/domain'\n")
      await analyze()
      const rules = JSON.parse(readFileSync(join(root, 'workspace-boundaries.json'), 'utf8'))
      rules.packages['@dsh-plugin-multi-root-workspace/application'].allows = ['@dsh-plugin-multi-root-workspace/domain']
      writeFileSync(join(root, 'workspace-boundaries.json'), JSON.stringify(rules))
      const cached = await analyze()
      expect(cached.cache).toMatchObject({ hit: true, parsedFiles: 0, reusedFiles: 2 })
      expect(cached.violations).toEqual([])
      writeFileSync(join(root, 'workspace-boundaries.json'), JSON.stringify(rules))
      expect((await analyze()).cache.hit).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('fails closed when an exported production entry is missing', async () => {
    const { root, addPackage, analyze } = workspaceFixture()
    try {
      const directory = addPackage('@dsh-plugin-multi-root-workspace/domain', '.')
      rmSync(join(directory, 'src/index.ts'))
      const analysis = await analyze()
      expect(analysis.violations.some(item => item.rule === 'workspace-entry')).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('does not let a type-only edge mask a value edge with the same specifier', async () => {
    const { root, addPackage, analyze } = workspaceFixture()
    try {
      addPackage('@dsh-plugin-multi-root-workspace/domain', '.')
      writeFileSync(join(root, 'src/index.ts'), "import type { X } from '@dsh-plugin-multi-root-workspace/domain'\nimport { X } from '@dsh-plugin-multi-root-workspace/domain'\n")
      writeFileSync(join(root, 'src/cycle.ts'), "import './index.ts'\n")
      writeFileSync(join(root, 'src/value-cycle.ts'), "import './type-cycle.ts'\n")
      writeFileSync(join(root, 'src/type-cycle.ts'), "import type { X } from './value-cycle.ts'\nimport './value-cycle.ts'\nexport type { X }\n")
      expect((await analyze()).newRuntimeCycles).toContainEqual(['src/type-cycle.ts', 'src/value-cycle.ts'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
