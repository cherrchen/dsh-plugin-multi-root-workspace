#!/usr/bin/env node
/** Validate the frozen private workspace package boundaries. */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { loadWorkspaceGraph, readBoundaryRules, validateBoundaryRules } from './lib/workspace-graph.mjs'

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

export const WORKSPACE_PACKAGES = Object.freeze([
  { directory: 'domain', name: '@dsh-plugin-multi-root-workspace/domain', exports: ['.'], dependencies: [] },
  { directory: 'application', name: '@dsh-plugin-multi-root-workspace/application', exports: ['./ports', './use-cases', './views'], dependencies: ['domain'] },
  { directory: 'authority', name: '@dsh-plugin-multi-root-workspace/authority', exports: ['./owner', './follower'], dependencies: ['application', 'domain'] },
  { directory: 'execution', name: '@dsh-plugin-multi-root-workspace/execution', exports: ['./native', './enhanced', './runtime'], dependencies: ['application', 'domain'] },
  { directory: 'features', name: '@dsh-plugin-multi-root-workspace/features', exports: ['./files', './context', './worktrees', './review', './ops', './remote'], dependencies: ['application', 'domain'] },
  { directory: 'adapters', name: '@dsh-plugin-multi-root-workspace/adapters', exports: ['./sqlite', './platform', './ipc', './dsh', './git', './ssh'], dependencies: ['application', 'domain'] },
  { directory: 'hosts', name: '@dsh-plugin-multi-root-workspace/hosts', exports: ['./web', './desktop', './tui', './commands', './settings'], dependencies: ['application', 'domain'] },
  { directory: 'distribution', name: '@dsh-plugin-multi-root-workspace/distribution', exports: ['./bootstrap', './launcher', './client'], dependencies: ['application', 'domain', 'authority', 'execution', 'features', 'adapters', 'hosts'] },
])

const packageName = directory => `@dsh-plugin-multi-root-workspace/${directory}`
const sourceEntry = subpath => join('src', subpath === '.' ? 'index.ts' : `${subpath.slice(2)}.ts`)

function readManifest(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Return diagnostics for manifests, export targets, workspace registration and dependency direction. */
function baselineManifest(root) {
  try { return JSON.parse(execFileSync('git', ['show', 'HEAD:package.json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) } catch { return undefined }
}

export function validateWorkspace(root = REPO_ROOT, { requireRootCommands = true, baseline = baselineManifest(root) } = {}) {
  const errors = []
  const check = (condition, message) => { if (!condition) errors.push(message) }
  const workspaceText = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  let patterns = []
  try {
    const workspace = parse(workspaceText)
    if (!Array.isArray(workspace?.packages) || !workspace.packages.every(pattern => typeof pattern === 'string')) {
      errors.push('pnpm-workspace.yaml packages must be an explicit string array')
    } else {
      patterns = workspace.packages
    }
  } catch (error) {
    errors.push(`pnpm-workspace.yaml: ${error instanceof Error ? error.message : String(error)}`)
  }
  check(patterns.includes('.'), 'pnpm-workspace.yaml must retain the root project')
  check(patterns.includes('packages/*'), 'pnpm-workspace.yaml must include packages/*')

  const entries = existsSync(join(root, 'packages')) ? readdirSync(join(root, 'packages'), { withFileTypes: true }) : []
  const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  check(JSON.stringify(directories) === JSON.stringify(WORKSPACE_PACKAGES.map(item => item.directory).sort()), 'packages/ must contain exactly the eight frozen package directories')

  for (const item of WORKSPACE_PACKAGES) {
    const directory = join(root, 'packages', item.directory)
    const manifestPath = join(directory, 'package.json')
    if (!existsSync(manifestPath)) {
      errors.push(`${item.name}: missing package.json`)
      continue
    }
    const manifest = readManifest(manifestPath)
    check(manifest.name === item.name, `${item.name}: package name must remain exact`)
    check(manifest.private === true, `${item.name}: private must be true`)
    check(manifest.type === 'module', `${item.name}: type must be module`)
    check(/scaffold only/iu.test(manifest.packageDocumentation ?? ''), `${item.name}: packageDocumentation must state scaffold only`)
    const expectedDependencies = Object.fromEntries(item.dependencies.map(name => [packageName(name), 'workspace:*']))
    check(JSON.stringify(Object.entries(manifest.dependencies ?? {}).sort()) === JSON.stringify(Object.entries(expectedDependencies).sort()), `${item.name}: dependencies must match the frozen direction using workspace:*`)
    for (const field of ['devDependencies', 'peerDependencies', 'optionalDependencies']) {
      check(Object.keys(manifest[field] ?? {}).length === 0, `${item.name}: ${field} are forbidden in S6-0`)
    }
    const expectedExports = item.exports.map(subpath => subpath === '.' ? {
      types: './lib/types/index.d.ts', import: './lib/index.js',
    } : {
      types: `./lib/types/${subpath.slice(2)}.d.ts`, import: `./lib/${subpath.slice(2)}.js`,
    })
    const actualExports = item.exports.map(subpath => manifest.exports?.[subpath])
    check(JSON.stringify(actualExports) === JSON.stringify(expectedExports), `${item.name}: exports must exactly match the frozen subpaths and per-package emit targets`)
    check(JSON.stringify(Object.keys(manifest.exports ?? {}).sort()) === JSON.stringify([...item.exports].sort()), `${item.name}: unexpected or missing export subpath`)
    check(manifest.exports?.['./package.json'] === undefined, `${item.name}: package.json export is not part of the frozen API`)
    check(manifest.main === './lib/index.js' && manifest.types === './lib/types/index.d.ts', `${item.name}: main/types must point at the package emit`)
    check(existsSync(join(directory, 'tsconfig.json')), `${item.name}: missing tsconfig.json`)
    for (const subpath of item.exports) {
      const source = join(directory, sourceEntry(subpath))
      check(existsSync(source), `${item.name}: missing boundary module ${sourceEntry(subpath)}`)
      if (existsSync(source)) check(readFileSync(source, 'utf8').trim() === 'export {}', `${item.name}: ${sourceEntry(subpath)} must remain an empty boundary barrel`)
    }
  }

  const rootManifest = readManifest(join(root, 'package.json'))
  if (baseline !== undefined) {
    for (const field of ['name', 'exports', 'files', 'main', 'types', 'dsh']) {
      check(JSON.stringify(rootManifest[field]) === JSON.stringify(baseline[field]), `root public ${field} must match the S6-0 baseline`)
    }
  }
  try {
    const rules = readBoundaryRules(root)
    const graph = loadWorkspaceGraph(root, { rules })
    errors.push(...graph.issues)
    errors.push(...validateBoundaryRules(graph, rules))
    for (const item of WORKSPACE_PACKAGES) {
      const rule = rules.packages[item.name]
      const expected = { productionRoots: ['src'], exports: item.exports, allows: item.dependencies.map(packageName), environment: ['authority', 'execution', 'adapters'].includes(item.directory) ? 'node' : 'universal' }
      expected.allows = item.directory === 'distribution'
        ? ['domain', 'application', 'authority', 'execution', 'features', 'adapters', 'hosts'].map(packageName)
        : expected.allows
      for (const [field, value] of Object.entries(expected)) check(JSON.stringify(rule?.[field]) === JSON.stringify(value), `${item.name}: frozen ${field} must match the S6-0 baseline`)
    }
  } catch (error) {
    errors.push(`workspace graph: ${error instanceof Error ? error.message : String(error)}`)
  }

  for (const item of WORKSPACE_PACKAGES) {
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      check(!(item.name in (rootManifest[field] ?? {})), `root ${field} must not depend on ${item.name}`)
    }
  }
  if (requireRootCommands) {
    check(rootManifest.scripts?.['workspace:check'] === 'node scripts/check-workspace.mjs', 'root workspace:check command is not canonical')
    check(rootManifest.scripts?.['workspace:build'] === 'node scripts/build-workspace.mjs', 'root workspace:build command is not canonical')
  }
  return errors
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = validateWorkspace()
  for (const error of errors) console.error(`[workspace:check] ${error}`)
  if (errors.length > 0) process.exitCode = 1
  else console.log('[workspace:check] 8 private scaffold packages; frozen exports and dependency direction valid')
}
