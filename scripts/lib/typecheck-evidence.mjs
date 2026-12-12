/**
 * Fresh noEmit diagnostics for TypeScript obligations.
 *
 * TypeScript build info is deliberately not shared across different commands
 * or config shapes. Fingerprints retain resolved compiler options, referenced
 * config contents and resolved program input contents. Complete dependency
 * identity cannot currently be proven equivalent to the compiler host's
 * identity, so diagnostic evidence is never reused.
 *
 * @module scripts/lib/typecheck-evidence
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { runCommand } from './spawn-child.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const require = createRequire(import.meta.url)
const ts = require('typescript')
const VERSION = 2
const MAX_OUTPUT_BYTES = 64 * 1024
const MAX_SOURCE_BYTES = 8 * 1024 * 1024
const ROOT_FILES = [
  'tsconfig.json',
  'tsconfig.host.json',
  'tsconfig.client.json',
  'tsconfig.auto-review-current.json',
  'tsconfig.auto-review-legacy.json',
]

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  }
  return value
}

function boundedTail(output) {
  if (Buffer.byteLength(output) <= MAX_OUTPUT_BYTES) return output
  return output.slice(-MAX_OUTPUT_BYTES)
}

/** Resolve package-relative configs through their nearest package manifest. */
function configDirectory(repoRoot, file) {
  for (let directory = dirname(file); directory.startsWith(repoRoot); directory = dirname(directory)) {
    if (existsSync(join(directory, 'package.json'))) return directory
    if (directory === repoRoot) break
  }
  return dirname(file)
}

/** Read one config and retain every referenced config's actual bytes. */
function configFingerprint(repoRoot, configPath) {
  const seen = new Set()
  const entries = []
  const visit = file => {
    const absolute = resolve(repoRoot, file)
    if (seen.has(absolute)) return
    seen.add(absolute)
    const source = readFileSync(absolute)
    entries.push([relative(repoRoot, absolute).split(sep).join('/'), sha256(source)])
    const parsed = ts.parseConfigFileTextToJson(absolute, source.toString('utf8'))
    if (parsed.error) throw new Error(`Cannot parse ${file}`)
    if (parsed.config.extends) {
      const bases = Array.isArray(parsed.config.extends) ? parsed.config.extends : [parsed.config.extends]
      for (const base of bases) {
        const found = ts.findConfigFile(configDirectory(repoRoot, file), ts.sys.fileExists, base)
        if (found) visit(found)
      }
    }
    for (const reference of parsed.projectReferences ?? []) visit(resolve(dirname(absolute), reference.path))
  }
  visit(configPath)
  return entries
}

/** Content identity of every file in TypeScript's resolved program. */
function inputFingerprint(repoRoot, parsed, absoluteConfig) {
  if (parsed.errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(parsed.errors, formatHost()))
  const host = ts.createCompilerHost(parsed.options)
  host.getCurrentDirectory = () => repoRoot
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
    projectReferences: parsed.projectReferences,
    host,
  })
  program.getSourceFiles()
  const hash = createHash('sha256')
  const files = [...new Set([
    ...parsed.fileNames,
    ...ROOT_FILES.map(file => resolve(repoRoot, file)),
    ...configFingerprint(repoRoot, absoluteConfig).map(([file]) => resolve(repoRoot, file)),
    ...(parsed.projectReferences ?? []).flatMap(reference => [
      resolve(repoRoot, reference.path),
      ...ts.sys.directoryExists(reference.path)
        ? ts.sys.readDirectory(reference.path, ['.json'], undefined, ['**/*'])
        : [],
    ]),
    resolve(repoRoot, 'package.json'),
    resolve(repoRoot, 'node_modules', 'typescript', 'package.json'),
    ...ts.sys.getDirectories(repoRoot).map(directory => join(directory, 'package.json')).filter(existsSync),
  ])].sort()
  for (const file of files) {
    if (!existsSync(file)) continue
    const stat = statSync(file)
    if (!stat.isFile()) continue
    if (stat.size > MAX_SOURCE_BYTES) throw new Error(`Typecheck input exceeds ${MAX_SOURCE_BYTES} bytes: ${file}`)
    const source = readFileSync(file)
    hash.update(relative(repoRoot, file).split(sep).join('/'))
    hash.update('\0')
    hash.update(sha256(source))
    hash.update('\0')
  }
  // The resolved program includes imports, triple-slash references, automatic
  // @types packages and project-reference declaration redirections.
  const sourceFiles = [...program.getSourceFiles()]
  for (const source of sourceFiles) {
    const file = source.fileName
    if (!existsSync(file)) continue
    const stat = statSync(file)
    if (!stat.isFile()) continue
    if (stat.size > MAX_SOURCE_BYTES) throw new Error(`Typecheck input exceeds ${MAX_SOURCE_BYTES} bytes: ${file}`)
    hash.update(relative(repoRoot, file).split(sep).join('/'))
    hash.update('\0')
    hash.update(sha256(readFileSync(file)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

function formatHost() {
  return {
    getCanonicalFileName: file => file,
    getCurrentDirectory: () => REPO_ROOT,
    getNewLine: () => '\n',
  }
}

export function fingerprint(repoRoot, configPath, typecheckOnly) {
  repoRoot = resolve(repoRoot)
  const configFile = ts.readConfigFile(resolve(repoRoot, configPath), ts.sys.readFile)
  if (configFile.error) throw new Error(`Cannot read ${configPath}`)
  const absoluteConfig = realpathSync(resolve(repoRoot, configPath))
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(absoluteConfig), undefined, absoluteConfig)
  if (parsed.errors.length) throw new Error(ts.formatDiagnostics(parsed.errors, formatHost()))
  const options = {
    ...parsed.options,
    noEmit: true,
    incremental: true,
    composite: false,
    tsBuildInfoFile: '',
    emitDeclarationOnly: false,
    declaration: false,
    declarationMap: false,
    sourceMap: false,
    inlineSourceMap: false,
    inlineSources: false,
    outFile: undefined,
    outDir: undefined,
    rootDir: undefined,
    configFilePath: undefined,
  }
  return sha256(JSON.stringify({
    version: VERSION,
    project: relative(repoRoot, resolve(repoRoot, configPath)).split(sep).join('/'),
    compiler: ts.version,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    options: stable(options),
    typecheckOnly,
    inputs: inputFingerprint(repoRoot, parsed, absoluteConfig),
  }))
}

/**
 * Run a noEmit diagnostic obligation without reusing potentially stale evidence.
 * Returns `{ code, signal, reused, key, output }`.
 */
export async function ensureNoEmitEvidence({ repoRoot = REPO_ROOT, configPath, typecheckOnly = false, runner = runCommand, onOutput = () => {} }) {
  rmSync(join(repoRoot, 'node_modules', '.cache', 'types', 'evidence'), { recursive: true, force: true })
  const key = fingerprint(repoRoot, configPath, typecheckOnly)
  let output = ''
  const args = [
    join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', configPath,
    '--noEmit', '--pretty', 'false',
  ]
  const code = await runner(process.execPath, args, {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    onSpawn(child) {
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on('data', chunk => {
          const text = chunk.toString()
          output = boundedTail(output + text)
          onOutput(text)
        })
      }
    },
  }).then(result => result.code, error => {
    output = boundedTail(`${output}${error.message}\n`)
    return 2
  })
  return { code, signal: null, reused: false, key, output }
}
