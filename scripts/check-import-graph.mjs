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
 * Type-only imports and `typeof import()` queries are erased at runtime and do
 * not count as runtime edges; dynamic `import()` edges are reported separately
 * because they are deferred by design.
 *
 * @module scripts/check-import-graph
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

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

/** A relative import that resolves to no source file. */
export class UnresolvedImport extends Error {}

/**
 * Parse one source file into import edges.
 * @param source - TypeScript source text.
 * @param fileName - path used for script-kind detection and diagnostics.
 * @returns `{ staticEdges, dynamicEdges }`; each edge is `{ specifier, typeOnly }`.
 */
export function parseImports(source, fileName) {
  const scriptKind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind)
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
    }
  }

  const visit = node => {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)) {
      staticEdges.push({ specifier: node.argument.literal.text, typeOnly: true })
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) {
      dynamicEdges.push({ specifier: node.arguments[0].text, typeOnly: false })
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(file, visit)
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
  return files
}

/**
 * Analyze the graph rooted at `src/`.
 * @param options - repository root and entry files.
 * @returns nodes, runtime/type edges, cycles, unresolved imports and violations.
 */
export function analyzeImportGraph({ root = REPO_ROOT, entries } = {}) {
  const files = sourceFiles(root)
  const toRelative = path => relative(root, path).split(sep).join('/')
  const nodes = new Set(files)
  const runtime = new Map(files.map(file => [file, []]))
  const typed = new Map(files.map(file => [file, []]))
  const dynamic = new Map(files.map(file => [file, []]))
  const external = new Map(files.map(file => [file, []]))
  const unresolved = []

  for (const file of files) {
    const { staticEdges, dynamicEdges } = parseImports(readFileSync(file, 'utf8'), file)
    for (const edge of staticEdges) {
      if (edge.specifier.startsWith('.')) {
        const target = resolveRelative(edge.specifier, file)
        if (target === undefined) {
          unresolved.push({ file: toRelative(file), specifier: edge.specifier })
          continue
        }
        ;(edge.typeOnly ? typed : runtime).get(file).push(target)
      } else {
        external.get(file).push({ specifier: edge.specifier, typeOnly: edge.typeOnly })
      }
    }
    for (const edge of dynamicEdges) {
      if (!edge.specifier.startsWith('.')) continue
      const target = resolveRelative(edge.specifier, file)
      if (target === undefined) unresolved.push({ file: toRelative(file), specifier: edge.specifier, kind: 'dynamic' })
      else dynamic.get(file).push(target)
    }
  }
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
  const optionalPeer = specifier => [...OPTIONAL_PEERS].some(name => specifier === name || specifier.startsWith(`${name}/`))
  for (const file of hostReachable) {
    for (const edge of external.get(file)) {
      if (edge.typeOnly) continue
      if (optionalPeer(edge.specifier)) {
        forbidden.push({ file: toRelative(file), specifier: edge.specifier, rule: 'host-barrel-optional-peer' })
      }
    }
  }

  const runnerReachable = reachable('src/windows-runner.ts')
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

  return {
    files: files.length,
    runtimeCycles,
    knownRuntimeCycles,
    newRuntimeCycles,
    typeCycles,
    dynamicCycles,
    unresolved,
    forbidden,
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
  for (const cycle of analysis.typeCycles) console.log(`[imports] type-only cycle (not a runtime edge): ${cycle.join(' <-> ')}`)
  if (failures.length > 0) {
    for (const failure of failures) console.error(`[imports] FAIL ${failure}`)
    console.error(`[imports] ${failures.length} violation(s)`)
    return false
  }
  console.log(`[imports] ${analysis.files} source files; ${analysis.hostReachable} host-barrel, ${analysis.clientReachable} browser, ${analysis.runnerReachable} runner modules reachable`)
  if (analysis.typeCycles.length > 0) console.log(`[imports] ${analysis.typeCycles.length} type-only component(s), no unchecked runtime cycle`)
  console.log('[imports] no new runtime cycle, unresolved import, static SSH import, or optional-peer leak')
  return true
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const analysis = analyzeImportGraph()
  if (process.argv.includes('--json')) console.log(JSON.stringify(analysis, null, 2))
  else if (!report(analysis)) process.exitCode = 1
}
