/**
 * Source-level import-graph gate.
 *
 * The dependency reference (`docs/reference/implementation-dependencies.md`)
 * measured the host graph, including the two documented source-level cycles, and that optional upstream peers
 * never enter a static host graph. Both claims are easy to break with one
 * ordinary `import` and invisible to a passing test suite, so this script makes
 * them executable:
 *
 * - every relative import must resolve to a source file;
 * - no static (non-type, non-dynamic) cycle in `src/**`;
 * - SSH packages are never statically imported;
 * - the host barrel's static graph never pulls an optional peer;
 * - the standalone Windows runner's static graph imports `node:` builtins only;
 * - the browser entry never statically imports a Node builtin.
 *
 * Parsing is cached by source content, TypeScript/parser identity and path
 * rules. Cache hits retain only import records; every invocation reconstructs
 * the full graph and reruns all cycle, reachability and forbidden gates.
 * Type-only imports and `typeof import()` queries are erased at runtime and do
 * not count as runtime edges; dynamic `import()` edges are reported separately
 * because they are deferred by design.
 *
 * @module scripts/check-import-graph
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadTypeScriptParser } from './lib/typescript-parser.mjs'
import { ENGINEERING_ROOT } from './lib/engineering-ledger.mjs'
import { readImportGraphCache, writeImportGraphCache } from './lib/import-graph-cache.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { boundaryViolation, loadWorkspaceGraph, packageName, resolveWorkspaceRelative, resolveWorkspaceSpecifier, validateBoundaryRules } from './lib/workspace-graph.mjs'
import { readBounded } from './lib/bounded-read.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

/** Optional upstream peers that must never enter a static host graph. */
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const OPTIONAL_PEERS = new Set(Object.entries(manifest.peerDependenciesMeta ?? {})
  .filter(([, meta]) => meta?.optional === true)
  .map(([name]) => name))

/** The four SSH packages are optional and must only be loaded on demand. */
export const SSH_PACKAGES = /^@deepseek-ai\/dsh-(?:ssh|fs-ssh|sandbox-ssh|subprocess-ssh)(?:\/|$)/u

/**
 * The WSL Bridge is a separate build face that deliberately bundles the host's
 * SSH protocol module (`tsdown.config.ts` `alwaysBundle`); its source files may
 * therefore import it statically. No host entry may.
 */
const SSH_STATIC_ALLOWED = /^src\/remote\/initiator\/wsl-bridge-/u

/**
 * Source-level runtime cycles present when this gate was introduced. They are
 * characterization, not approval: the dependency reference must state them, and
 * a new cycle outside this set fails. Removing one must also update the list.
 */
export const KNOWN_RUNTIME_CYCLES = [
  ['src/client/ssh-panel.tsx', 'src/client/wizard/add-binding.tsx', 'src/client/wizard/add-connection.tsx', 'src/client/wizard/add-remote.tsx'],
  ['src/remote/initiator/windows-openssh-runtime.ts', 'src/remote/personal/windows-credentials.ts'],
]

/** Persistent parse cache, bounded by the shared cache resource limit. */
export const IMPORT_GRAPH_CACHE_FILE = join(ENGINEERING_ROOT, 'import-graph.json')

/** A relative import that resolves to no source file. */
export class UnresolvedImport extends Error {}

/**
 * Parse one source file into import edges.
 * @param source - TypeScript source text.
 * @param fileName - path used for script-kind detection and diagnostics.
 * @returns `{ staticEdges, dynamicEdges }`; each edge is `{ specifier, typeOnly }`.
 */
export async function parseImports(source, fileName) {
  const ts = await loadTypeScriptParser()
  // The AST is released after this one-file pass. Parent pointers are not
  // needed by the visitor and would retain every ancestor until collection.
  const scriptKind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKind)
  const staticEdges = []
  const dynamicEdges = []

  const push = (specifier, typeOnly) => {
    if (typeof specifier === 'string') staticEdges.push({ specifier, typeOnly })
  }

  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause
      const named = clause?.namedBindings
      const allNamedTypeOnly = named !== undefined && ts.isNamedImports(named)
        && named.elements.length > 0 && named.elements.every(element => element.isTypeOnly)
      const typeOnly = clause?.isTypeOnly === true
        || (allNamedTypeOnly && clause?.name === undefined && !ts.isNamespaceImport(named))
      push(statement.moduleSpecifier.text, typeOnly)
      continue
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
      const typeOnly = statement.isTypeOnly
        || (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)
          && statement.exportClause.elements.length > 0
          && statement.exportClause.elements.every(element => element.isTypeOnly))
      push(statement.moduleSpecifier.text, typeOnly)
      continue
    }
    if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)
      && statement.moduleReference.expression !== undefined
      && ts.isStringLiteralLike(statement.moduleReference.expression)) {
      push(statement.moduleReference.expression.text, statement.isTypeOnly)
      continue
    }
    if (ts.isModuleDeclaration(statement) && statement.body !== undefined
      && ts.isModuleBlock(statement.body)) {
      const name = statement.name.text
      if (name.startsWith('.')) staticEdges.push({ specifier: name, typeOnly: statement.isTypeOnly === true })
    }
  }

  const visit = node => {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)) {
      staticEdges.push({ specifier: node.argument.literal.text, typeOnly: true })
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) {
      dynamicEdges.push({ specifier: node.arguments[0].text, typeOnly: false })
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === 'require'
      && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) {
      staticEdges.push({ specifier: node.arguments[0].text, typeOnly: false })
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(file, visit)
  // Runtime wins when the same specifier has both value and type edges.
  const unique = edges => {
    const seen = new Map()
    for (const edge of edges) {
      const previous = seen.get(edge.specifier)
      if (previous === undefined || (previous.typeOnly && !edge.typeOnly)) seen.set(edge.specifier, edge)
    }
    return [...seen.values()]
  }
  staticEdges.splice(0, staticEdges.length, ...unique(staticEdges))
  return { staticEdges, dynamicEdges }
}

/**
 * Resolve a relative specifier to a source file under the repository.
 * @param specifier - a `.ts`/`.tsx` or extensionless relative specifier.
 * @param fromFile - absolute importer path.
 * @returns the absolute target path, or `undefined` when no candidate exists.
 */
export function resolveRelative(specifier, fromFile) {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]
  return candidates.find(candidate => {
    try { return statSync(candidate).isFile() } catch { return false }
  })
}

/**
 * Strongly connected components (Tarjan) over an adjacency map.
 * @param nodes - every node id.
 * @param adjacency - node id to its outgoing ids.
 * @returns SCCs with more than one node or a self-loop.
 */
export function cycles(nodes, adjacency) {
  let index = 0
  const stack = []
  const onStack = new Set()
  const indices = new Map()
  const low = new Map()
  const found = []

  const strongConnect = node => {
    indices.set(node, index)
    low.set(node, index)
    index++
    stack.push(node)
    onStack.add(node)
    for (const next of adjacency.get(node) ?? []) {
      if (!indices.has(next)) {
        strongConnect(next)
        low.set(node, Math.min(low.get(node), low.get(next)))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node), indices.get(next)))
      }
    }
    if (low.get(node) !== indices.get(node)) return
    const component = []
    let member
    do {
      member = stack.pop()
      onStack.delete(member)
      component.push(member)
    } while (member !== node)
    const selfLoop = component.length === 1 && (adjacency.get(node) ?? []).includes(node)
    if (component.length > 1 || selfLoop) found.push(component)
  }

  for (const node of nodes) if (!indices.has(node)) strongConnect(node)
  return found
}

/**
 * Walk every TypeScript source file under `src/`.
 * @param root - repository root.
 * @returns absolute file paths.
 */
export function sourceFiles(root = REPO_ROOT) {
  const files = []
  const walk = directory => {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.tsx?$/u.test(entry) && !entry.endsWith('.d.ts')) files.push(path)
    }
  }
  walk(join(root, 'src'))
  return files.sort()
}

/** Digest a bounded, already-read input without another copy. */
function contentHash(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Read a source or identity input within the resource policy's file limit.
 * Oversized inputs fail the gate instead of being silently skipped.
 */
export { readBounded }

/** Validated optional peer names from the manifest and path environment. */
function optionalPeerNames() {
  const environmentPeers = (process.env.DSH_IMPORT_GRAPH_OPTIONAL_PEERS ?? '').split(',')
    .map(name => name.trim()).filter(Boolean)
  for (const name of environmentPeers) {
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) {
      throw new Error(`DSH_IMPORT_GRAPH_OPTIONAL_PEERS contains an invalid package name: ${JSON.stringify(name)}`)
    }
  }
  return [...new Set([...OPTIONAL_PEERS, ...environmentPeers])].sort()
}

/** Identity of parser inputs and the rules evaluated against parsed records. */
async function graphIdentity(root, maxBytes, graph) {
  const configFiles = ['package.json', 'pnpm-workspace.yaml', 'tsconfig.json', 'tsconfig.host.json', 'tsconfig.client.json', 'tsdown.config.ts']
  const optionalPeers = optionalPeerNames()
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key === 'NODE_PATH' || key === 'NODE_OPTIONS'
      || key.startsWith('DSH_IMPORT_GRAPH_') || key.startsWith('DSH_OPTIONAL_PEER_'))
    .sort(([a], [b]) => a.localeCompare(b)))
  return contentHash(JSON.stringify({
    version: 2,
    workspaceManifests: Object.fromEntries([...graph.packages.values()].map(workspacePackage => [workspacePackage.name, {
      manifest: JSON.stringify(workspacePackage.manifest),
      productionRoots: workspacePackage.productionRoots.map(path => relative(root, path).split(sep).join('/')),
      entries: [...graph.entries].map(([key, file]) => [key, relative(root, file).split(sep).join('/')]),
    }])),
    // v3 records resolve workspace exports against source roots instead of
    // retaining only relative edge strings.
    recordVersion: 3,
    parser: contentHash(readFileSync(new URL('./lib/typescript-parser.mjs', import.meta.url))),
    gate: contentHash(readFileSync(fileURLToPath(import.meta.url))),
    typescript: JSON.parse(readFileSync(new URL('../node_modules/typescript/package.json', import.meta.url), 'utf8')).version,
    rules: {
      ssh: SSH_PACKAGES.source,
      sshAllowed: SSH_STATIC_ALLOWED.source,
      knownCycles: KNOWN_RUNTIME_CYCLES,
      optionalPeers,
    },
    // Stable numeric SyntaxKind/ScriptTarget values for the current cache
    // schema. Parser code changes must increment this version explicitly.
    scriptTarget: 99,
    tsxKind: 4,
    tsKind: 3,
    environment,
    manifest: JSON.stringify(manifest),

    configs: Object.fromEntries(configFiles.map(file => [file,
      existsSync(join(root, file)) ? contentHash(readBounded(join(root, file), maxBytes)) : null,
    ])),
  }))
}

/**
 * Analyze the graph rooted at `src/`.
 * @param options - repository root, entry files and optional parse-cache switch.
 * @returns nodes, runtime/type edges, cycles, unresolved imports and violations.
 */
export async function analyzeImportGraph({ root = REPO_ROOT, entries, cache = true, cacheFile = IMPORT_GRAPH_CACHE_FILE } = {}) {
  const policy = resolveResourcePolicy()
  let rules
  try { rules = JSON.parse(readBounded(join(root, 'workspace-boundaries.json'), policy.maxFileReadBytes).toString('utf8')) } catch (error) {
    if (error?.code !== 'ENOENT' && !String(error.message).includes('workspace-boundaries.json')) throw error
    // Isolated source-only fixtures do not need a package-boundary contract.
    rules = { version: 1, packages: {} }
  }
  const graph = loadWorkspaceGraph(root, { rules })
  const identity = await graphIdentity(root, policy.maxFileReadBytes, graph)
  const filteredRules = { ...rules, packages: Object.fromEntries(Object.entries(rules.packages ?? {}).filter(([name]) => graph.packages.has(name))) }
  const boundaryIssues = validateBoundaryRules(graph, filteredRules)
  const { analyzeCoverageMap } = await import('./lib/coverage-map.mjs')
  const coverage = analyzeCoverageMap({ root, graph })
  // The parse cache is one file, so it is bounded by the single-file read
  // budget. `artifactCacheBytes` remains the separate on-disk artifact capacity.
  const cached = cache && policy.artifactReuse && existsSync(cacheFile)
    ? readImportGraphCache(cacheFile, policy.maxFileReadBytes)
    : undefined
  const reusable = cached?.identity === identity ? new Map(cached.records.map(record => [record[0], record])) : new Map()
  const files = [...new Set([...sourceFiles(root), ...graph.files])].sort()
  const toRelative = path => relative(root, path).split(sep).join('/')
  const nodes = new Set(files)
  const runtime = new Map(files.map(file => [file, []]))
  const typed = new Map(files.map(file => [file, []]))
  const dynamic = new Map(files.map(file => [file, []]))
  const external = new Map(files.map(file => [file, []]))
  const unresolved = []
  const violations = []
  const records = []
  let parsedFiles = 0
  let reusedFiles = 0

  for (const file of files) {
    const path = toRelative(file)
    const bytes = readBounded(file, policy.maxFileReadBytes)
    const hash = contentHash(bytes)
    let parsed = reusable.get(path)
    if (parsed?.[1] !== hash) parsed = undefined
    if (parsed === undefined) {
      parsedFiles += 1
      const result = await parseImports(bytes.toString('utf8'), file)
      parsed = [path, hash, result.staticEdges.map(edge => [edge.specifier, edge.typeOnly]), result.dynamicEdges.map(edge => edge.specifier)]
    } else {
      reusedFiles += 1
    }
    records.push(parsed)
    for (const [specifier, typeOnly] of parsed[2]) {
      const owner = graph.owners.get(file)
      if (specifier.startsWith('.')) {
        const resolved = resolveWorkspaceRelative(graph, specifier, file)
        const target = resolved.target
        if (target === undefined) {
          unresolved.push({ file: path, specifier })
          continue
        }
        ;(typeOnly ? typed : runtime).get(file).push(target)
        if (owner !== undefined && resolved.targetPackage !== undefined && owner !== resolved.targetPackage) {
          violations.push({ file: path, specifier, rule: 'package-relative-import' })
        }
        const rule = boundaryViolation(graph, file, owner, resolved.targetPackage, rules)
        if (rule !== undefined) violations.push({ file: path, specifier, rule })
      } else {
        external.get(file).push({ specifier, typeOnly })
        const resolved = resolveWorkspaceSpecifier(graph, specifier, { typeOnly })
        if (resolved?.error !== undefined) {
          if (graph.packages.has(packageName(specifier))) violations.push({ file: path, specifier, rule: resolved.error })
        } else if (resolved?.target !== undefined) {
          ;(typeOnly ? typed : runtime).get(file).push(resolved.target)
          const rule = boundaryViolation(graph, file, owner, resolved.targetPackage, rules)
          if (rule !== undefined) violations.push({ file: path, specifier, rule })
        }
      }
    }
    for (const specifier of parsed[3]) {
      if (specifier.startsWith('.')) {
        const resolved = resolveWorkspaceRelative(graph, specifier, file)
        const target = resolved.target
        if (target === undefined) unresolved.push({ file: path, specifier, kind: 'dynamic' })
        else {
          dynamic.get(file).push(target)
          const owner = graph.owners.get(file)
          if (owner !== undefined && resolved.targetPackage !== undefined && owner !== resolved.targetPackage) {
            violations.push({ file: path, specifier, rule: 'package-relative-import' })
          }
          const rule = boundaryViolation(graph, file, owner, resolved.targetPackage, rules)
          if (rule !== undefined) violations.push({ file: path, specifier, rule })
        }
      } else {
        const resolved = resolveWorkspaceSpecifier(graph, specifier, { dynamic: true })
        if (resolved?.error !== undefined && graph.packages.has(packageName(specifier))) {
          violations.push({ file: path, specifier, rule: resolved.error })
        } else if (resolved?.target !== undefined) {
          dynamic.get(file).push(resolved.target)
          const rule = boundaryViolation(graph, file, graph.owners.get(file), resolved.targetPackage, rules)
          if (rule !== undefined) violations.push({ file: path, specifier, rule })
        }
      }
    }
  }
  for (const issue of boundaryIssues) violations.push({ file: issue, specifier: 'workspace-boundaries.json', rule: 'workspace-entry' })
  const runtimeCycles = cycles([...nodes], runtime).map(component => component.map(toRelative).sort())
  const known = new Set(KNOWN_RUNTIME_CYCLES.map(cycle => [...cycle].sort().join('|')))
  const knownRuntimeCycles = runtimeCycles.filter(cycle => known.has(cycle.join('|')))
  const newRuntimeCycles = runtimeCycles.filter(cycle => !known.has(cycle.join('|')))
  const typeCycles = cycles([...nodes], typed).map(component => component.map(toRelative).sort())
  const dynamicCycles = cycles([...nodes], new Map([...dynamic].map(([file, targets]) => [file, targets.filter(target => nodes.has(target))])))
    .map(component => component.map(toRelative).sort())

  const reachable = start => {
    const seen = new Set()
    const queue = [resolve(root, start)]
    while (queue.length > 0) {
      const file = queue.pop()
      if (seen.has(file) || !nodes.has(file)) continue
      seen.add(file)
      queue.push(...(runtime.get(file) ?? []))
    }
    return seen
  }

  const forbidden = []
  for (const file of files) {
    for (const edge of external.get(file)) {
      if (edge.typeOnly) continue
      if (SSH_PACKAGES.test(edge.specifier) && !SSH_STATIC_ALLOWED.test(toRelative(file))) {
        forbidden.push({ file: toRelative(file), specifier: edge.specifier, rule: 'static-ssh' })
      }
    }
  }

  const hostReachable = reachable('src/index.ts')
  const optionalPeer = specifier => optionalPeerNames()
    .some(name => specifier === name || specifier.startsWith(`${name}/`))
  for (const file of hostReachable) {
    for (const edge of external.get(file)) {
      if (edge.typeOnly) continue
      if (optionalPeer(edge.specifier)) {
        forbidden.push({ file: toRelative(file), specifier: edge.specifier, rule: 'host-barrel-optional-peer' })
      }
    }
  }

  const runnerReachable = reachable('src/windows-runner.ts')
  const packageNodes = [...graph.packages.keys()].filter(name => name !== '@dsh-electron/dsh-plugin-multi-root-workspace')
  const packageAdjacency = new Map(packageNodes.map(name => [name, []]))
  for (const edge of [runtime, typed, dynamic]) {
    for (const [file, targets] of edge) {
      const from = graph.owners.get(file)
      if (from === undefined || !packageAdjacency.has(from)) continue
      for (const target of targets) {
        const to = graph.owners.get(target)
        if (to !== undefined && to !== from) packageAdjacency.get(from).push(to)
      }
    }
  }
  const packageCycles = cycles(packageNodes, packageAdjacency)
    .filter(component => component.length > 1 || (packageAdjacency.get(component[0]) ?? []).includes(component[0]))
    .map(component => component.sort())
  for (const component of packageCycles) {
    violations.push({ file: component.join(', '), specifier: component.join('|'), rule: 'package-cycle' })
  }
  const runtimeReachable = start => {
    const seen = new Set()
    const queue = [start]
    while (queue.length > 0) {
      const file = queue.pop()
      if (seen.has(file)) continue
      seen.add(file)
      queue.push(...(runtime.get(file) ?? []))
    }
    return seen
  }
  for (const [name, workspacePackage] of graph.packages) {
    const declarations = new Set(Object.keys({ ...workspacePackage.manifest.dependencies, ...workspacePackage.manifest.devDependencies, ...workspacePackage.manifest.peerDependencies, ...workspacePackage.manifest.optionalDependencies }))
    for (const start of name === '@dsh-electron/dsh-plugin-multi-root-workspace' ? [] : workspacePackage.files) {
      for (const edge of external.get(start) ?? []) {
        if (isBuiltin(edge.specifier) || edge.specifier.startsWith('node:')) continue
        const dependency = packageName(edge.specifier)
        if (!declarations.has(dependency) && !graph.packages.has(dependency)) {
          violations.push({ file: relative(root, start).split(sep).join('/'), specifier: edge.specifier, rule: 'peer-declaration' })
        }
      }
      for (const file of name === '@dsh-electron/dsh-plugin-multi-root-workspace' ? [] : runtimeReachable(start)) {
        for (const edge of external.get(file) ?? []) {
          if (edge.typeOnly) continue
          if (SSH_PACKAGES.test(edge.specifier) && name !== '@dsh-electron/dsh-plugin-multi-root-workspace') {
            violations.push({ file: relative(root, file).split(sep).join('/'), specifier: edge.specifier, rule: 'package-static-ssh' })
          }
          if (isBuiltin(edge.specifier) && (rules.packages[name]?.environment === 'universal' || relative(root, file).split(sep).join('/').includes('/client/'))) {
            violations.push({ file: relative(root, file).split(sep).join('/'), specifier: edge.specifier, rule: 'client-node-builtin' })
          }
        }
      }
    }
  }
  for (const file of runnerReachable) {
    for (const edge of external.get(file)) {
      if (!edge.typeOnly && !isBuiltin(edge.specifier)) {
        forbidden.push({ file: toRelative(file), specifier: edge.specifier, rule: 'runner-external' })
      }
    }
  }

  const clientReachable = reachable('src/client/index.ts')
  for (const file of clientReachable) {
    for (const edge of external.get(file)) {
      if (!edge.typeOnly && isBuiltin(edge.specifier)) {
        forbidden.push({ file: toRelative(file), specifier: edge.specifier, rule: 'client-node-builtin' })
      }
    }
  }

  if (cache) {
    const fullHit = parsedFiles === 0
    writeImportGraphCache(cacheFile, { version: 1, identity, records, hitCount: fullHit ? (cached?.hitCount ?? 0) + 1 : 0 }, policy.maxFileReadBytes)
  }

  return {
    files: files.length,
    cache: { hit: parsedFiles === 0, parsedFiles, reusedFiles, hitCount: cached?.hitCount ?? 0 },
    runtimeCycles,
    knownRuntimeCycles,
    newRuntimeCycles,
    typeCycles,
    dynamicCycles,
    unresolved,
    forbidden,
    violations,
    packageCycles,
    workspacePackages: [...graph.packages.keys()].sort(),
    coverage,
    hostReachable: hostReachable.size,
    clientReachable: clientReachable.size,
    runnerReachable: runnerReachable.size,
    entries: entries ?? ['src/index.ts', 'src/client/index.ts', 'src/windows-runner.ts'],
  }
}

/**
 * Human-readable report for one analysis.
 * @param analysis - result of `analyzeImportGraph`.
 * @returns whether the gate passed.
 */
export function report(analysis) {
  const failures = []
  for (const cycle of analysis.knownRuntimeCycles) console.log(`[imports] known runtime cycle (recorded in the dependency reference): ${cycle.join(' -> ')}`)
  for (const cycle of analysis.newRuntimeCycles) failures.push(`new runtime import cycle: ${cycle.join(' -> ')}`)
  for (const item of analysis.unresolved) failures.push(`${item.file}: unresolved relative import ${item.specifier}`)
  for (const item of analysis.forbidden) failures.push(`${item.file}: ${item.rule} (${item.specifier})`)
  for (const item of analysis.violations) failures.push(`${item.file}: ${item.rule} (${item.specifier})`)
  for (const issue of analysis.coverage.issues) failures.push(`${issue} (coverage-map)`)
  for (const cycle of analysis.typeCycles) console.log(`[imports] type-only cycle (not a runtime edge): ${cycle.join(' <-> ')}`)
  if (failures.length > 0) {
    for (const failure of failures) console.error(`[imports] FAIL ${failure}`)
    console.error(`[imports] ${failures.length} violation(s)`)
    return false
  }
  console.log(`[imports] ${analysis.files} source files; ${analysis.hostReachable} host-barrel, ${analysis.clientReachable} browser, ${analysis.runnerReachable} runner modules reachable`)
  console.log(`[imports] cache ${analysis.cache.hit ? 'hit' : 'miss'}: ${analysis.cache.reusedFiles} reused, ${analysis.cache.parsedFiles} parsed`)
  if (analysis.typeCycles.length > 0) console.log(`[imports] ${analysis.typeCycles.length} type-only component(s), no unchecked runtime cycle`)
  console.log('[imports] no new runtime cycle, unresolved import, static SSH import, or optional-peer leak')
  return true
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const analysis = await analyzeImportGraph()
  if (process.argv.includes('--json')) console.log(JSON.stringify(analysis, null, 2))
  else if (!report(analysis)) process.exitCode = 1
}
