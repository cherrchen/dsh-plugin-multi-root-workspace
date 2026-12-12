/**
 * The source import graph is a contract surface: the dependency reference
 * claims no NEW runtime cycle, no unresolved relative import, no static SSH
 * import in a host entry, and no optional peer leaking into the host barrel.
 * These assertions make that claim executable instead of review-only.
 *
 * @module tests/import-graph.spec
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { analyzeImportGraph, cycles, IMPORT_GRAPH_CACHE_FILE, KNOWN_RUNTIME_CYCLES, OPTIONAL_PEERS, parseImports } from '../scripts/check-import-graph.mjs'
import { readImportGraphCache, validImportGraphCache } from '../scripts/lib/import-graph-cache.mjs'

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
