import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { findLatestDualArtifacts } from '../../scripts/lib/artifact-parity.mjs'
import { computeMetafileDigest } from '../../scripts/lib/build-metafile.mjs'
import { launcher, manageInstalledProfile } from '../../scripts/lib/managed-installation.mjs'
import { openTarGz } from '../../scripts/lib/tar.mjs'
import {
  ALIAS_PACKAGE_NAME, SCOPED_PACKAGE_NAME,
  analyzeExecutableSource, auditBuildMetafiles, auditPackedIsolation,
} from '../../scripts/lib/production-isolation.mjs'

const REPO_ROOT = process.cwd()
const roots: string[] = []

function scratchRoot(prefix: string): string {
  const root = join(REPO_ROOT, '.engineering', 'tmp', `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(root, { recursive: true })
  roots.push(root)
  return root
}

afterEach(() => {
  if (process.env.DSH_ENGINEERING_KEEP === '1') return
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tarHeader(name: string, size: number, type: string, mode: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8')
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(32, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

interface TarFixtureEntry {
  name: string
  content?: Buffer | string
  type?: string
  mode?: number
}

function writeTarGz(file: string, entries: TarFixtureEntry[]): void {
  mkdirSync(dirname(file), { recursive: true })
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const content = entry.content === undefined ? Buffer.alloc(0) : Buffer.from(entry.content)
    chunks.push(tarHeader(entry.name, content.length, entry.type ?? '0', entry.mode ?? 0o644))
    if (content.length > 0) chunks.push(content)
    const padding = (512 - (content.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  writeFileSync(file, gzipSync(Buffer.concat(chunks)))
}

const DEFAULT_EXPORTS = {
  '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
  './compat': { types: './lib/types/compat.d.ts', default: './lib/compat.js' },
}

function fixtureFiles({
  name = SCOPED_PACKAGE_NAME,
  exports = DEFAULT_EXPORTS,
  lib = {},
  extra = {},
}: {
  name?: string
  exports?: unknown
  lib?: Record<string, string>
  extra?: Record<string, string | Buffer>
} = {}): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  const library: Record<string, string> = {
    'lib/index.js': 'export const root = 1\n',
    'lib/compat.js': 'export const compat = 1\n',
    ...lib,
  }
  for (const [path, content] of Object.entries(library)) files.set(path, Buffer.from(content))
  files.set('lib/types/index.d.ts', Buffer.from('export declare const root: number\n'))
  files.set('lib/types/compat.d.ts', Buffer.from('export declare const compat: number\n'))
  files.set('package.json', Buffer.from(`${JSON.stringify({
    name,
    version: '0.1.0',
    type: 'module',
    exports,
    peerDependencies: {
      '@deepseek-ai/dsh-optional': '*',
      '@deepseek-ai/dsh-ssh': '*',
    },
    peerDependenciesMeta: {
      '@deepseek-ai/dsh-optional': { optional: true },
      '@deepseek-ai/dsh-ssh': { optional: true },
    },
  }, null, 2)}\n`))
  files.set('cordis.patch.yml', Buffer.from(
    `- insert:\n    - id: root\n      name: '${name}'\n    - id: compat\n      name: '${name}/compat'\n`,
  ))
  for (const [path, content] of Object.entries(extra)) {
    files.set(path, Buffer.isBuffer(content) ? content : Buffer.from(content))
  }
  return files
}

function writeFixtureTarball(root: string, files: Map<string, Buffer>, file = 'fixture.tgz'): string {
  const tarball = join(root, file)
  writeTarGz(tarball, [...files.entries()].map(([path, content]) => ({
    name: `package/${path}`, content, mode: 0o644,
  })))
  return tarball
}

function auditFixture(root: string, files: Map<string, Buffer>, file = 'fixture.tgz') {
  return auditPackedIsolation({
    tarball: writeFixtureTarball(root, files, file),
    packageName: SCOPED_PACKAGE_NAME,
    root,
  })
}

describe('executable AST environment scan', () => {
  it('accepts allowlisted process.env reads including alias and destructuring forms', () => {
    const result = analyzeExecutableSource([
      'const env = process.env',
      'export const a = process.env.DSH_HOME',
      'export const b = env.HOME',
      'export const c = env["PATH"]',
      'export const d = import.meta.env.NODE_ENV',
      'const { TEMP, TMP: tmp } = process.env',
      'export { tmp }',
    ].join('\n'), { file: 'lib/env.js' })
    expect(result.failures).toEqual([])
    expect(result.envNames).toEqual(['DSH_HOME', 'HOME', 'NODE_ENV', 'PATH', 'TEMP', 'TMP'])
  })

  it('rejects unknown, forbidden-looking and computed environment reads', () => {
    const unknown = analyzeExecutableSource('export const value = process.env.UNKNOWN_SETTING\n', { file: 'lib/env.js' })
    expect(unknown.failures).toContain('lib/env.js:1: unknown environment access UNKNOWN_SETTING is not allowed')

    const forbidden = analyzeExecutableSource('export const value = process.env.DSH_TEST_HOOK\n', { file: 'lib/env.js' })
    expect(forbidden.failures.join('\n')).toMatch(/forbidden environment switch DSH_TEST_HOOK/u)

    const computed = analyzeExecutableSource('export const value = process.env[process.argv[2]]\n', { file: 'lib/env.js' })
    expect(computed.failures.join('\n')).toMatch(/non-literal environment read/u)
  })
})

describe('executable AST hidden hook and dynamic evaluation scan', () => {
  it('rejects hidden hook identifiers, strings and property keys but ignores comments', () => {
    const commentOnly = analyzeExecutableSource('// testHook takeoverBarrier skipAuth\nexport const ok = 1\n', { file: 'lib/comments.js' })
    expect(commentOnly.failures).toEqual([])

    const identifiers = analyzeExecutableSource('export function testHook() { return true }\n', { file: 'lib/hook.js' })
    expect(identifiers.failures.join('\n')).toMatch(/hidden test-hook identifier/u)

    const strings = analyzeExecutableSource('export const labels = ["takeoverBarrier"]\n', { file: 'lib/hook.js' })
    expect(strings.failures.join('\n')).toMatch(/hidden takeover-barrier string/u)

    const keys = analyzeExecutableSource('export const flags = { skipAuth: true }\n', { file: 'lib/hook.js' })
    expect(keys.failures.join('\n')).toMatch(/hidden authorization-bypass/u)
  })

  it('rejects non-literal import/require and non-empty eval/new Function, allowing only empty probe', () => {
    const result = analyzeExecutableSource([
      'export async function load(name) { return import(name) }',
      'export function loadRequire(name) { return require(name) }',
      'export function evaluate() { return eval("1") }',
      'export function construct() { return new Function("return 1") }',
    ].join('\n'), { file: 'lib/dynamic.js' })
    expect(result.failures).toEqual(expect.arrayContaining([
      'lib/dynamic.js:1: non-literal dynamic import(name) is not an approved target',
      'lib/dynamic.js:2: non-literal require(name) is not an approved target',
      'lib/dynamic.js:3: dynamic evaluation eval("1") is not allowed',
      'lib/dynamic.js:4: dynamic evaluation new Function("return 1") is not allowed',
    ]))

    const probe = analyzeExecutableSource('export const probe = new Function("")\n', { file: 'lib/probe.js' })
    expect(probe.failures).toEqual([])
    expect(probe.evaluations[0]).toMatchObject({ kind: 'new Function', approved: true, reason: 'empty-capability-probe' })
  })
})

describe('packed isolation audit', () => {
  it('accepts a clean packed fixture and reports env, conditions and chunk reachability', async () => {
    const root = scratchRoot('iso-clean')
    const files = fixtureFiles({
      lib: {
        'lib/index.js': [
          'export const home = process.env.DSH_HOME ?? process.env.HOME',
          'const alias = process.env',
          'export const path = alias.PATH',
          '// testHook takeoverBarrier in a comment stays inert',
          'export const compatible = 1',
        ].join('\n'),
      },
    })
    const result = await auditFixture(root, files)
    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(result.packageName).toBe(SCOPED_PACKAGE_NAME)
    expect(result.version).toBe('0.1.0')
    expect(result.envNames).toEqual(['DSH_HOME', 'HOME', 'PATH'])
    expect(result.chunks.reachable).toEqual(['lib/compat.js', 'lib/index.js'])
    expect(result.chunks.unreachable).toEqual([])
    expect(result.testModules).toEqual([])
    expect(result.conditions['./compat']).toEqual({ types: './lib/types/compat.d.ts', default: './lib/compat.js' })
  })

  it('rejects unknown environment names in packed executable code', async () => {
    const root = scratchRoot('iso-env')
    const result = await auditFixture(root, fixtureFiles({
      lib: { 'lib/index.js': 'export const mode = process.env.DSH_UNKNOWN_FEATURE\n' },
    }))
    expect(result.ok).toBe(false)
    expect(result.envNames).toEqual(['DSH_UNKNOWN_FEATURE'])
    expect(result.failures.join('\n')).toMatch(/lib\/index\.js:1: unknown environment access DSH_UNKNOWN_FEATURE/u)
  })

  it('rejects hidden hook identifiers and strings in packed code', async () => {
    const root = scratchRoot('iso-hook')
    const result = await auditFixture(root, fixtureFiles({
      lib: { 'lib/index.js': 'export const testHook = () => true\nexport const label = "takeoverBarrier"\n' },
    }))
    expect(result.ok).toBe(false)
    expect(result.failures.join('\n')).toMatch(/hidden test-hook identifier/u)
    expect(result.failures.join('\n')).toMatch(/hidden takeover-barrier string/u)
  })

  it('rejects sourcemaps and an unexported executable test file', async () => {
    const root = scratchRoot('iso-testfile')
    const result = await auditFixture(root, fixtureFiles({
      extra: {
        'lib/test-hook.js': 'export const hook = 1\n',
        'lib/index.js.map': '{"version":3}\n',
      },
    }))
    expect(result.ok).toBe(false)
    expect(result.testModules).toContain('lib/test-hook.js')
    expect(result.chunks.unreachable).toContain('lib/test-hook.js')
    expect(result.failures.join('\n')).toMatch(/test-only file "test-hook\.js"/u)
    expect(result.failures.join('\n')).toMatch(/sourcemap files are not allowed/u)
  })

  it('rejects an export condition that points at a hidden test hook', async () => {
    const root = scratchRoot('iso-hidden-export')
    const result = await auditFixture(root, fixtureFiles({
      exports: {
        '.': DEFAULT_EXPORTS['.'],
        './compat': {
          types: './lib/types/compat.d.ts',
          import: './lib/test-hook.js',
          default: './lib/compat.js',
        },
      },
      extra: {
        'lib/test-hook.js': 'export const testHook = () => true\n',
      },
    }))
    expect(result.ok).toBe(false)
    expect(result.testModules).toContain('lib/test-hook.js')
    expect(result.failures.join('\n')).toMatch(/test-only file "test-hook\.js"/u)
    expect(result.failures.join('\n')).toMatch(/hidden test-hook identifier/u)
  })

  it('rejects an unreachable executable chunk that is not exported or referenced', async () => {
    const root = scratchRoot('iso-unreachable')
    const result = await auditFixture(root, fixtureFiles({
      extra: { 'lib/extra.js': 'export const extra = 1\n' },
    }))
    expect(result.ok).toBe(false)
    expect(result.chunks.unreachable).toEqual(['lib/extra.js'])
    expect(result.failures.join('\n')).toMatch(/unreferenced executable chunk lib\/extra\.js/u)
  })

  it('rejects hidden hook strings in packed JSON data and scans standalone scripts', async () => {
    const root = scratchRoot('iso-data')
    const result = await auditFixture(root, fixtureFiles({
      lib: { 'lib/payload.json': JSON.stringify({ nested: { note: 'hidden testHook marker' } }) },
    }), 'data.tgz')
    expect(result.ok).toBe(false)
    expect(result.failures.join('\n')).toMatch(/hidden test-hook packed-data string/u)

    const scripts = await auditFixture(root, fixtureFiles({
      extra: { 'scripts/helper.mjs': 'export const value = process.env.UNKNOWN_PACKED_SWITCH\n' },
    }), 'scripts.tgz')
    expect(scripts.ok).toBe(false)
    expect(scripts.failures.join('\n')).toMatch(/scripts\/helper\.mjs:1: unknown environment access UNKNOWN_PACKED_SWITCH/u)
  })

  it('rejects static optional peer and SSH imports', async () => {
    const root = scratchRoot('iso-static')
    const optional = await auditFixture(root, fixtureFiles({
      lib: { 'lib/index.js': "import { thing } from '@deepseek-ai/dsh-optional'\nexport const value = thing\n" },
    }), 'optional.tgz')
    expect(optional.ok).toBe(false)
    expect(optional.failures.join('\n')).toMatch(/static import of optional peer @deepseek-ai\/dsh-optional/u)

    const ssh = await auditFixture(root, fixtureFiles({
      lib: { 'lib/index.js': "import { SshConnection } from '@deepseek-ai/dsh-ssh'\nexport const value = SshConnection\n" },
    }), 'ssh.tgz')
    expect(ssh.ok).toBe(false)
    expect(ssh.failures.join('\n')).toMatch(/static import of SSH package @deepseek-ai\/dsh-ssh/u)
  })

  it('rejects non-literal dynamic imports and non-empty dynamic evaluation in packed code', async () => {
    const root = scratchRoot('iso-dynamic')
    const result = await auditFixture(root, fixtureFiles({
      lib: {
        'lib/index.js': [
          'export async function load(target) { return import(target) }',
          'export function construct() { return new Function("return 1") }',
        ].join('\n'),
      },
    }))
    expect(result.ok).toBe(false)
    expect(result.dynamicImports.some(item => item.approved === false && item.expression === 'target')).toBe(true)
    expect(result.failures.join('\n')).toMatch(/lib\/index\.js:1: non-literal dynamic import\(target\)/u)
    expect(result.failures.join('\n')).toMatch(/lib\/index\.js:2: dynamic evaluation new Function/u)
  })

  it('rejects conditional export missing targets, unknown hidden conditions and non-relative targets', async () => {
    const root = scratchRoot('iso-exports')
    const missing = await auditFixture(root, fixtureFiles({
      exports: {
        '.': DEFAULT_EXPORTS['.'],
        './compat': { types: './lib/types/compat.d.ts', import: './lib/missing.js', default: './lib/compat.js' },
      },
    }), 'missing.tgz')
    expect(missing.ok).toBe(false)
    expect(missing.failures.join('\n')).toMatch(/target "\.\/lib\/missing\.js" is not in the tarball/u)
    expect(missing.conditions['./compat']).toEqual({
      types: './lib/types/compat.d.ts', import: './lib/missing.js', default: './lib/compat.js',
    })

    const hidden = await auditFixture(root, fixtureFiles({
      exports: {
        '.': DEFAULT_EXPORTS['.'],
        './compat': { types: './lib/types/compat.d.ts', default: './lib/compat.js', hidden: './lib/compat.js' },
      },
    }), 'hidden.tgz')
    expect(hidden.ok).toBe(false)
    expect(hidden.failures.join('\n')).toMatch(/unknown condition "hidden" \(condition drift\)/u)

    const nonRelative = await auditFixture(root, fixtureFiles({
      exports: { '.': 'lib/index.js' },
    }), 'nonrelative.tgz')
    expect(nonRelative.ok).toBe(false)
    expect(nonRelative.failures.join('\n')).toMatch(/must be relative/u)

    const typesOnly = await auditFixture(root, fixtureFiles({
      exports: { './compat': { types: './lib/types/compat.d.ts' } },
    }), 'typesonly.tgz')
    expect(typesOnly.ok).toBe(false)
    expect(typesOnly.failures.join('\n')).toMatch(/no runtime export condition/u)
  })
})

interface MetaModule {
  id: string
  chunk: string
  renderedLength: number
  moduleType: string
}

interface MetaChunk {
  type: string
  isEntry: boolean
  isDynamicEntry: boolean
  facadeModuleId: string | null
  imports: string[]
  dynamicImports: string[]
  moduleIds: string[]
  exports: string[]
}

interface MetaPayload {
  entries: Record<string, {
    file: string
    modules: string[]
    imports: string[]
    dynamicImports: string[]
    exports: string[]
  }>
  chunks: Record<string, MetaChunk>
  modules: MetaModule[]
  externalImports: Array<{ from: string; specifier: string; type: 'static' | 'dynamic' }>
}

function baseMetafiles(): Record<'host' | 'wsl-bridge' | 'client', MetaPayload> {
  const single = (file: string, facade: string, entryName: string): MetaPayload => ({
    entries: {
      [entryName]: { file, modules: [facade], imports: [], dynamicImports: [], exports: ['default'] },
    },
    chunks: {
      [file]: {
        type: 'chunk',
        isEntry: true,
        isDynamicEntry: false,
        facadeModuleId: facade,
        imports: [],
        dynamicImports: [],
        moduleIds: [facade],
        exports: ['default'],
      },
    },
    modules: [{ id: facade, chunk: file, renderedLength: 12, moduleType: 'js' }],
    externalImports: [],
  })
  return {
    host: single('lib/index.js', 'src/index.ts', 'index'),
    'wsl-bridge': single('lib/wsl-bridge.js', 'src/remote/initiator/wsl-bridge-entry.ts', 'wsl-bridge'),
    client: single('lib/client.js', 'src/client/index.ts', 'client'),
  }
}

function writeMetaFixture(
  root: string,
  mutate: Partial<Record<'host' | 'wsl-bridge' | 'client', (payload: MetaPayload) => MetaPayload>> = {},
): string {
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: SCOPED_PACKAGE_NAME,
    version: '0.1.0',
    exports: DEFAULT_EXPORTS,
  }, null, 2)}\n`)
  for (const file of ['lib/index.js', 'lib/wsl-bridge.js', 'lib/client.js']) {
    writeFileSync(join(root, file), 'export default 1\n')
  }
  const metafileRoot = join(root, '.engineering', 'metafile')
  mkdirSync(metafileRoot, { recursive: true })
  const payloads = baseMetafiles()
  for (const face of ['host', 'wsl-bridge', 'client'] as const) {
    let payload = payloads[face]
    if (mutate[face] !== undefined) payload = mutate[face](payload)
    const document = { schema: 1, face, ...payload }
    const withDigest = { ...document, digest: computeMetafileDigest(document) }
    writeFileSync(join(metafileRoot, `${face}.json`), `${JSON.stringify(withDigest, null, 2)}\n`)
  }
  return metafileRoot
}

describe('private managed entry', () => {
  const implementation = 'lib/launcher-body.js'
  const modules = ['src/production/launcher.ts', 'src/production/installer.ts', 'src/production/installation-console.ts',
    'src/production/managed-boot.ts']
  const names = ['inspectHostProgram', 'verifyInstalledModes', 'installProfile', 'openInstalledSupervisor',
    'serveInheritedHost', 'serveInstalledHost', 'confirmInstalledMigration', 'runInstallationConsole']
  const named = names.join(', ')
  function media() {
    const files = fixtureFiles({
      exports: { '.': './lib/index.js' },
      lib: {
        'lib/index.js': "import './client.js'",
        'lib/client.js': 'export default 1',
        'lib/wsl-bridge.js': 'export default 1',
        [launcher]: `import { ${named} } from './launcher-body.js'; export { ${named} }`,
        [implementation]: names.map(name => `export function ${name}() { throw new Error('refused by ${name}') }`).join('\n'),
      },
      extra: { 'cordis.patch.yml': `- insert:\n    - id: root\n      name: '${SCOPED_PACKAGE_NAME}'\n` },
    })
    files.delete('lib/compat.js')
    return files
  }

  function managedHost(payload: MetaPayload) {
    const entry = { file: launcher, modules: [], imports: [implementation], dynamicImports: [], exports: names }
    payload.entries['authority-launcher'] = entry
    payload.chunks[launcher] = { type: 'chunk', isEntry: true, isDynamicEntry: false, facadeModuleId: modules[0]!,
      imports: entry.imports, dynamicImports: [], moduleIds: [], exports: names }
    payload.chunks[implementation] = { type: 'chunk', isEntry: false, isDynamicEntry: false, facadeModuleId: null,
      imports: [], dynamicImports: [], moduleIds: modules, exports: names }
    payload.modules.push(...modules.map(id => ({ id, chunk: implementation, renderedLength: 32, moduleType: 'js' })))
    return payload
  }

  it('attributes the exact private entry called by the installation verifier and observes its rejection', async () => {
    expect(launcher).toBe('lib/authority-launcher.js')
    const root = realpathSync.native(scratchRoot('iso-managed'))
    const tarball = writeFixtureTarball(root, media())
    const metafileRoot = writeMetaFixture(root, { host: managedHost })
    const result = await auditPackedIsolation({ root, tarball, metafileRoot })
    expect(result.failures).toEqual([])
    expect(result.chunks.reachable).toContain(launcher)
    await (await openTarGz(tarball)).extractTo(root)
    const artifact = createHash('sha256').update(readFileSync(tarball)).digest('hex')
    const inspect = () => ({ tarball, directory: join(root, 'package'), artifact, install: artifact, program: artifact,
      overlayDigest: artifact, exclusion: artifact, coreDigest: artifact, evidencePin: { packageName: SCOPED_PACKAGE_NAME, version: '0.1.0' } })
    const budget = { signal: AbortSignal.timeout(3000), deadlineMonoMs: performance.now() + 3000 }
    await expect(manageInstalledProfile({ inspect }, { kind: 'open' }, budget)).rejects.toThrow('refused by inspectHostProgram')
  })

  it.each(['missing', 'tampered', 'renamed', 'wrong-source', 'empty-body', 'empty-console', 'disconnected', 'unbound', 'api-drift', 'public',
    'empty-boot', 'runtime-import', 'hidden-hook'] as const)('rejects %s launcher evidence', async fault => {
    const root = scratchRoot('iso-managed-fault')
    const files = media()
    const metafileRoot = writeMetaFixture(root, {
      host: payload => {
        managedHost(payload)
        if (fault === 'renamed') payload.entries['authority-launcher']!.file = 'lib/other.js'
        if (fault === 'wrong-source') payload.chunks[launcher]!.facadeModuleId = 'src/other.ts'
        if (fault === 'empty-body') payload.modules.find(row => row.id === 'src/production/installer.ts')!.renderedLength = 0
        if (fault === 'empty-console') payload.modules.find(row => row.id === 'src/production/installation-console.ts')!.renderedLength = 0
        if (fault === 'empty-boot') payload.modules.find(row => row.id === 'src/production/managed-boot.ts')!.renderedLength = 0
        return payload
      },
    })
    if (fault === 'tampered') {
      const path = join(metafileRoot, 'host.json')
      const document = JSON.parse(readFileSync(path, 'utf8'))
      writeFileSync(path, JSON.stringify({ ...document, digest: '0'.repeat(64) }))
    }
    if (fault === 'disconnected') files.set(launcher, Buffer.from(`export { ${named} }`))
    if (fault === 'unbound') files.set(launcher, Buffer.from(`import './launcher-body.js'; export { ${named} }`))
    if (fault === 'api-drift') files.set(launcher, Buffer.from("export { installProfile } from './launcher-body.js'"))
    if (fault === 'public') {
      const pkg = JSON.parse(files.get('package.json')!.toString())
      pkg.exports['./internal'] = './' + launcher
      files.set('package.json', Buffer.from(JSON.stringify(pkg)))
    }
    if (fault === 'runtime-import') files.set('lib/client.js', Buffer.from("import './authority-launcher.js'"))
    if (fault === 'hidden-hook') files.set(implementation, Buffer.from('export function testHook() {}'))
    const result = await auditPackedIsolation({ root, tarball: writeFixtureTarball(root, files),
      metafileRoot: fault === 'missing' ? undefined : metafileRoot })
    expect(result.ok).toBe(false)
    expect(result.failures.join('\n')).toContain(fault === 'hidden-hook' ? 'hidden test-hook' : 'private launcher')
  })
})

describe('build metafile audit', () => {
  it('accepts deterministic metafiles and reports production/test separation with empty overlap', () => {
    const root = scratchRoot('meta-clean')
    const metafileRoot = writeMetaFixture(root)
    const result = auditBuildMetafiles({ root, metafileRoot })
    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(result.testModules).toEqual([])
    expect(result.chunks.unreachable).toEqual([])
    expect(result.chunks.reachable).toEqual(['lib/client.js', 'lib/index.js', 'lib/wsl-bridge.js'])
    expect(result.separation).toMatchObject({ overlap: [], testModuleCount: 0 })
    expect(result.separation.testRootsExcluded).toContain('tests/**')
    expect(result.faces.host.entries).toBe(1)
  })

  it('rejects test modules in a metafile even when the digest is recomputed', () => {
    const root = scratchRoot('meta-testmodule')
    const metafileRoot = writeMetaFixture(root, {
      host: payload => {
        const chunk = payload.chunks['lib/index.js']
        chunk.moduleIds = [...chunk.moduleIds, 'tests/secret.test.ts']
        payload.modules = [...payload.modules, {
          id: 'tests/secret.test.ts', chunk: 'lib/index.js', renderedLength: 4, moduleType: 'js',
        }]
        return payload
      },
    })
    const result = auditBuildMetafiles({ root, metafileRoot })
    expect(result.ok).toBe(false)
    expect(result.testModules).toContain('tests/secret.test.ts')
    expect(result.failures.join('\n')).toMatch(/test\/fixture path segment "tests"/u)
    expect(result.failures.join('\n')).toMatch(/test\/experimental module in build metafile/u)
  })

  it('rejects a missing face, digest mismatch, timestamps and absolute paths', () => {
    const missingRoot = scratchRoot('meta-missing')
    const missingMetafiles = writeMetaFixture(missingRoot)
    rmSync(join(missingMetafiles, 'client.json'))
    const missing = auditBuildMetafiles({ root: missingRoot, metafileRoot: missingMetafiles })
    expect(missing.ok).toBe(false)
    expect(missing.failures).toContain('missing build metafile client.json')

    const tamperedRoot = scratchRoot('meta-tampered')
    const tamperedMetafiles = writeMetaFixture(tamperedRoot)
    const tamperedFile = join(tamperedMetafiles, 'host.json')
    const tampered = JSON.parse(readFileSync(tamperedFile, 'utf8'))
    tampered.modules[0].renderedLength = 99
    writeFileSync(tamperedFile, `${JSON.stringify(tampered, null, 2)}\n`)
    const digestResult = auditBuildMetafiles({ root: tamperedRoot, metafileRoot: tamperedMetafiles })
    expect(digestResult.ok).toBe(false)
    expect(digestResult.failures.join('\n')).toMatch(/digest does not match/u)

    const timestampRoot = scratchRoot('meta-timestamp')
    const timestampMetafiles = writeMetaFixture(timestampRoot, {
      client: payload => {
        payload.modules = payload.modules.map(module => ({
          ...module,
          id: '/tmp/machine/src/client/index.ts',
        }))
        payload.chunks['lib/client.js'].moduleIds = ['/tmp/machine/src/client/index.ts']
        payload.chunks['lib/client.js'].facadeModuleId = '/tmp/machine/src/client/index.ts'
        payload.entries.client.modules = ['/tmp/machine/src/client/index.ts']
        return payload
      },
    })
    const timestampFile = join(timestampMetafiles, 'client.json')
    const timestampDoc = JSON.parse(readFileSync(timestampFile, 'utf8'))
    timestampDoc.createdAt = '2026-01-01T00:00:00.000Z'
    writeFileSync(timestampFile, `${JSON.stringify(timestampDoc, null, 2)}\n`)
    const timestampResult = auditBuildMetafiles({ root: timestampRoot, metafileRoot: timestampMetafiles })
    expect(timestampResult.ok).toBe(false)
    expect(timestampResult.failures.join('\n')).toMatch(/timestamp field createdAt/u)
    expect(timestampResult.failures.join('\n')).toMatch(/absolute path/u)
  })
})

describe('real retained artifacts and metafiles', () => {
  let pair: ReturnType<typeof findLatestDualArtifacts>
  try {
    pair = findLatestDualArtifacts({ root: REPO_ROOT })
  } catch (error) {
    if (error instanceof Error && /stale dual artifacts/u.test(error.message)) pair = undefined
    else throw error
  }
  const metafileRoot = join(REPO_ROOT, '.engineering', 'metafile')
  const ready = pair !== undefined && ['host', 'wsl-bridge', 'client'].every(face => existsSync(join(metafileRoot, `${face}.json`)))

  it.skipIf(!ready)('audits both latest dual artifacts and the real build metafiles', async () => {
    const metafiles = auditBuildMetafiles({ root: REPO_ROOT, metafileRoot })
    expect(metafiles.failures).toEqual([])
    expect(metafiles.ok).toBe(true)
    expect(metafiles.separation.overlap).toEqual([])

    for (const [tarball, packageName] of [
      [pair!.scopedTarball, pair!.scoped.name],
      [pair!.aliasTarball, pair!.alias.name],
    ] as const) {
      const result = await auditPackedIsolation({ tarball, packageName, root: REPO_ROOT, metafileRoot })
      expect(result.failures).toEqual([])
      expect(result.ok).toBe(true)
      expect(result.chunks.unreachable).toEqual([])
      expect(result.testModules).toEqual([])
      expect(result.chunks.reachable).toContain(launcher)
      expect(Object.values(result.conditions).flatMap(condition => Object.values(condition))).not.toContain('./' + launcher)
      expect(result.envNames.length).toBeGreaterThan(0)
    }
  })
})

describe('package name consistency', () => {
  it('rejects a tarball whose manifest name differs from the expected package name', async () => {
    const root = scratchRoot('iso-name')
    const result = await auditPackedIsolation({
      tarball: writeFixtureTarball(root, fixtureFiles({ name: ALIAS_PACKAGE_NAME })),
      packageName: SCOPED_PACKAGE_NAME,
      root,
    })
    expect(result.ok).toBe(false)
    expect(result.packageName).toBe(ALIAS_PACKAGE_NAME)
    expect(result.failures.join('\n')).toMatch(/does not match expected/u)
  })
})

