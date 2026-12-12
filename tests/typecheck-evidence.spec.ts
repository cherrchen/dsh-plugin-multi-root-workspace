import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureNoEmitEvidence, fingerprint } from '../scripts/lib/typecheck-evidence.mjs'

const roots: string[] = []
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'typecheck-evidence-'))
  roots.push(root)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }))
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ extends: './tsconfig.base.json', include: ['src/**/*.ts'] }))
  writeFileSync(join(root, 'src', 'index.ts'), 'export const answer = 42\n')
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function runnerWithResult(code = 0) {
  const calls: string[][] = []
  const runner = async (_command: string, args: string[], options: { onSpawn?: (child: unknown) => void }) => {
    calls.push(args)
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    options.onSpawn?.({ stdout, stderr })
    stdout.end('checked')
    return { code }
  }
  return { runner, calls }
}

describe('typecheck evidence', () => {
  it('always runs the compiler and invalidates source or config changes', async () => {
    const root = fixture()
    const { runner, calls } = runnerWithResult()
    const first = await ensureNoEmitEvidence({ repoRoot: root, configPath: 'tsconfig.json', runner })
    const second = await ensureNoEmitEvidence({ repoRoot: root, configPath: 'tsconfig.json', runner })
    expect(first.reused).toBe(false)
    expect(second.reused).toBe(false)
    expect(second.output).toBe('checked')
    expect(calls).toHaveLength(2)

    writeFileSync(join(root, 'src', 'index.ts'), 'export const answer = 43\n')
    const sourceKey = fingerprint(root, 'tsconfig.json', false)
    expect(sourceKey).not.toBe(first.key)
    expect((await ensureNoEmitEvidence({ repoRoot: root, configPath: 'tsconfig.json', runner })).reused).toBe(false)

    writeFileSync(join(root, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { strict: true, noUnusedLocals: true, noEmit: true } }))
    expect(fingerprint(root, 'tsconfig.json', false)).not.toBe(sourceKey)
    expect((await ensureNoEmitEvidence({ repoRoot: root, configPath: 'tsconfig.json', runner })).reused).toBe(false)
    expect(calls).toHaveLength(4)
  })

  it('does not share evidence across different projects or compiler versions', () => {
    const root = fixture()
    const original = fingerprint(root, 'tsconfig.json', false)
    writeFileSync(join(root, 'tsconfig.other.json'), JSON.stringify({ compilerOptions: { strict: true }, include: ['src/**/*.ts'] }))
    expect(fingerprint(root, 'tsconfig.other.json', false)).not.toBe(original)
    mkdirSync(join(root, 'node_modules', 'typescript'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ version: '0.0.0-test' }))
    expect(fingerprint(root, 'tsconfig.json', false)).not.toBe(original)
  })

  it('does not share the declaration lane with a typecheck-only obligation', () => {
    const root = fixture()
    expect(fingerprint(root, 'tsconfig.json', true)).not.toBe(fingerprint(root, 'tsconfig.json', false))
    expect(fingerprint(root, 'tsconfig.json', false)).toBe(fingerprint(root, 'tsconfig.json', false))
  })

  it('removes stale evidence and reports failed compiler runs', async () => {
    const root = fixture()
    const { runner } = runnerWithResult()
    const key = fingerprint(root, 'tsconfig.json', false)
    const directory = join(root, 'node_modules', '.cache', 'types', 'evidence')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, `${key}.tsbuildinfo`), 'cache')
    writeFileSync(join(directory, `${key}.json`), JSON.stringify({ key, code: 0, output: '', cache: 'wrong' }))
    const failed = runnerWithResult(1)
    const failure = await ensureNoEmitEvidence({ repoRoot: root, configPath: 'tsconfig.json', runner: failed.runner })
    expect(failure.reused).toBe(false)
    expect(failure.code).toBe(1)
    expect(existsSync(join(directory, `${key}.json`))).toBe(false)
    expect(existsSync(join(directory, `${key}.tsbuildinfo`))).toBe(false)
    expect(failed.calls).toHaveLength(1)
    const success = await ensureNoEmitEvidence({ repoRoot: root, configPath: 'tsconfig.json', runner })
    expect(success.code).toBe(0)
    expect(success.reused).toBe(false)
    expect(existsSync(join(directory, `${key}.json`))).toBe(false)
  })
})
