/**
 * Host-supplied Koffi loader for the native IPC adapter.
 *
 * Koffi is provided by the DSH host and is never a dependency of this package.
 * The resolution order matches the proven host loader used by the legacy
 * authority transport: DSH_KOFFI_PATH, the dsh-fs-local anchor, the host entry,
 * then Desktop runtime directories. There is no package-local fallback, so a
 * second native image is never loaded beside the host copy.
 *
 * The loader exposes only the calls the transport needs and validates every
 * value it receives instead of asserting module types.
 */

import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** A callable FFI function exposed by Koffi. */
export type KoffiCallable = (...args: readonly unknown[]) => unknown

/** A Koffi type: a C type spelling or an opaque descriptor from struct/array. */
export type KoffiType = string | { readonly __mrwKoffiType: unknown }

/** Subset of a Koffi library used by the native transport. */
export interface KoffiLibrary {
  /**
   * Declares a function by full C prototype.
   *
   * @param prototype C declaration such as `int fcntl(int fd, int cmd, ...)`
   * @returns the callable function
   */
  func(prototype: string): KoffiCallable
  /**
   * Declares a function by name, return type and argument types.
   *
   * @param name C symbol name
   * @param result C return type
   * @param args C argument types
   * @returns the callable function
   */
  func(name: string, result: string, args: readonly KoffiType[]): KoffiCallable
}

/** Subset of the host Koffi module used by the native transport. */
export interface KoffiModule {
  /**
   * Loads a shared library.
   *
   * @param path library path
   * @returns the library handle
   */
  load(path: string): KoffiLibrary
  /**
   * Builds a struct type descriptor.
   *
   * @param definition field names mapped to Koffi types
   * @returns an opaque type descriptor
   */
  struct(definition: Record<string, KoffiType>): KoffiType
  /**
   * Builds a fixed-length array type descriptor.
   *
   * @param type element type
   * @param length element count
   * @returns an opaque type descriptor
   */
  array(type: string, length: number): KoffiType
}

type RawRecord = Record<string, unknown>

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bindCallable(owner: object, value: unknown, what: string): KoffiCallable {
  if (typeof value !== 'function') throw new Error(what + ' is not callable in the host Koffi copy')
  return (...args: readonly unknown[]): unknown => Reflect.apply(value, owner, args)
}

function opaqueType(raw: unknown): KoffiType {
  return { __mrwKoffiType: raw }
}

function rawType(type: KoffiType): unknown {
  return typeof type === 'string' ? type : type.__mrwKoffiType
}

class HostLibrary implements KoffiLibrary {
  private readonly raw: RawRecord
  private readonly call: KoffiCallable

  constructor(raw: RawRecord) {
    this.raw = raw
    this.call = bindCallable(raw, raw['func'], 'koffi library func')
  }

  func(prototype: string): KoffiCallable
  func(name: string, result: string, args: readonly KoffiType[]): KoffiCallable
  func(nameOrPrototype: string, result?: string, args?: readonly KoffiType[]): KoffiCallable {
    const declared = result === undefined
      ? this.call(nameOrPrototype)
      : this.call(nameOrPrototype, result, (args ?? []).map(rawType))
    if (typeof declared !== 'function') throw new Error('koffi did not return a callable for ' + nameOrPrototype)
    return (...callArgs: readonly unknown[]): unknown => Reflect.apply(declared, undefined, callArgs)
  }
}

class HostKoffi implements KoffiModule {
  private readonly raw: RawRecord
  private readonly loadCall: KoffiCallable
  private readonly structCall: KoffiCallable | undefined
  private readonly arrayCall: KoffiCallable | undefined

  constructor(raw: RawRecord) {
    this.raw = raw
    this.loadCall = bindCallable(raw, raw['load'], 'koffi.load')
    this.structCall = typeof raw['struct'] === 'function' ? bindCallable(raw, raw['struct'], 'koffi.struct') : undefined
    this.arrayCall = typeof raw['array'] === 'function' ? bindCallable(raw, raw['array'], 'koffi.array') : undefined
  }

  load(path: string): KoffiLibrary {
    const library = this.loadCall(path)
    if (!isRecord(library) || typeof library['func'] !== 'function') {
      throw new Error('koffi.load did not return a library with func for ' + path)
    }
    return new HostLibrary(library)
  }

  struct(definition: Record<string, KoffiType>): KoffiType {
    if (this.structCall === undefined) throw new Error('the host Koffi copy does not expose struct()')
    const raw: Record<string, unknown> = {}
    for (const [key, type] of Object.entries(definition)) raw[key] = rawType(type)
    return opaqueType(this.structCall(raw))
  }

  array(type: string, length: number): KoffiType {
    if (this.arrayCall === undefined) throw new Error('the host Koffi copy does not expose array()')
    return opaqueType(this.arrayCall(type, length))
  }
}

type Candidate = {
  readonly source: string
  readonly entry: string
  readonly directory: boolean
}

const ownRequire = createRequire(import.meta.url)

function pickKoffi(candidate: unknown): HostKoffi | undefined {
  let current: unknown = candidate
  for (let depth = 0; depth < 3; depth += 1) {
    if (!isRecord(current)) return undefined
    if (typeof current['load'] === 'function') return new HostKoffi(current)
    current = current['default']
  }
  return undefined
}

function resolveFrom(parent: string, specifier: string): string | undefined {
  try {
    return createRequire(parent).resolve(specifier)
  } catch {
    return undefined
  }
}

function resourcesRoots(): string[] {
  const roots: string[] = []
  const resources: unknown = (process as { resourcesPath?: unknown }).resourcesPath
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
    const picked = pickKoffi(loaded)
    if (picked !== undefined) return picked
  } catch (error) {
    failure = error
  }
  const sibling = siblingEntry(candidate)
  if (sibling !== undefined) {
    try {
      const loaded: unknown = ownRequire(sibling)
      const picked = pickKoffi(loaded)
      if (picked !== undefined) return picked
    } catch (error) {
      failure = error
    }
  }
  if (failure !== undefined) throw failure
  return undefined
}

async function loadAsyncFrom(candidate: Candidate): Promise<HostKoffi | undefined> {
  let failure: unknown
  try {
    const loaded: unknown = await import(pathToFileURL(candidate.entry).href)
    const picked = pickKoffi(loaded)
    if (picked !== undefined) return picked
  } catch (error) {
    failure = error
  }
  const sibling = siblingEntry(candidate)
  if (sibling !== undefined) {
    try {
      const loaded: unknown = await import(pathToFileURL(sibling).href)
      const picked = pickKoffi(loaded)
      if (picked !== undefined) return picked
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
  return new Error('the host Koffi copy is unavailable (tried ' + routes + ')' + cause
    + '. Koffi is an optional peer provided by DSH; reinstall the runtime, or set DSH_KOFFI_PATH to a koffi package directory.')
}

let cached: { readonly override: string; readonly koffi: KoffiModule } | undefined

function overrideKey(): string {
  return process.env.DSH_KOFFI_PATH?.trim() ?? ''
}

/**
 * Loads the host Koffi copy lazily and caches the first working route.
 *
 * @returns the validated Koffi module subset
 */
export async function loadHostKoffi(): Promise<KoffiModule> {
  const override = overrideKey()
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
  for (const candidate of tried) {
    try {
      const koffi = await loadAsyncFrom(candidate)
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
