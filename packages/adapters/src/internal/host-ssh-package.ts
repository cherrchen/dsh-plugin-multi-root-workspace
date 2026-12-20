/**
 * Resolve the exact Host `@deepseek-ai/dsh-ssh` package and its official
 * protocol/schema modules at runtime.
 *
 * The SSH packages are optional peers and must never become static imports.
 * Resolution walks the trusted Host anchors (the supplied anchor, this
 * package, and the host entry), verifies the package identity/version, and
 * dynamically imports the protocol and schema files from inside the resolved
 * package root. No PATH or plugin-private fallback is used.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/internal/host-ssh-package
 */

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fail, ok, type Hash, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'

const SSH_PACKAGE = '@deepseek-ai/dsh-ssh'

type SchemaLike = { parse(value: unknown): unknown }

export type HostSshProtocolModule = Readonly<{
  SSH_PROTOCOL_VERSION: number
  SshRpcPeer: new (
    input: NodeJS.ReadableStream,
    output: NodeJS.WritableStream,
    maxFrameBytes: number,
    maxPending: number,
    handler?: unknown,
  ) => {
    request(method: string, params: unknown, schema: SchemaLike, signal?: AbortSignal): Promise<unknown>
    close(error?: Error): void
    once(event: 'closed', listener: (error: Error) => void): void
    on(event: 'closed', listener: (error: Error) => void): void
  }
}>

export type HostSshSchemasModule = Readonly<{
  helloSchema: SchemaLike
  preparedSchema: SchemaLike
  doneSchema: SchemaLike
  streamEndpointSchema: SchemaLike
  spawnSchema: SchemaLike
  outcomeSchema: SchemaLike
}>

export type HostSshPackage = Readonly<{
  root: string
  version: string
  helperPath: string
  helperSha256: Hash
  protocol: HostSshProtocolModule
  schemas: HostSshSchemasModule
}>

export type HostSshPackageOptions = Readonly<{
  /** Trusted Host anchor (file path) for module resolution. */
  hostAnchor?: string
  /** Exact release required by the capability gate. */
  expectedRelease?: string
  /** Optional allowlist that must contain the resolved release. */
  supportedReleases?: readonly string[]
}>

export function insideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function real(path: string): string | undefined {
  try { return realpathSync(path) } catch { return undefined }
}

function anchorRequire(anchor: string): NodeJS.Require | undefined {
  try {
    const filename = isAbsolute(anchor) || anchor.startsWith('file:')
      ? anchor
      : resolve(anchor)
    return createRequire(filename)
  } catch {
    return undefined
  }
}

function candidateAnchors(hostAnchor: string | undefined): readonly string[] {
  const anchors: string[] = []
  if (hostAnchor !== undefined && hostAnchor.length > 0) anchors.push(hostAnchor)
  anchors.push(import.meta.url)
  const argv = process.argv[1]
  if (typeof argv === 'string' && argv.length > 0) anchors.push(argv)
  anchors.push(join(process.cwd(), 'package.json'))
  return [...new Set(anchors)]
}

type ResolvedPackage = Readonly<{ root: string; manifestPath: string; version: string }>

function resolvePackage(options: HostSshPackageOptions): Result<ResolvedPackage> {
  let sawWrongVersion = false
  for (const anchor of candidateAnchors(options.hostAnchor)) {
    const requireFromAnchor = anchorRequire(anchor)
    if (requireFromAnchor === undefined) continue
    let manifest: string
    try {
      manifest = requireFromAnchor.resolve(`${SSH_PACKAGE}/package.json`)
    } catch {
      continue
    }
    const manifestPath = real(manifest)
    if (manifestPath === undefined) continue
    const root = real(dirname(manifestPath))
    if (root === undefined || dirname(manifestPath) !== root) continue
    let parsed: { name?: unknown; version?: unknown }
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown; version?: unknown }
    } catch {
      continue
    }
    if (parsed.name !== SSH_PACKAGE || typeof parsed.version !== 'string' || parsed.version.length === 0) {
      continue
    }
    if (options.expectedRelease !== undefined && parsed.version !== options.expectedRelease) {
      sawWrongVersion = true
      continue
    }
    if (options.supportedReleases !== undefined && !options.supportedReleases.includes(parsed.version)) {
      sawWrongVersion = true
      continue
    }
    if (options.expectedRelease !== undefined && options.supportedReleases !== undefined
      && !options.supportedReleases.includes(options.expectedRelease)) {
      sawWrongVersion = true
      continue
    }
    return ok({ root, manifestPath, version: parsed.version })
  }
  if (sawWrongVersion) {
    return fail('wrong-version', 'the resolved SSH package is outside the supported release contract')
  }
  return fail('missing-package', 'the Host @deepseek-ai/dsh-ssh package is unavailable')
}

function resolveInsidePackage(root: string, subpath: string): Result<string> {
  const packageRequire = createRequire(join(root, 'package.json'))
  let resolved: string
  try {
    resolved = packageRequire.resolve(subpath)
  } catch {
    return fail('missing-package', `the Host SSH package does not expose ${subpath}`)
  }
  const entry = real(resolved)
  if (entry === undefined || !insideRoot(root, entry)) {
    return fail('missing-package', `the Host SSH package entry escapes its root: ${subpath}`)
  }
  return ok(entry)
}

const packageCache = new Map<string, Promise<Result<HostSshPackage>>>()

async function loadUncached(options: HostSshPackageOptions): Promise<Result<HostSshPackage>> {
  const resolved = resolvePackage(options)
  if (!resolved.ok) return resolved
  const { root, version } = resolved.value
  const helper = real(join(root, 'lib', 'helper.js'))
  if (helper === undefined || !insideRoot(root, helper)) {
    return fail('missing-package', 'the Host Helper artifact escapes the resolved SSH package')
  }
  let helperSha256: Hash
  try {
    const info = lstatSync(helper)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 1024 * 1024) {
      return fail('missing-package', 'the Host Helper artifact is not a bounded regular file')
    }
    helperSha256 = createHash('sha256').update(readFileSync(helper)).digest('hex') as Hash
  } catch {
    return fail('missing-package', 'the Host Helper artifact is unreadable')
  }
  const protocolEntry = resolveInsidePackage(root, `${SSH_PACKAGE}/protocol`)
  if (!protocolEntry.ok) return protocolEntry
  const schemasEntry = resolveInsidePackage(root, `${SSH_PACKAGE}/schemas`)
  if (!schemasEntry.ok) return schemasEntry
  let protocol: HostSshProtocolModule
  let schemas: HostSshSchemasModule
  try {
    // Optional-peer boundary: the module path is resolved from the verified
    // Host package at runtime, so a static import is forbidden by the graph gate.
    protocol = await import(pathToFileURL(protocolEntry.value).href) as HostSshProtocolModule
    schemas = await import(pathToFileURL(schemasEntry.value).href) as HostSshSchemasModule
  } catch {
    return fail('missing-package', 'the Host SSH protocol modules could not be loaded')
  }
  if (protocol.SSH_PROTOCOL_VERSION !== 3 || typeof protocol.SshRpcPeer !== 'function') {
    return fail('wrong-version', 'the Host SSH protocol module does not implement protocol v3')
  }
  const schemaNames = ['helloSchema', 'preparedSchema', 'doneSchema', 'streamEndpointSchema', 'spawnSchema', 'outcomeSchema'] as const
  for (const name of schemaNames) {
    if (typeof schemas[name]?.parse !== 'function') {
      return fail('wrong-version', `the Host SSH schema ${name} is unavailable`)
    }
  }
  return ok({
    root,
    version,
    helperPath: helper,
    helperSha256,
    protocol,
    schemas,
  })
}

/** Resolve and cache the exact Host SSH package for one anchor/release pair. */
export function loadHostSshPackage(options: HostSshPackageOptions = {}): Promise<Result<HostSshPackage>> {
  const key = JSON.stringify([
    options.hostAnchor ?? null,
    options.expectedRelease ?? null,
    options.supportedReleases === undefined ? null : [...options.supportedReleases],
  ])
  const cached = packageCache.get(key)
  if (cached !== undefined) return cached
  const pending = loadUncached(options).then(result => {
    if (!result.ok) packageCache.delete(key)
    return result
  })
  packageCache.set(key, pending)
  return pending
}

/** Test-only cache reset for resolver failure scenarios. */
export function clearHostSshPackageCacheForTests(): void {
  packageCache.clear()
}
