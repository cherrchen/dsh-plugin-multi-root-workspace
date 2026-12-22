/**
 * Deterministic build metafile emission for the production bundle faces.
 *
 * The bundler plugin only reads the finished output graph (`generateBundle`),
 * normalizes module ids to repository-relative POSIX paths and writes one
 * timestamp-free JSON document per face under `.engineering/metafile/`.
 * It never mutates chunk code or emits production assets, so emitted bytes
 * stay identical.
 *
 * @module scripts/lib/build-metafile
 */

import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root (this file lives in `scripts/lib/`). */
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const DEFAULT_METAFILE_ROOT = join(REPO_ROOT, '.engineering', 'metafile')
export const METAFILE_FACES = Object.freeze(['host', 'wsl-bridge', 'client'])

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Canonical JSON: recursively sorted object keys, declarative array order. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Deterministic digest of a metafile body (everything except its own digest).
 * @param metafile - parsed metafile document.
 * @returns lowercase hex sha256.
 */
export function computeMetafileDigest(metafile) {
  if (metafile === null || typeof metafile !== 'object' || Array.isArray(metafile)) {
    throw new Error('[build-metafile] metafile must be a JSON object')
  }
  const { digest: _digest, ...body } = metafile
  return sha256Hex(canonicalJson(body))
}

function sortStrings(values) {
  return [...new Set(values)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function normalizeModuleId(rawId, root) {
  if (typeof rawId !== 'string' || rawId === '') return 'virtual:empty'
  if (rawId.startsWith('\0')) return `virtual:${rawId.slice(1) || 'module'}`
  const rootPosix = root.replace(/\\/gu, '/').replace(/\/+$/u, '')
  let value = rawId.replace(/\\/gu, '/')
  if (value === rootPosix) return '.'
  if (value.startsWith(`${rootPosix}/`)) {
    value = value.slice(rootPosix.length + 1)
  } else if (value.toLowerCase().startsWith(`${rootPosix.toLowerCase()}/`)) {
    value = value.slice(rootPosix.length + 1)
  }
  // pnpm's virtual store suffix is machine-local; collapse it to a stable
  // package path while keeping the package identity.
  value = value.replace(/(^|\/)node_modules\/\.pnpm\/[^/]+\/node_modules\//gu, '$1node_modules/')
  if (value.startsWith('/') || /^[A-Za-z]:\//u.test(value)) {
    const marker = value.indexOf('/node_modules/')
    if (marker >= 0) value = `node_modules/${value.slice(marker + '/node_modules/'.length)}`
    else value = `external:${basename(value)}`
  }
  return value
}

function sortObject(entries) {
  return Object.fromEntries(Object.keys(entries).sort().map(key => [key, entries[key]]))
}

/**
 * Create a tsdown/rolldown plugin that writes one metafile per engine face.
 *
 * @param {'host'|'wsl-bridge'|'client'} face - engine face name.
 * @param options - `{ root, metafileRoot }`.
 * @returns plugin object.
 */
export function buildMetafilePlugin(face, {
  root = REPO_ROOT,
  metafileRoot = join(root, '.engineering', 'metafile'),
} = {}) {
  if (!METAFILE_FACES.includes(face)) throw new Error(`[build-metafile] unknown face ${JSON.stringify(face)}`)
  const rootAbs = root
  return {
    name: `dsh-build-metafile-${face}`,
    generateBundle: {
      order: 'post',
      handler(_outputOptions, bundle) {
        const chunkFiles = new Map()
        for (const item of Object.values(bundle ?? {})) {
          if (item?.type === 'chunk' && typeof item.fileName === 'string') chunkFiles.set(item.fileName, item)
        }
        const mapModuleReference = (specifier) => {
          if (typeof specifier !== 'string') return String(specifier)
          const bare = specifier.startsWith('./') ? specifier.slice(2) : specifier
          if (chunkFiles.has(specifier)) return `lib/${specifier}`
          if (chunkFiles.has(bare)) return `lib/${bare}`
          return specifier
        }

        const entries = {}
        const chunks = {}
        const modules = []
        const externalImports = []

        for (const chunk of [...chunkFiles.values()].sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0))) {
          const file = `lib/${chunk.fileName}`
          const moduleIds = sortStrings((chunk.moduleIds ?? []).map(id => normalizeModuleId(id, rootAbs)))
          const imports = sortStrings((chunk.imports ?? []).map(mapModuleReference))
          const dynamicImports = sortStrings((chunk.dynamicImports ?? []).map(mapModuleReference))
          const exports = sortStrings(chunk.exports ?? [])
          const facadeModuleId = typeof chunk.facadeModuleId === 'string'
            ? normalizeModuleId(chunk.facadeModuleId, rootAbs) : null

          chunks[file] = {
            type: 'chunk',
            isEntry: chunk.isEntry === true,
            isDynamicEntry: chunk.isDynamicEntry === true,
            facadeModuleId,
            imports,
            dynamicImports,
            moduleIds,
            exports,
          }

          if (chunk.isEntry === true) {
            let entryName = chunk.name !== undefined && chunk.name !== '' ? chunk.name : basename(chunk.fileName, posix.extname(chunk.fileName))
            if (entries[entryName] !== undefined) entryName = `${entryName}:${chunk.fileName}`
            entries[entryName] = {
              file,
              modules: moduleIds,
              imports,
              dynamicImports,
              exports,
            }
          }

          for (const rawId of chunk.moduleIds ?? []) {
            const id = normalizeModuleId(rawId, rootAbs)
            const rendered = chunk.modules?.[rawId]
            const info = this.getModuleInfo(rawId)
            modules.push({
              id,
              chunk: file,
              renderedLength: typeof rendered?.renderedLength === 'number' ? rendered.renderedLength : 0,
              moduleType: typeof info?.moduleType === 'string' && info.moduleType !== '' ? info.moduleType : 'js',
            })
          }

          for (const specifier of chunk.imports ?? []) {
            if (chunkFiles.has(specifier) || chunkFiles.has(specifier.startsWith('./') ? specifier.slice(2) : specifier)) continue
            externalImports.push({ from: file, specifier: String(specifier), type: 'static' })
          }
          for (const specifier of chunk.dynamicImports ?? []) {
            if (chunkFiles.has(specifier) || chunkFiles.has(specifier.startsWith('./') ? specifier.slice(2) : specifier)) continue
            externalImports.push({ from: file, specifier: String(specifier), type: 'dynamic' })
          }
        }

        modules.sort((left, right) => {
          if (left.chunk !== right.chunk) return left.chunk < right.chunk ? -1 : 1
          if (left.id !== right.id) return left.id < right.id ? -1 : 1
          return 0
        })
        const dedupedModules = []
        const seenModules = new Set()
        for (const module of modules) {
          const key = `${module.chunk}\0${module.id}`
          if (seenModules.has(key)) continue
          seenModules.add(key)
          dedupedModules.push(module)
        }
        const externalKeys = new Set()
        const sortedExternalImports = externalImports
          .sort((left, right) => {
            if (left.from !== right.from) return left.from < right.from ? -1 : 1
            if (left.specifier !== right.specifier) return left.specifier < right.specifier ? -1 : 1
            return left.type < right.type ? -1 : left.type > right.type ? 1 : 0
          })
          .filter(item => {
            const key = `${item.from}\0${item.specifier}\0${item.type}`
            if (externalKeys.has(key)) return false
            externalKeys.add(key)
            return true
          })

        const sortedEntries = sortObject(entries)
        const sortedChunks = sortObject(chunks)
        const target = join(metafileRoot, `${face}.json`)
        const payload = {
          schema: 1,
          face,
          entries: sortedEntries,
          chunks: sortedChunks,
          modules: dedupedModules,
          externalImports: sortedExternalImports,
        }
        const metafile = { ...payload, digest: computeMetafileDigest(payload) }
        mkdirSync(metafileRoot, { recursive: true })
        const temporary = `${target}.${process.pid}.tmp`
        try {
          writeFileSync(temporary, `${JSON.stringify(metafile, null, 2)}\n`)
          renameSync(temporary, target)
        } finally {
          rmSync(temporary, { force: true })
        }
      },
    },
  }
}
