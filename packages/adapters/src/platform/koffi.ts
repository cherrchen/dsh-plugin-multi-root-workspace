/**
 * Lazily resolved host copy of Koffi for Darwin attribute-list calls.
 *
 * Koffi is supplied by the host runtime, never by this package: a package-local
 * native copy beside the host image can SIGBUS on darwin-arm64. Resolution
 * follows the host installation and this source tree; a missing copy is
 * reported, never papered over.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/platform/koffi
 */

import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Values this adapter passes to bound native functions. */
export type KoffiValue = number | string | Buffer | null

/** One Koffi-bound native function returning an integer status. */
export type KoffiFunction = (...args: readonly KoffiValue[]) => number

/** Koffi shared-library handle used by the platform adapters. */
export interface KoffiLibrary {
  /**
   * Bind a native function by C prototype.
   * @param prototype - Koffi prototype string.
   * @returns the bound function.
   */
  func(prototype: string): KoffiFunction
}

/** Minimal host Koffi module surface this adapter consumes. */
export interface HostKoffi {
  /**
   * Load a shared library by absolute path or name.
   * @param name - library path or name.
   * @returns the library handle.
   */
  load(name: string): KoffiLibrary

  /**
   * Read the last native errno recorded by Koffi.
   * @returns the positive errno value, or 0 when none is pending.
   */
  errno(): number
}

interface Candidate {
  readonly source: string
  readonly entry: string
  readonly directory: boolean
}

interface KoffiShape {
  load?: unknown
  errno?: unknown
  default?: unknown
}

const ownRequire = createRequire(import.meta.url)

function isHostKoffi(value: KoffiShape): value is KoffiShape & HostKoffi {
  return typeof value.load === 'function' && typeof value.errno === 'function'
}

function pick(candidate: unknown): HostKoffi | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined
  let current = candidate as KoffiShape
  for (let depth = 0; depth < 3; depth += 1) {
    if (isHostKoffi(current)) return current
    const next = current.default
    if (typeof next !== 'object' || next === null) return undefined
    current = next as KoffiShape
  }
  return undefined
}

function resolveFrom(parent: string, specifier: string): string | undefined {
  try {
    return createRequire(parent).resolve(specifier)
  } catch {
    /* the candidate anchor does not resolve this specifier; try the next route */
    return undefined
  }
}

function resourcesRoots(): string[] {
  const roots: string[] = []
  const resources = (process as NodeJS.Process & { resourcesPath?: unknown }).resourcesPath
  if (typeof resources === 'string' && resources !== '') roots.push(resources)
  const executable = dirname(process.execPath)
  roots.push(join(executable, '..', 'Resources'), join(executable, '..', 'resources'), join(executable, 'resources'))
  return [...new Set(roots)]
}

function candidates(): Candidate[] {
  const list: Candidate[] = []
  const seen = new Set<string>()
  const add = (source: string, entry: string | undefined, directory = false): void => {
    if (entry === undefined || entry === '' || seen.has(entry)) return
    seen.add(entry)
    list.push({ source, entry, directory })
  }
  const override = process.env.DSH_KOFFI_PATH?.trim()
  if (override !== undefined && override !== '') {
    const path = isAbsolute(override) ? override : resolve(override)
    const directory = statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
    add('DSH_KOFFI_PATH', path, directory)
    add('DSH_KOFFI_PATH/index.cjs', join(path, 'index.cjs'))
    add('DSH_KOFFI_PATH/index.js', join(path, 'index.js'))
  }
  const anchor = resolveFrom(import.meta.url, '@deepseek-ai/dsh-fs-local/package.json')
  if (anchor !== undefined) add('dsh-fs-local anchor', resolveFrom(anchor, 'koffi'))
  add('source tree', resolveFrom(import.meta.url, 'koffi'))
  const hostEntry = process.argv[1]
  if (hostEntry !== undefined && hostEntry !== '') add('host entry', resolveFrom(pathToFileURL(hostEntry).href, 'koffi'))
  for (const root of resourcesRoots()) {
    add('dsh runtime', join(root, 'dsh', 'node_modules', 'koffi', 'index.cjs'))
    for (const tree of ['app.asar', 'app.asar.unpacked', 'app']) {
      add(tree + ' runtime', join(root, tree, 'dsh', 'node_modules', 'koffi', 'index.cjs'))
    }
  }
  return list
}

function siblingEntry(candidate: Candidate): string | undefined {
  const sibling = candidate.directory
    ? join(candidate.entry, 'index.js')
    : join(dirname(candidate.entry), 'index.js')
  return sibling === candidate.entry ? undefined : sibling
}

function loadSyncFrom(candidate: Candidate): HostKoffi | undefined {
  let failure: unknown
  try {
    const loaded: unknown = ownRequire(candidate.entry)
    const cjs = pick(loaded)
    if (cjs !== undefined) return cjs
  } catch (error) {
    failure = error
  }
  const esm = siblingEntry(candidate)
  if (esm !== undefined) {
    try {
      const loaded: unknown = ownRequire(esm)
      const sibling = pick(loaded)
      if (sibling !== undefined) return sibling
    } catch (error) {
      failure = error
    }
  }
  if (failure !== undefined) throw failure
  return undefined
}

function unavailable(tried: readonly Candidate[], lastError: unknown): Error {
  const routes = tried.length === 0
    ? 'no route'
    : tried.map(candidate => candidate.source + ' (' + candidate.entry + ')').join(', ')
  const cause = lastError instanceof Error ? ': ' + lastError.message : ''
  return new Error("the host's Koffi copy is unavailable (tried " + routes + ')' + cause
    + '. Koffi is an optional host peer; reinstall the runtime or set DSH_KOFFI_PATH.')
}

let cached: { readonly override: string; readonly koffi: HostKoffi } | undefined

/**
 * Load the host's Koffi copy synchronously, caching the first usable candidate.
 * @returns the host Koffi module.
 * @throws {Error} when no candidate route exposes callable load and errno functions.
 */
export function loadHostKoffiSync(): HostKoffi {
  const override = process.env.DSH_KOFFI_PATH?.trim() ?? ''
  if (cached?.override === override) return cached.koffi
  const tried = candidates()
  let lastError: unknown
  for (const candidate of tried) {
    try {
      const koffi = loadSyncFrom(candidate)
      if (koffi !== undefined) {
        cached = { override, koffi }
        return koffi
      }
    } catch (error) {
      lastError = error
    }
  }
  throw unavailable(tried, lastError)
}
