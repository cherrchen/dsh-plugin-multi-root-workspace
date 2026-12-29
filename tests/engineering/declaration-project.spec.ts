import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { emitProject, publishProjects } from '../../scripts/lib/declaration-project.mjs'

it('preserves client precedence, restores missing declarations and drops deleted sources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-declarations-'))
  try {
    const names = ['host', 'client']
    const src = join(root, 'src')
    mkdirSync(src)
    writeFileSync(join(src, 'shared.ts'), "import { value } from 'lane'; export const shared = value\n")
    writeFileSync(join(src, 'extra.ts'), 'export const extra = 42\n')
    for (const name of names) {
      writeFileSync(join(src, name + '.ts'), `export const value = '${name}'\n`)
      writeFileSync(join(root, `tsconfig.${name}.json`), JSON.stringify({
        compilerOptions: {
          incremental: true, declaration: true, emitDeclarationOnly: true,
          rootDir: 'src', types: [], skipLibCheck: true, lib: ['es5'],
          paths: { lane: [`./src/${name}.ts`] },
        },
        include: name === 'host' ? ['src/shared.ts', 'src/extra.ts'] : ['src/shared.ts'],
      }))
    }
    async function build() {
      for (const name of names) {
        await emitProject(root, name, (args: string[]) => {
          execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), ...args], { cwd: root })
          return { code: 0 }
        })
      }
      publishProjects(root, names)
    }
    const types = join(root, 'lib', 'types')
    const shared = join(types, 'shared.d.ts')
    const extra = join(types, 'extra.d.ts')
    const cache = join(root, 'node_modules', '.cache', 'types')
    const client = join(cache, 'emit-client', 'raw', 'shared.d.ts')
    // Original cold layout writes host then client into the same directory.
    for (const name of names) {
      execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'),
        '-p', 'tsconfig.' + name + '.json', '--outDir', types,
        '--tsBuildInfoFile', join(cache, name + '.tsbuildinfo')], { cwd: root })
    }
    const reference = readFileSync(shared, 'utf8')
    await build()
    const cold = readFileSync(shared, 'utf8')
    expect(cold).toBe(reference)
    expect(cold).toContain('"client"')
    const modified = statSync(client).mtimeMs
    rmSync(extra)
    rmSync(join(cache, 'emit-host', 'raw', 'extra.d.ts'))
    await build()
    expect(readFileSync(extra, 'utf8')).toContain('42')
    expect(readFileSync(shared, 'utf8')).toBe(cold)
    expect(statSync(client).mtimeMs).toBe(modified)
    writeFileSync(client, 'damaged')
    rmSync(join(src, 'extra.ts'))
    await build()
    expect(existsSync(extra)).toBe(false)
    expect(readFileSync(shared, 'utf8')).toBe(cold)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30000)

it.each(['graph', 'build info', 'failure'])('recovers from changes to %s with real incremental tsc', async scenario => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-graph-'))
  try {
    const src = join(root, 'src')
    mkdirSync(src)
    const entry = join(src, 'MixedEntry.ts')
    const initial = "export { shared } from './shared'; export const version = 1\n"
    if (scenario === 'graph') {
      mkdirSync(join(src, 'nested', 'child'), { recursive: true })
      writeFileSync(join(src, 'nested', 'child', 'leaf.ts'), 'export const leaf = true')
    }
    writeFileSync(entry, scenario === 'graph' ? initial + "export * from './nested/child/leaf'\n" : initial)
    writeFileSync(join(src, 'shared.ts'), "import { value } from 'lane'; export const shared = value\n")
    for (const name of ['host', 'client']) {
      writeFileSync(join(src, name + '.ts'), `export const value = '${name}'\n`)
      writeFileSync(join(root, `tsconfig.${name}.json`), JSON.stringify({
        compilerOptions: {
          incremental: true, declaration: true, emitDeclarationOnly: true,
          rootDir: 'src', types: [], skipLibCheck: true, lib: ['es5'],
          paths: { lane: [`./src/${name}.ts`] },
        },
        files: [name === 'host' ? 'src/shared.ts' : 'src/MixedEntry.ts'],
      }))
    }
    function emit(name: string) {
      return emitProject(root, name, (args: string[]) => {
        const result = spawnSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), ...args], { cwd: root })
        return { code: result.status }
      })
    }
    const cache = join(root, 'node_modules', '.cache', 'types', 'emit-client')
    const info = join(cache, 'project.tsbuildinfo')
    const raw = join(cache, 'raw')
    expect((await emit('client')).code).toBe(0)
    if (scenario === 'graph') {
      expect(existsSync(join(raw, 'nested', 'child', 'leaf.d.ts'))).toBe(true)
      expect((await emit('host')).code).toBe(0)
      writeFileSync(entry, 'export const version = 2\n')
      expect((await emit('client')).code).toBe(0)
      publishProjects(root, ['host', 'client'])
      const types = join(root, 'lib', 'types')
      expect.soft(readFileSync(join(types, 'shared.d.ts'), 'utf8')).toContain('"host"')
      expect(existsSync(join(types, 'client.d.ts'))).toBe(false)
      expect(readdirSync(raw, { recursive: true })).toEqual(['MixedEntry.d.ts'])
      expect(readdirSync(types, { recursive: true }).sort()).toEqual(['MixedEntry.d.ts', 'host.d.ts', 'shared.d.ts'])
    } else {
      const original = readFileSync(info)
      if (scenario === 'failure') {
        writeFileSync(entry, 'export const version: number = "invalid"\n')
        expect((await emit('client')).code).toBeGreaterThan(0)
        expect(existsSync(join(cache, 'complete'))).toBe(false)
      } else {
        writeFileSync(entry, initial.replace('1', '2'))
        expect((await emit('client')).code).toBe(0)
        writeFileSync(info, original)
      }
      writeFileSync(entry, initial)
      expect((await emit('client')).code).toBe(0)
      expect(readFileSync(join(raw, 'MixedEntry.d.ts'), 'utf8')).toContain('version = 1')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30000)

it('matches cold paths and bytes across file and parent case changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-case-'))
  try {
    const folder = join(root, 'src', 'Mixed')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'Foo.ts'), 'export const value = 1\n')
    writeFileSync(join(root, 'tsconfig.client.json'), JSON.stringify({
      compilerOptions: {
        incremental: true, declaration: true, emitDeclarationOnly: true,
        rootDir: 'src', types: [], skipLibCheck: true, lib: ['es5'],
      },
      include: ['src/**/*.ts'],
    }))
    const raw = join(root, 'node_modules', '.cache', 'types', 'emit-client', 'raw')
    function snapshot(dir: string) {
      return readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.d.ts')).sort().map(file => [file, readFileSync(join(dir, file))])
    }
    function compile(args: string[]) {
      execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), ...args], { cwd: root })
      return { code: 0 }
    }
    async function compare(label: string) {
      await emitProject(root, 'client', compile)
      publishProjects(root, ['client'])
      compile(['-p', 'tsconfig.client.json', '--outDir', label, '--tsBuildInfoFile', label + '.tsbuildinfo'])
      const cold = snapshot(join(root, label))
      expect(cold).toHaveLength(1)
      expect(snapshot(raw)).toEqual(cold)
      expect(snapshot(join(root, 'lib', 'types'))).toEqual(cold)
    }
    await compare('initial')
    const original = join(raw, 'Mixed', 'Foo.d.ts')
    const modified = statSync(original).mtimeMs
    await compare('warm')
    expect(statSync(original).mtimeMs).toBe(modified)
    renameSync(join(folder, 'Foo.ts'), join(folder, 'FOO.ts'))
    await compare('file')
    renameSync(folder, join(root, 'src', 'MIXED'))
    await compare('parent')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30000)
