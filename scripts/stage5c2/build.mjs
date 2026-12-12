#!/usr/bin/env node
/**
 * Stage 5C.2 dual-distribution builder.
 *
 * Produces two complete, independently installable tarballs from the same
 * Stage 5C.2 source: the historical scoped name and the new unscoped name.
 * Both embed the Core under lib/stage5c2 (no Lab checkout, no STAGE5C2_CORE_DIR)
 * and both use the same Native-safe default patch and launcher-owned Enhanced
 * overlay. It also packs the AS-IS root package as the legacy generation used
 * by the dual-generation lanes.
 *
 * Output: dist/stage5c2/{scoped,unscoped,legacy}.tgz + READY.json + sha256.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))
const OUT = join(ROOT, 'dist', 'stage5c2')
const VERSION = '0.2.0-stage5c2'
const CORE_VERSION = '5c2-1'
const EDITIONS = [
  { key: 'scoped', name: '@dsh-electron/dsh-plugin-multi-root-workspace', legacy: true },
  { key: 'unscoped', name: 'dsh-plugin-multi-root-workspace', legacy: false },
]
const sha256 = value => createHash('sha256').update(value).digest('hex')

function walk (root, current, out, filter) {
  for (const name of readdirSync(current).sort()) {
    const abs = join(current, name)
    if (name === 'node_modules' || name === '.git') continue
    const info = statSync(abs)
    if (info.isDirectory()) walk(root, abs, out, filter)
    else if (filter === undefined || filter(abs)) out.push(relative(root, abs).split(sep).join('/') + ':' + sha256(readFileSync(abs)))
  }
}

function artifactDigest (root) {
  const files = []
  walk(root, root, files)
  return sha256(files.sort().join('\n'))
}

const legacyPatch = `# Stage 5C.2 default bundle patch (Native-safe).
#
# It inserts ONLY the management plane and the settings mirror. No provider row
# is disabled or replaced here. Enhanced Mode is reached exclusively through the
# launcher-owned activation/host.patch.yml overlay, after the user has persisted
# Desired Mode = enhanced and stopped the host.
- insert:
    - id: stage5c2-management
      name: ./lib/stage5c2/management.js
      config:
        logDir: !!js "process.env.STAGE5C2_LOG_DIR ?? ''"
        artifactName: "__PACKAGE_NAME__"
    # The settings service exposes entry.options.id as the namespace; the TUI
    # and the mirror both require the kebab-case multi-root id.
    - id: multi-root
      name: ./lib/stage5c2/settings.js
`

const enhancedOverlay = `# Stage 5C.2 ENHANCED MODE overlay (launcher-owned, never applied at runtime).
#
# This is the only dangerous composition in the artifact: disable the native
# fs/sandbox rows pre-composition and insert the branded providers that consult
# the same live Core authority. Binaries outside this launcher path keep the
# Native-safe default patch.
- id: fs-sandbox
  disabled: true
- id: sandbox
  disabled: true
- insert:
    - id: stage5c2-enhanced-fs
      name: "__PACKAGE_NAME__/providers/fs"
      config:
        logDir: !!js "process.env.STAGE5C2_LOG_DIR ?? ''"
    - id: stage5c2-enhanced-sandbox
      name: "__PACKAGE_NAME__/providers/sandbox"
      config:
        logDir: !!js "process.env.STAGE5C2_LOG_DIR ?? ''"
`

const manifestFor = name => ({
  name,
  version: VERSION,
  private: true,
  type: 'module',
  description: 'DSH multi-root workspace Stage 5C.2 production integration PoC: one artifact, Native Mode (default, upstream providers) and Enhanced Mode (controlled cold start, branded providers) over one embedded SQLite Core.',
  license: 'MIT',
  main: './lib/index.js',
  exports: {
    '.': './lib/index.js',
    './management': './lib/stage5c2/management.js',
    './settings': './lib/stage5c2/settings.js',
    './providers/fs': './lib/stage5c2/providers/fs.js',
    './providers/sandbox': './lib/stage5c2/providers/sandbox.js',
    './activation': './lib/stage5c2/activation.js',
    './core-api': './lib/stage5c2/core-api.js',
    './digest': './lib/stage5c2/digest.js',
    './cordis.patch.yml': './cordis.patch.yml',
    './activation/host.patch.yml': './activation/host.patch.yml',
    './package.json': './package.json',
  },
  bin: {
    'stage5c2-activate': './bin/activate.mjs',
    'stage5c2-launch-enhanced': './bin/launch-enhanced.mjs',
  },
  files: ['lib', 'bin', 'activation', 'cordis.patch.yml', 'core-manifest.json', 'README.md', 'LICENSE'],
  dsh: { bundle: { patch: './cordis.patch.yml' } },
  engines: { node: '>=24.0.0' },
  peerDependencies: {
    '@deepseek-ai/dsh-fs': '0.2.2-rc.5',
    '@deepseek-ai/dsh-fs-local': '0.2.2-rc.5',
    '@deepseek-ai/dsh-sandbox-local': '0.2.2-rc.5',
    '@deepseek-ai/node-addon-system': '^0.1.2',
    '@deepseek-ai/schemastery': '>=3.18.2 <4.0.0',
    koffi: '>=3.1.0 <4.0.0',
  },
  peerDependenciesMeta: {
    koffi: { optional: true },
  },
})

function stage (edition) {
  const dir = join(OUT, 'build', edition.key)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  cpSync(join(ROOT, 'lib'), join(dir, 'lib'), { recursive: true })
  cpSync(join(ROOT, 'bin'), join(dir, 'bin'), { recursive: true })
  mkdirSync(join(dir, 'activation'), { recursive: true })
  writeFileSync(join(dir, 'activation', 'host.patch.yml'), enhancedOverlay.replaceAll('__PACKAGE_NAME__', edition.name))
  writeFileSync(join(dir, 'cordis.patch.yml'), legacyPatch.replaceAll('__PACKAGE_NAME__', edition.name))
  if (existsSync(join(ROOT, 'LICENSE'))) cpSync(join(ROOT, 'LICENSE'), join(dir, 'LICENSE'))
  writeFileSync(join(dir, 'README.md'), [
    '# ' + edition.name,
    '',
    'Stage 5C.2 production integration PoC. Native Mode is the default; Enhanced Mode',
    'is a controlled cold start through bin/activate.mjs and bin/launch-enhanced.mjs.',
    'The embedded Core lives under lib/stage5c2 and requires no Lab checkout.',
    '',
  ].join('\n'))
  const manifest = manifestFor(edition.name)
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')

  // Core identity over the emitted Stage 5C.2 modules plus the shared chunks
  // they import. Hashing the manifest itself is what activation binds to.
  const files = []
  walk(join(dir, 'lib'), join(dir, 'lib'), files)
  const coreFiles = files.filter(line => line.startsWith('stage5c2/') || !line.includes('/'))
  const coreManifest = {
    schema: 1,
    coreVersion: CORE_VERSION,
    files: coreFiles.sort(),
    generatedAt: new Date().toISOString(),
  }
  writeFileSync(join(dir, 'core-manifest.json'), JSON.stringify(coreManifest, null, 2) + '\n')
  const installedDigest = artifactDigest(dir)
  const coreSha256 = sha256(readFileSync(join(dir, 'core-manifest.json')))
  const tgzName = (edition.name.startsWith('@') ? edition.name.slice(1).replace('/', '-') : edition.name) + '-' + VERSION + '.tgz'
  const text = execFileSync('npm', ['pack', '--pack-destination', OUT, '--silent'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, npm_config_cache: join(ROOT, '.cache', 'npm'), npm_config_update_notifier: 'false' },
  }).trim()
  const packedPath = join(OUT, text.split('\n').pop())
  if (!existsSync(packedPath)) throw new Error('npm pack did not produce ' + packedPath)
  const finalPath = join(OUT, tgzName)
  if (packedPath !== finalPath) {
    rmSync(finalPath, { force: true })
    cpSync(packedPath, finalPath)
    rmSync(packedPath, { force: true })
  }
  return {
    key: edition.key, name: edition.name, version: VERSION, legacyName: edition.legacy,
    stagedDir: dir, tgzPath: relative(ROOT, finalPath),
    tgzSha256: sha256(readFileSync(finalPath)),
    installedDigest, coreSha256, coreVersion: CORE_VERSION,
  }
}

function packLegacy () {
  const tgzName = 'legacy-' + readJson(join(ROOT, 'package.json')).name.replace(/^@/, '').replace('/', '-') + '-' + readJson(join(ROOT, 'package.json')).version + '.tgz'
  const out = join(OUT, tgzName)
  rmSync(out, { force: true })
  const text = execFileSync('npm', ['pack', '--pack-destination', OUT, '--silent', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, npm_config_cache: join(ROOT, '.cache', 'npm'), npm_config_update_notifier: 'false' },
  }).trim()
  const packed = join(OUT, text.split('\n').pop())
  if (packed !== out) { cpSync(packed, out); rmSync(packed, { force: true }) }
  return { key: 'legacy', name: readJson(join(ROOT, 'package.json')).name, version: readJson(join(ROOT, 'package.json')).version, tgzPath: relative(ROOT, out), tgzSha256: sha256(readFileSync(out)) }
}

function readJson (path) { return JSON.parse(readFileSync(path, 'utf8')) }
function dirname (path) { const i = path.replaceAll('\\', '/').lastIndexOf('/'); return i < 0 ? path : path.slice(0, i) }

const main = () => {
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
  if (!process.argv.includes('--no-build')) execFileSync('pnpm', ['build'], { cwd: ROOT, stdio: 'inherit' })
  if (!existsSync(join(ROOT, 'lib', 'stage5c2', 'management.js'))) throw new Error('lib/stage5c2/management.js is missing; run pnpm build')
  const artifacts = EDITIONS.map(stage)
  const legacy = packLegacy()
  const ready = {
    schema: 1,
    builtAt: new Date().toISOString(),
    version: VERSION,
    coreVersion: CORE_VERSION,
    source: { package: readJson(join(ROOT, 'package.json')).name, version: readJson(join(ROOT, 'package.json')).version },
    artifacts,
    legacy,
    modes: ['native', 'enhanced'],
    runtimePins: { dsh: '0.2.2-rc.5', node: process.version },
  }
  writeFileSync(join(OUT, 'READY.json'), JSON.stringify(ready, null, 2) + '\n')
  const lines = [ready.artifacts, legacy].flat().map(a => a.tgzSha256 + '  ' + a.tgzPath).join('\n') + '\n'
  writeFileSync(join(OUT, 'SHA256SUMS'), lines)
  process.stdout.write(JSON.stringify(ready, null, 2) + '\n')
}

main()
