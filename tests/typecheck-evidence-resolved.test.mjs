import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { ensureNoEmitEvidence, fingerprint } from '../scripts/lib/typecheck-evidence.mjs'

const roots = []
function fixture() {
  const created = mkdtempSync(join(tmpdir(), 'typecheck-resolved-'))
  const root = realpathSync(created)
  roots.push(root, created)
  writeFileSync(join(root, 'package.json'), '{}')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'index.ts'), 'export const answer = 42\n')
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, noEmit: true }, include: ['src/**/*.ts'],
  }))
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('evidence always runs typecheck instead of reusing stale diagnostics', async () => {
  const root = fixture()
  let calls = 0
  const runner = async () => {
    calls += 1
    return { code: 0 }
  }
  assert.equal((await ensureNoEmitEvidence({ repoRoot: root, configPath: 'tsconfig.json', runner })).reused, false)
  writeFileSync(join(root, 'src', 'index.ts'), 'export const answer = 43\n')
  assert.equal((await ensureNoEmitEvidence({ repoRoot: root, configPath: 'tsconfig.json', runner })).reused, false)
  assert.equal(calls, 2)
})

test('fingerprint includes referenced declaration inputs', () => {
  const root = fixture()
  writeFileSync(join(root, 'ref.d.ts'), 'declare const referenced: 1\n')
  writeFileSync(join(root, 'src', 'index.ts'), '/// <reference path="../ref.d.ts" />\nexport const answer = referenced\n')
  const first = fingerprint(root, 'tsconfig.json', false)
  writeFileSync(join(root, 'ref.d.ts'), 'declare const referenced: 2\n')
  assert.notEqual(fingerprint(root, 'tsconfig.json', false), first)
})

test('fingerprint includes project reference configs and declaration inputs', () => {
  const root = fixture()
  mkdirSync(join(root, 'ref', 'types'), { recursive: true })
  writeFileSync(join(root, 'ref', 'types', 'index.d.ts'), 'export declare const value: 1\n')
  writeFileSync(join(root, 'ref', 'tsconfig.json'), JSON.stringify({
    compilerOptions: { composite: true, declaration: true, outDir: 'types' },
    files: ['types/index.d.ts'],
  }))
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, noEmit: true },
    files: ['src/index.ts'], references: [{ path: './ref' }],
  }))
  writeFileSync(join(root, 'src', 'index.ts'), "import { value } from '../ref/types/index'\nexport const answer = value\n")
  const first = fingerprint(root, 'tsconfig.json', false)
  writeFileSync(join(root, 'ref', 'tsconfig.json'), JSON.stringify({
    compilerOptions: { composite: true, declaration: true, outDir: 'types', stripInternal: true },
    files: ['types/index.d.ts'],
  }))
  const config = fingerprint(root, 'tsconfig.json', false)
  assert.notEqual(config, first)
  writeFileSync(join(root, 'ref', 'types', 'index.d.ts'), 'export declare const value: 2\n')
  assert.notEqual(fingerprint(root, 'tsconfig.json', false), config)
})
