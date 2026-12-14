/**
 * The optional SessionData provider an installed Host publishes for the
 * `0.3.0` projection registry.
 *
 * The SSH environment's isolated Context mounts `SessionProjectionRegistry`
 * because `SandboxPolicyService` injects it; from `0.3.0` that registry also
 * requires `ctx.sessionData`, so a stack without a provider stays inactive.
 * `PersistedSessionDataService` is the upstream provider that needs no
 * persistence backend: without one it keeps the data in memory, which is all
 * this permission/geometry seam needs. Releases before the session-data split
 * publish no such package and their registry activates alone, so absence is
 * the older generation rather than a broken installation.
 *
 * Generation policy lives here, not in the SSH lifecycle. The same-release
 * installation check and the generation probe are separate and both
 * structural — no package-version strings are compared. The provider belongs
 * to this Host only when the Host's own `dsh-base` manifest declares it; the
 * resolved module must then publish the class whose prototype inherits the
 * Host's own `SessionDataService`. A newer SSH package's peer edge can leave a
 * copy of the package in an older installation's virtual store: that copy
 * fails its own imports against the old `dsh-session` and is treated as the
 * older, provider-less generation, exactly like a Host that never published
 * the package.
 * @module
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const HOST_PACKAGE = '@deepseek-ai/dsh'
const BASE_PACKAGE = '@deepseek-ai/dsh-base'
const PROVIDER_PACKAGE = '@deepseek-ai/dsh-session-data-persisted'
const SESSION_DATA_PACKAGE = '@deepseek-ai/dsh-session-data'

/** The parts of a package manifest this module reads; nothing here is a version comparison. */
interface PackageManifest {
  readonly name?: unknown
  readonly version?: unknown
  readonly dependencies?: Record<string, string>
}

/** Where the installed Host publishes its SessionData provider. */
export interface SessionDataInstallation {
  /** Resolved module entry of the provider inside the Host's own installation. */
  readonly entry: string
  /**
   * Whether the Host's own `dsh-base` manifest declares the package. A declared
   * package that cannot import is a broken installation; an anchor-only entry
   * (no readable `dsh-base` manifest) may still be a stray copy and falls back
   * to the older generation instead.
   */
  readonly declaredByHost: boolean
}

/**
 * What the installed Host publishes for the projection registry's
 * `sessionData` injection.
 *
 * `legacy` is the pre-split generation: no provider is part of this Host
 * installation. `provider` carries the service class to mount. `inconsistent`
 * means the Host declares the package but its module does not publish the
 * expected generation; the caller decides the user-facing failure.
 */
export type SessionDataGeneration =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'provider'; readonly service: unknown }
  | { readonly kind: 'inconsistent'; readonly detail: string }

function manifestAt(path: string): PackageManifest | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PackageManifest
  } catch {
    return undefined
  }
}

/** Resolve the installed Host package and its `dsh-base` manifest through the Host anchor. */
function hostManifestPaths(): { readonly hostEntry: string; readonly baseManifestPath: string | undefined } | undefined {
  let hostEntry: string
  try {
    hostEntry = createRequire(import.meta.url).resolve(`${HOST_PACKAGE}/package.json`)
  } catch {
    return undefined
  }
  let baseManifestPath: string | undefined
  try {
    baseManifestPath = createRequire(hostEntry).resolve(`${BASE_PACKAGE}/package.json`)
  } catch {
    baseManifestPath = undefined
  }
  return { hostEntry, baseManifestPath }
}

/**
 * The same-release installation check, without version strings: the provider
 * is part of this Host only when the Host's own `dsh-base` manifest declares
 * it. An older Host never declares a package it does not publish, so a newer
 * SSH package's peer edge in its virtual store cannot qualify.
 * @returns the resolved provider entry, or undefined for the older generation.
 */
export function sameReleaseSessionDataInstallation(): SessionDataInstallation | undefined {
  const paths = hostManifestPaths()
  if (paths === undefined) return undefined
  const { hostEntry, baseManifestPath } = paths
  // A Host layout without a resolvable dsh-base manifest still gets the anchor
  // fallback; the structural generation probe below stays the decider.
  if (baseManifestPath === undefined) {
    try {
      return { entry: createRequire(hostEntry).resolve(PROVIDER_PACKAGE), declaredByHost: false }
    } catch {
      return undefined
    }
  }
  const base = manifestAt(baseManifestPath)
  if (base?.dependencies?.[PROVIDER_PACKAGE] === undefined) return undefined
  try {
    return { entry: createRequire(baseManifestPath).resolve(PROVIDER_PACKAGE), declaredByHost: true }
  } catch {
    return undefined
  }
}

/** The Host's own `SessionDataService` class, resolved from the same installation. */
async function hostSessionDataService(): Promise<unknown> {
  const paths = hostManifestPaths()
  if (paths === undefined) return undefined
  const anchor = paths.baseManifestPath ?? paths.hostEntry
  let entry: string
  try {
    entry = createRequire(anchor).resolve(SESSION_DATA_PACKAGE)
  } catch {
    return undefined
  }
  try {
    const module = await import(pathToFileURL(entry).href) as Record<string, unknown>
    return module['SessionDataService']
  } catch {
    return undefined
  }
}

/** Whether the provider class inherits the Host's own base class instance. */
function extendsHostService(service: unknown, base: unknown): boolean {
  if (typeof service !== 'function' || typeof base !== 'function') return false
  try {
    return Object.getPrototypeOf((service as { prototype: object }).prototype)
      === (base as { prototype: object }).prototype
  } catch {
    return false
  }
}

/**
 * Structural generation detection: import the provider and inspect the class
 * it publishes. A module that cannot import against this installation (the
 * stray newer copy in an older Host) is the older generation; a module that
 * imports but does not publish the service contract, or whose class does not
 * inherit this Host's own `SessionDataService`, is inconsistent.
 * @param installation - the provider entry selected by the same-release check.
 * @returns the generation this installation provides.
 */
export async function sessionDataGeneration(installation: SessionDataInstallation): Promise<SessionDataGeneration> {
  let module: Record<string, unknown>
  try {
    module = await import(pathToFileURL(installation.entry).href) as Record<string, unknown>
  } catch {
    // A declared provider that cannot load is broken; an anchor-only entry that
    // cannot load is the stray newer copy in an older installation.
    return installation.declaredByHost
      ? { kind: 'inconsistent', detail: `${PROVIDER_PACKAGE} cannot be imported by this Host installation` }
      : { kind: 'legacy' }
  }
  const service = module['PersistedSessionDataService']
  if (typeof service !== 'function') {
    return { kind: 'inconsistent', detail: `${PROVIDER_PACKAGE} publishes no PersistedSessionDataService` }
  }
  const prototype = (service as { prototype: Record<string, unknown> }).prototype
  if (typeof prototype['open'] !== 'function') {
    return { kind: 'inconsistent', detail: `${PROVIDER_PACKAGE} does not publish the SessionData service contract` }
  }
  const base = await hostSessionDataService()
  if (base !== undefined && !extendsHostService(service, base)) {
    return { kind: 'inconsistent', detail: `${PROVIDER_PACKAGE} does not extend this Host's SessionDataService` }
  }
  return { kind: 'provider', service }
}

/** Load the generation the installed Host publishes; `legacy` means the pre-split generation. */
export async function loadHostSessionDataGeneration(): Promise<SessionDataGeneration> {
  const installation = sameReleaseSessionDataInstallation()
  if (installation === undefined) return { kind: 'legacy' }
  return await sessionDataGeneration(installation)
}
