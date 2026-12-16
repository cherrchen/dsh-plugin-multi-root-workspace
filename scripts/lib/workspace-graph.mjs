/** Workspace production-file inventory, package exports and frozen boundaries. */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts']
const DEFAULT_PRODUCTION_ROOTS = ['src']
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const posix = path => path.split(sep).join('/')
export const packageName = specifier => specifier.startsWith('@')
  ? specifier.split('/').slice(0, 2).join('/') : (specifier.split('/')[0] ?? specifier)

function walk(directory, result = []) {
  if (!existsSync(directory)) return result
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'dist' || entry.name.startsWith('.')) continue
    const file = join(directory, entry.name)
    if (entry.isDirectory()) walk(file, result)
    else if (entry.isFile() && entry.name.endsWith('.d.ts')) continue
    else if (entry.isFile() && SOURCE_EXTENSIONS.some(extension => entry.name.endsWith(extension))) result.push(file)
  }
  return result
}

export function sourceCandidates(directory, name = '') {
  const base = resolve(directory, name)
  const candidates = [base]
  for (const extension of SOURCE_EXTENSIONS) candidates.push(`${base}${extension}`)
  candidates.push(...SOURCE_EXTENSIONS.map(extension => join(base, `index${extension}`)))
  return candidates.find(file => existsSync(file) && statSync(file).isFile())
}

/** Map an exports target to its source, retaining files outside lib/ verbatim. */
export function sourceForExport(packageDirectory, productionRoots, target) {
  const clean = target.replace(/^\.\//u, '')
  const lib = /^lib\/(.*)$/u.exec(clean)
  if (lib !== null) {
    const output = lib[1].replace(/^types\//u, '').replace(/\.d\.ts$/u, '').replace(/\.js$/u, '')
    const stem = output.replace(/^lib\//u, '').replace(/^types\//u, '')
    return sourceCandidates(resolve(packageDirectory, productionRoots[0]), stem)
  }
  return sourceCandidates(packageDirectory, clean)
}

export function resolveExportTarget(exports, subpath) {
  if (!isObject(exports)) return undefined
  const subpathMap = Object.keys(exports).every(key => key.startsWith('.'))
  if (subpathMap) {
    const direct = Object.hasOwn(exports, subpath === '.' ? '.' : `./${subpath}`) ? exports[subpath === '.' ? '.' : `./${subpath}`] : undefined
    if (direct !== undefined) return selectExport(direct)
    for (const [pattern, target] of Object.entries(exports)) {
      if (!pattern.includes('*')) continue
      const [prefix, suffix] = pattern.split('*')
      const key = subpath === '.' ? '.' : `./${subpath}`
      if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue
      const wildcard = key.slice(prefix.length, key.length - suffix.length)
      const selected = selectExport(target)
      return selected?.replaceAll('*', wildcard)
    }
    return undefined
  }
  if (subpath === '.') return selectExport(exports)
  const key = `./${subpath}`
  const direct = Object.hasOwn(exports, key) ? exports[key] : undefined
  if (direct !== undefined) return selectExport(direct)
  for (const [pattern, target] of Object.entries(exports)) {
    if (!pattern.includes('*')) continue
    const [prefix, suffix] = pattern.split('*')
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue
    const wildcard = key.slice(prefix.length, key.length - suffix.length)
    const selected = selectExport(target)
    return selected?.replaceAll('*', wildcard)
  }
  return undefined
}

function selectExport(value) {
  if (typeof value === 'string') return value
  if (!isObject(value)) return undefined
  if (value.types !== undefined) {
    const types = selectExport(value.types)
    if (types !== undefined) return types
  }
  for (const condition of ['import', 'default', 'node', 'require']) {
    const selected = selectExport(value[condition])
    if (selected !== undefined) return selected
  }
  for (const nested of Object.values(value)) {
    const selected = selectExport(nested)
    if (selected !== undefined) return selected
  }
  return undefined
}

function workspacePatterns(root) {
  const file = join(root, 'pnpm-workspace.yaml')
  if (!existsSync(file)) return ['.']
  const lines = readFileSync(file, 'utf8').split(/\r?\n/u)
  let packages = false
  const result = []
  for (const line of lines) {
    if (/^packages:\s*$/u.test(line)) { packages = true; continue }
    if (!packages) continue
    if (/^\S/u.test(line)) break
    const match = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*$/u.exec(line)
    if (match !== null) result.push(match[1])
  }
  if (result.length === 0) throw new Error('pnpm-workspace.yaml packages must be an explicit list')
  return result
}

function expandPattern(pattern) {
  const match = /\{([^{}]+)\}/u.exec(pattern)
  if (match === null) return [pattern]
  const start = match.index
  const end = start + match[0].length
  return match[1].split(',').flatMap(part => expandPattern(`${pattern.slice(0, start)}${part}${pattern.slice(end)}`))
}

function patternSource(pattern) {
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    if (pattern[index] === '*') {
      if (pattern[index + 1] === '*') {
        index += 1
        if (pattern[index + 1] === '/') { index += 1; source += '(?:.*/)?' } else source += '.*'
      } else source += '[^/]*'
    } else source += pattern[index].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  return source
}

export function matchPattern(path, pattern) {
  return new RegExp(`^(?:${expandPattern(pattern).map(patternSource).join('|')})$`, 'u').test(path)
}

function expandWorkspacePattern(root, pattern) {
  const normalized = pattern.replace(/\\/gu, '/').replace(/\/$/u, '')
  if (normalized === '.') return ['.']
  if (!normalized.includes('*')) return [normalized]
  const collect = (directory, parts) => {
    if (parts.length === 0) return [directory]
    const [part, ...rest] = parts
    if (part === '**') {
      if (rest.length === 0) return []
      const direct = collect(directory, rest)
      const nested = existsSync(join(root, directory)) ? readdirSync(join(root, directory), { withFileTypes: true }) : []
      return [...direct, ...nested.filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
        .flatMap(entry => collect(directory === '.' ? entry.name : `${directory}/${entry.name}`, parts))]
    }
    const absolute = join(root, directory)
    if (!existsSync(absolute)) return []
    return readdirSync(absolute, { withFileTypes: true })
      .filter(entry => !entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'lib' && entry.name !== 'src' && entry.name !== 'dist')
      .filter(entry => entry.isDirectory()
        && new RegExp(`^${patternSource(part)}$`, 'u').test(entry.name))
      .flatMap(entry => collect(directory === '.' ? entry.name : `${directory}/${entry.name}`, rest))
  }
  return collect('.', normalized.split('/'))
}

/** Load workspace manifests and all production source files. */
export function loadWorkspaceGraph(root = fileURLToPath(new URL('../..', import.meta.url)), { rules } = {}) {
  const issues = []
  const packages = new Map()
  const files = new Set()
  const owners = new Map()
  const entries = new Map()
  for (const raw of workspacePatterns(root)) {
    for (const pattern of expandWorkspacePattern(root, raw)) {
      const directory = resolve(root, pattern)
      const manifestPath = join(directory, 'package.json')
      if (!existsSync(manifestPath)) { issues.push(`missing workspace package manifest: ${posix(relative(root, manifestPath))}`); continue }
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (typeof manifest.name !== 'string' || manifest.name.length === 0) { issues.push(`${manifestPath}: missing package name`); continue }
      if (packages.has(manifest.name)) issues.push(`duplicate workspace package name: ${manifest.name}`)
      const productionRoots = rules?.packages?.[manifest.name]?.productionRoots ?? DEFAULT_PRODUCTION_ROOTS
      if (!Array.isArray(productionRoots) || productionRoots.length === 0) issues.push(`${manifest.name}: invalid productionRoots`)
      const production = (Array.isArray(productionRoots) ? productionRoots : []).map(productionRoot => resolve(directory, productionRoot))
      const packageFiles = production.flatMap(productionRoot => walk(productionRoot)).sort()
      const record = { name: manifest.name, directory, manifest, manifestPath, productionRoots: production, files: packageFiles }
      packages.set(manifest.name, record)
      for (const file of packageFiles) {
        files.add(file)
        if (owners.has(file)) issues.push(`production file belongs to multiple packages: ${posix(relative(root, file))}`)
        owners.set(file, manifest.name)
      }
    }
  }
  for (const workspacePackage of packages.values()) {
    const exports = workspacePackage.manifest.exports
    if (exports === undefined || workspacePackage.name === '@dsh-electron/dsh-plugin-multi-root-workspace') continue
    const patterns = isObject(exports) && Object.keys(exports).every(key => key.startsWith('.')) ? Object.keys(exports) : ['.']
    for (const pattern of patterns) {
      const subpath = pattern === '.' ? '.' : pattern.slice(2).replace('*', '__fixture__')
      const target = resolveExportTarget(exports, subpath)
      if (target === undefined) { issues.push(`${workspacePackage.name}: export ${pattern} has no resolvable source`); continue }
      const source = sourceForExport(workspacePackage.directory, workspacePackage.productionRoots, target.replace('__fixture__', '*'))
      if (pattern.includes('*')) {
        if (!/\.(?:ts|tsx|mts|cts)$/u.test(source ?? '')) issues.push(`${workspacePackage.name}: wildcard export ${pattern} must resolve to a source file`)
      } else if (source === undefined || !files.has(source)) {
        issues.push(`${workspacePackage.name}: missing entry ${pattern} (${target})`)
      }
      if (source !== undefined) entries.set(`${workspacePackage.name}:${pattern}`, source)
    }
  }
  return { root, packages, files, owners, entries, issues }
}

/** Resolve a bare workspace package specifier, rejecting unexported subpaths. */
export function resolveWorkspaceSpecifier(graph, specifier, { typeOnly = false, dynamic = false } = {}) {
  const name = packageName(specifier)
  const workspacePackage = graph.packages.get(name)
  if (workspacePackage === undefined) return undefined
  const suffix = specifier.slice(name.length).replace(/^\//u, '')
  const subpath = suffix.length === 0 ? '.' : suffix
  let target
  try { target = resolveExportTarget(workspacePackage.manifest.exports, subpath) } catch { target = undefined }
  if (target === undefined) return { error: typeOnly ? 'unexported-type-subpath' : dynamic ? 'unexported-dynamic-subpath' : 'unexported-subpath' }
  const source = subpath.includes('*')
    ? sourceForExport(workspacePackage.directory, workspacePackage.productionRoots, target.replaceAll('*', subpath.replace(/^.*\//u, '')))
    : sourceForExport(workspacePackage.directory, workspacePackage.productionRoots, target)
  if (source === undefined || !graph.files.has(source)) return { error: 'missing-package-entry' }
  return { target: source, package: workspacePackage, targetPackage: name }
}

export function resolveWorkspaceRelative(graph, specifier, fromFile) {
  const target = sourceCandidates(resolve(dirname(fromFile), specifier))
  if (target === undefined) return { target: undefined }
  return { target, targetPackage: graph.owners.get(target) ?? '' }
}

/** Apply the frozen package direction table to one resolved edge. */
export function boundaryViolation(graph, fromFile, fromPackage, toPackage, rules) {
  if (fromPackage === toPackage || toPackage === undefined || fromPackage === undefined) return undefined
  if (fromPackage === '@dsh-electron/dsh-plugin-multi-root-workspace') return undefined
  const fromRule = rules.packages[fromPackage]
  const toRule = rules.packages[toPackage]
  if (fromRule === undefined) return 'unknown-workspace-package'
  if (toRule === undefined) return 'reverse-root-dependency'
  return fromRule.allows.includes(toPackage) ? undefined : 'reverse-dependency'
}

export function workspaceSourceFiles(graph) {
  return [...graph.files].sort().map(file => ({ file, path: posix(relative(graph.root, file)), package: graph.owners.get(file) }))
}

export function validateBoundaryRules(graph, rules) {
  const issues = [...graph.issues]
  for (const field of Object.keys(rules)) {
    if (!['version', 'specification', 'freezeBase', 'entry', 'packages'].includes(field)) issues.push(`workspace-boundaries.json: unknown field ${field}`)
  }
  for (const [name, rule] of Object.entries(rules.packages)) {
    if (!graph.packages.has(name)) issues.push(`workspace-boundaries.json: unknown package ${name}`)
    for (const field of Object.keys(rule)) {
      if (!['productionRoots', 'exports', 'allows', 'externalDependencies', 'environment'].includes(field)) issues.push(`${name}: unknown boundary field ${field}`)
    }
    if (rule.externalDependencies !== undefined) {
      if (!Array.isArray(rule.externalDependencies) || !rule.externalDependencies.every(value => typeof value === 'string' && /^@[a-z0-9-]+\/[a-z0-9-]+$/u.test(value))) issues.push(`${name}: externalDependencies must be explicit scoped package names`)
      else if (rule.environment !== 'node') issues.push(`${name}: externalDependencies require the node environment`)
      else {
        const declared = graph.packages.get(name)?.manifest.dependencies ?? {}
        for (const dependency of rule.externalDependencies) {
          if (graph.packages.has(dependency)) issues.push(`${name}: ${dependency} is a workspace package, not an external dependency`)
          else if (!Object.hasOwn(declared, dependency)) issues.push(`${name}: external dependency ${dependency} is not declared in package.json`)
        }
      }
    }
    if (!Array.isArray(rule.productionRoots) || rule.productionRoots.length === 0 || !rule.productionRoots.every(value => typeof value === 'string' && value.length > 0 && !value.startsWith('.') && !value.includes('..') && !value.includes('\\'))) issues.push(`${name}: productionRoots must be explicit package-relative directories`)
    if (!Array.isArray(rule.exports) || rule.exports.length === 0 || !rule.exports.every(value => value === '.' || /^\.\/[a-zA-Z0-9_/-]+$/u.test(value))) issues.push(`${name}: exports must be an explicit subpath array`)
    if (!Array.isArray(rule.allows) || !rule.allows.every(value => typeof value === 'string' && graph.packages.has(value) && value !== name)) issues.push(`${name}: allows must contain known workspace packages`)
    if (!['universal', 'node'].includes(rule.environment)) issues.push(`${name}: environment must be universal or node`)
  }
  for (const [name, workspacePackage] of graph.packages) {
    if (name === '@dsh-electron/dsh-plugin-multi-root-workspace') continue
    const rule = rules.packages[name]
    if (rule === undefined) { issues.push(`workspace package is not declared in boundaries: ${name}`); continue }
    const expectedExports = rule.exports ?? ['.']
    const actual = isObject(workspacePackage.manifest.exports) ? Object.keys(workspacePackage.manifest.exports) : ['.']
    for (const subpath of expectedExports) if (!actual.includes(subpath)) issues.push(`${name}: frozen export is missing: ${subpath}`)
    for (const subpath of actual) if (!expectedExports.includes(subpath)) issues.push(`${name}: export is not frozen: ${subpath}`)
  }
  return issues
}

export function readBoundaryRules(root) {
  const file = join(root, 'workspace-boundaries.json')
  if (!existsSync(file)) throw new Error('missing workspace-boundaries.json')
  const rules = JSON.parse(readFileSync(file, 'utf8'))
  if (rules.version !== 1 || !isObject(rules.packages)) throw new Error('invalid workspace-boundaries.json')
  return rules
}

export const workspaceGraphInternals = { matchPattern, packageName }
