import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validateWorkspace } from '../scripts/check-workspace.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-workspace-boundary-'))
  cpSync('packages', join(root, 'packages'), {
    recursive: true,
    filter: source => !['lib', 'node_modules', '.DS_Store'].includes(source.split(/[\\/]/u).at(-1)),
  })
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - .\n  - packages/*\nallowBuilds:\n  esbuild: false\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@dsh-electron/dsh-plugin-multi-root-workspace', private: true, scripts: {} }))
  cpSync('workspace-boundaries.json', join(root, 'workspace-boundaries.json'))
  return root
}

function packagePath(root, name) {
  return join(root, 'packages', name, 'package.json')
}

describe('private workspace package boundary', () => {
  it('accepts the frozen scaffold graph', () => {
    const root = fixture()
    try {
      expect(validateWorkspace(root, { requireRootCommands: false })).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a new unregistered package instead of letting it escape validation', () => {
    const root = fixture()
    try {
      mkdirSync(join(root, 'packages', 'rogue'), { recursive: true })
      writeFileSync(packagePath(root, 'rogue'), JSON.stringify({ name: '@dsh-plugin-multi-root-workspace/rogue', private: true }))
      expect(validateWorkspace(root, { requireRootCommands: false })).toContain('packages/ must contain exactly the eight frozen package directories')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a removed package pattern even when other YAML list entries remain', () => {
    const root = fixture()
    try {
      writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - .\nallowBuilds:\n  esbuild: false\nminimumReleaseAgeExclude:\n  - example@1.0.0\n')
      expect(validateWorkspace(root, { requireRootCommands: false })).toContain('pnpm-workspace.yaml must include packages/*')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['widened allows', rule => { rule.allows = ['@dsh-plugin-multi-root-workspace/application'] }, 'frozen allows'],
    ['relaxed environment', rule => { rule.environment = 'browser' }, 'frozen environment'],
    ['escaped production root', rule => { rule.productionRoots = ['../application/src'] }, 'frozen productionRoots'],
    ['unknown boundary field', rule => { rule.extra = true }, 'unknown boundary field'],
    ['unknown package', (rule, rules) => { rules.packages.rogue = structuredClone(rule) }, 'unknown package'],
  ])('rejects %s', (_name, mutate, diagnostic) => {
    const root = fixture()
    try {
      const path = join(root, 'workspace-boundaries.json')
      const rules = JSON.parse(readFileSync(path, 'utf8'))
      mutate(rules.packages['@dsh-plugin-multi-root-workspace/domain'], rules)
      writeFileSync(path, JSON.stringify(rules))
      expect(validateWorkspace(root, { requireRootCommands: false }).join('\n')).toContain(diagnostic)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each(['name', 'exports', 'files', 'main', 'types', 'dsh'])('locks root public %s against HEAD', field => {
    const root = fixture()
    try {
      const baseline = JSON.parse(execFileSync('git', ['show', 'HEAD:package.json'], { encoding: 'utf8' }))
      const path = join(root, 'package.json')
      const manifest = JSON.parse(readFileSync(path, 'utf8'))
      manifest[field] = field === 'name' ? 'renamed' : ['exports', 'files', 'dsh'].includes(field) ? {} : 'changed'
      writeFileSync(path, JSON.stringify(manifest))
      expect(validateWorkspace(root, { requireRootCommands: false, baseline })).toContain(`root public ${field} must match the S6-0 baseline`)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects reverse dependency, extra export and non-private publication', () => {
    const root = fixture()
    try {
      const path = packagePath(root, 'domain')
      const manifest = JSON.parse(readFileSync(path, 'utf8'))
      manifest.private = false
      manifest.dependencies = { '@dsh-plugin-multi-root-workspace/application': 'workspace:*' }
      manifest.exports['./rogue'] = { types: './lib/types/rogue.d.ts', import: './lib/rogue.js' }
      writeFileSync(path, JSON.stringify(manifest))
      const errors = validateWorkspace(root, { requireRootCommands: false })
      expect(errors).toContain('@dsh-plugin-multi-root-workspace/domain: private must be true')
      expect(errors).toContain('@dsh-plugin-multi-root-workspace/domain: dependencies must match the frozen direction using workspace:*')
      expect(errors).toContain('@dsh-plugin-multi-root-workspace/domain: unexpected or missing export subpath')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
