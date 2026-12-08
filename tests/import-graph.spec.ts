/**
 * The source import graph is a contract surface: the dependency reference
 * claims no NEW runtime cycle, no unresolved relative import, no static SSH
 * import in a host entry, and no optional peer leaking into the host barrel.
 * These assertions make that claim executable instead of review-only.
 *
 * @module tests/import-graph.spec
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyzeImportGraph, cycles, KNOWN_RUNTIME_CYCLES, OPTIONAL_PEERS, parseImports } from '../scripts/check-import-graph.mjs'

describe('source import graph', () => {
  it('derives the optional-peer set from the manifest, including services and native peers', () => {
    for (const name of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-permission-presets', '@deepseek-ai/dsh-session-query', 'koffi']) {
      expect(OPTIONAL_PEERS.has(name)).toBe(true)
    }
  })

  it('resolves every relative import and reports only the recorded runtime cycles', () => {
    const analysis = analyzeImportGraph()
    expect(analysis.unresolved).toEqual([])
    expect(analysis.newRuntimeCycles).toEqual([])
    expect(analysis.forbidden).toEqual([])
    expect(analysis.runtimeCycles).toEqual(
      [...KNOWN_RUNTIME_CYCLES].map(cycle => [...cycle].sort()).sort((a, b) => a.join('|').localeCompare(b.join('|'))),
    )
  })

  it('treats type-only and type-query imports as non-runtime edges', () => {
    const parsed = parseImports(`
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

  it('reports an unresolved dynamic relative import', () => {
    const root = mkdtempSync(join(tmpdir(), 'import-graph-'))
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'index.ts'), "export const load = () => import('./missing.ts')\n")
      expect(analyzeImportGraph({ root }).unresolved).toEqual([
        { file: 'src/index.ts', specifier: './missing.ts', kind: 'dynamic' },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects an optional peer subpath in the host barrel', () => {
    const root = mkdtempSync(join(tmpdir(), 'import-graph-'))
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'index.ts'), "import '@deepseek-ai/dsh-llm/public'\n")
      expect(analyzeImportGraph({ root }).forbidden).toEqual([
        { file: 'src/index.ts', specifier: '@deepseek-ai/dsh-llm/public', rule: 'host-barrel-optional-peer' },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bare Node builtin imported by the browser entry', () => {
    const root = mkdtempSync(join(tmpdir(), 'import-graph-'))
    try {
      mkdirSync(join(root, 'src', 'client'), { recursive: true })
      writeFileSync(join(root, 'src', 'index.ts'), 'export {}\n')
      writeFileSync(join(root, 'src', 'client', 'index.ts'), "import fs from 'fs'\nexport { fs }\n")
      expect(analyzeImportGraph({ root }).forbidden).toEqual([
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
})
