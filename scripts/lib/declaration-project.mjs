/** Keep each incremental compiler's raw tree paired with its own build info. */
import { cpSync, existsSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { computeDirectoryDigest } from './artifact-store.mjs'

// Incremental tsc can retain the old spelling even when the source was
// renamed. Compare directory entries, since existsSync accepts either case.
function spellingChanged(root, output) {
  if (ts.sys.useCaseSensitiveFileNames) return false
  const key = ts.createGetCanonicalFileName(false)
  const previous = new Map(readdirSync(output, { recursive: true }).map(file => [key(file), file]))
  for (const file of readdirSync(join(root, 'src'), { recursive: true })) {
    const declaration = file.replace(/\.tsx?$/, '.d.ts')
    const old = previous.get(key(declaration))
    if (old !== undefined && old !== declaration) return true
  }
  return false
}

// A source may still exist after its last import disappears. Use the
// successful incremental program, including files unchanged in this emit.
function pruneDetached(output, info) {
  const { fileNames, options } = JSON.parse(readFileSync(info, 'utf8'))
  // Build info records compiler path keys, even for mixed-case TSX files.
  const key = ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames)
  const sources = new Set(fileNames.map(file => key(resolve(dirname(info), file))))
  const rootDir = resolve(dirname(info), options.rootDir)
  function prune(directory, source) {
    let empty = true
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (prune(file, join(source, entry.name))) {
          rmdirSync(file)
          continue
        }
      } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
        const base = key(join(source, entry.name.slice(0, -5)))
        if (!sources.has(base + '.ts') && !sources.has(base + '.tsx')) {
          rmSync(file)
          continue
        }
      }
      empty = false
    }
    return empty
  }
  prune(output, rootDir)
}

export async function emitProject(root, name, compile) {
  const cache = join(root, 'node_modules', '.cache', 'types', 'emit-' + name)
  const output = join(cache, 'raw')
  const info = join(cache, 'project.tsbuildinfo')
  const stamp = join(cache, 'complete')
  // Exclude the stamp itself from both digests. An interrupted or failed
  // compile leaves the project unsealed, forcing only this lane cold.
  const previous = existsSync(stamp) ? readFileSync(stamp, 'utf8') : undefined
  rmSync(stamp, { force: true })
  if (!previous || !existsSync(info) || !existsSync(output)
    || previous !== await computeDirectoryDigest(cache) || spellingChanged(root, output)) {
    rmSync(cache, { recursive: true, force: true })
  }
  const result = await compile(['-p', 'tsconfig.' + name + '.json', '--pretty', 'false',
    '--outDir', output, '--tsBuildInfoFile', info])
  if (result.code !== 0) return result
  pruneDetached(output, info)
  writeFileSync(stamp, await computeDirectoryDigest(cache))
  return result
}

export function publishProjects(root, names) {
  const types = join(root, 'lib', 'types')
  rmSync(types, { recursive: true, force: true })
  // Preserve cold emit precedence even when only host emitted a shared file.
  for (const name of names) {
    cpSync(join(root, 'node_modules', '.cache', 'types', 'emit-' + name, 'raw'), types, { recursive: true })
  }
}
