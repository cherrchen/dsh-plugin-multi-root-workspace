/** Evaluate the exact SSH entries selected by the Host/Profile capability gate. */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_REQUIRED_SSH_PACKAGES, isSshReleaseSupported, isSshSupportSuffix,
} from '@dsh-plugin-multi-root-workspace/features/remote'
import {
  insidePackageRoot, pluginPackageRoot, SUPPORTED_DSH_RELEASES, SUPPORTED_SSH_RELEASES, type SshCapability,
} from './dsh-version.ts'
import { installClientPskFallback, PSK_FALLBACK_CIPHERS, UPSTREAM_PSK_CIPHER } from './ssh-stream-ciphers.ts'

type EligibleSshGate = Extract<SshCapability, { status: 'eligible' }>
export type HostSshProtocol = typeof import('@deepseek-ai/dsh-ssh/protocol')
export type HostSshSchemas = typeof import('@deepseek-ai/dsh-ssh/schemas')

const SSH_PACKAGE = '@deepseek-ai/dsh-ssh'
const artifactError = (detail: string): Error => new Error(`identity-mismatch: ${detail}`)

function realpath(path: string): string {
  try { return realpathSync(path) } catch { throw artifactError('the selected dsh-ssh package is unreadable') }
}

/** Validate the gate-selected dsh-ssh package root and exact package identity. */
function requireHostSshRoot(gate: EligibleSshGate): string {
  const location = gate.locations?.[SSH_PACKAGE]
  if (location === undefined) throw artifactError('the Host dsh-ssh package location is unavailable')
  if (!isSshSupportSuffix(SUPPORTED_SSH_RELEASES, SUPPORTED_DSH_RELEASES).ok
    || !isSshReleaseSupported(gate.release, SUPPORTED_SSH_RELEASES)) {
    throw artifactError('the Host SSH release is not in the exact support contract')
  }
  const root = realpath(location.root)
  const manifestPath = realpath(join(root, 'package.json'))
  if (dirname(manifestPath) !== root) throw artifactError('the selected dsh-ssh package manifest escapes its root')
  let manifest: { name?: unknown; version?: unknown }
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown; version?: unknown } }
  catch { throw artifactError('the selected dsh-ssh package manifest is unreadable') }
  if (manifest.name !== SSH_PACKAGE || manifest.version !== gate.release) {
    throw artifactError('the selected dsh-ssh package identity differs from the capability gate')
  }
  return root
}

function requireInsideRoot(root: string, specifier: string): string {
  const require = createRequire(join(root, 'package.json'))
  let resolved: string
  try { resolved = require.resolve(specifier) } catch { throw artifactError(`${specifier} does not resolve from the selected dsh-ssh package`) }
  const entry = realpath(resolved)
  if (!insidePackageRoot(entry, root)) throw artifactError(`${specifier} escapes the selected dsh-ssh package`)
  return entry
}

/**
 * Load the official protocol/schema modules from the exact gate-selected Host
 * package. There is deliberately no PATH or plugin-private fallback: B may
 * execute only the artifact the capability inspection selected.
 */
export async function loadHostSshProtocol(gate: EligibleSshGate): Promise<{ protocol: HostSshProtocol; schemas: HostSshSchemas; root: string }> {
  if (gate.status !== 'eligible') throw artifactError('SSH capability is not eligible')
  const root = requireHostSshRoot(gate)
  const protocolEntry = requireInsideRoot(root, `${SSH_PACKAGE}/protocol`)
  const schemasEntry = requireInsideRoot(root, `${SSH_PACKAGE}/schemas`)
  const protocol = await import(pathToFileURL(protocolEntry).href) as HostSshProtocol
  const schemas = await import(pathToFileURL(schemasEntry).href) as HostSshSchemas
  if (protocol.SSH_PROTOCOL_VERSION !== 3 || typeof protocol.SshRpcPeer !== 'function'
    || typeof schemas.helloSchema?.parse !== 'function' || typeof schemas.streamEndpointSchema?.parse !== 'function'
    || typeof schemas.preparedSchema?.parse !== 'function') {
    throw artifactError('the selected dsh-ssh protocol exports do not match protocol v3')
  }
  return { protocol, schemas, root }
}

/**
 * Synchronously pin the Host helper artifact. The file must be a bounded
 * regular file inside the exact gate-selected package root; its digest is the
 * only helper hash B accepts before a remote launch.
 */
export function requireHostSshArtifact(gate: EligibleSshGate): { root: string; sha256: string } {
  if (gate.status !== 'eligible') throw artifactError('SSH capability is not eligible')
  const root = requireHostSshRoot(gate)
  const helper = realpath(join(root, 'lib', 'helper.js'))
  if (!insidePackageRoot(helper, root)) throw artifactError('the Host helper artifact escapes the selected package')
  const info = lstatSync(helper)
  if (!info.isFile() || info.size <= 0 || info.size > 1024 * 1024) throw artifactError('the Host helper artifact is not a bounded regular file')
  return { root, sha256: createHash('sha256').update(readFileSync(helper)).digest('hex') }
}

/** The public class each SSH package must expose on rc.1 (ADR-0032 verified). */
const PACKAGE_EXPORTS: Record<string, string> = {
  '@deepseek-ai/dsh-ssh': 'SshConnection',
  '@deepseek-ai/dsh-fs-ssh': 'SshFileSystem',
  '@deepseek-ai/dsh-subprocess-ssh': 'SshSubprocessRuntime',
  '@deepseek-ai/dsh-sandbox-ssh': 'SshSandboxProvider',
}

/** The four module namespaces, keyed by package name. */
export type HostSshPackages = Record<string, unknown>

/**
 * Resolve and evaluate each SSH package through the host anchor, verifying
 * only that the expected class exists — nothing is instantiated.
 * @param gate - the {@link SshCapability} verdict; anything but `eligible` refuses.
 * @param importer - the module loader (injectable for tests).
 * @returns the module namespaces keyed by package name.
 */
export async function loadHostSshPackages(
  gate: SshCapability,
  importer: (url: string) => Promise<unknown> = url => import(url),
): Promise<HostSshPackages> {
  if (gate.status !== 'eligible') {
    throw new Error(`SSH capability is not eligible${gate.status === 'absent' ? ` (${gate.reason}: ${gate.detail})` : ''}`)
  }
  // `@deepseek-ai/dsh-ssh` binds `tls.connect` when it is evaluated. A
  // BoringSSL Host cannot create the suite it requests, so the fallback must
  // be installed before the first import; see src/compat/ssh-stream-ciphers.ts.
  const psk = installClientPskFallback()
  if (psk.plan.kind === 'unsupported') {
    throw new Error(`SSH stream TLS is unavailable on this runtime: neither ${UPSTREAM_PSK_CIPHER} nor ${PSK_FALLBACK_CIPHERS.join(', ')} is implemented`)
  }
  const require = createRequire(import.meta.url)
  const anchor = gate.locations === undefined ? require.resolve('@deepseek-ai/dsh/package.json') : undefined
  const hostRequire = anchor === undefined ? undefined : createRequire(anchor)
  const root = pluginPackageRoot(require)
  const anchoredInside = anchor !== undefined && insidePackageRoot(anchor, root)
  const modules: HostSshPackages = {}
  for (const name of DEFAULT_REQUIRED_SSH_PACKAGES) {
    const resolved = gate.locations?.[name]?.entry ?? hostRequire?.resolve(name)
    if (resolved === undefined) throw new Error(`SSH package resolution is unavailable: ${name}`)
    if (gate.locations === undefined && !anchoredInside && insidePackageRoot(resolved, root)) {
      throw new Error(`identity-mismatch: ${name} resolves inside this package's own tree`)
    }
    const ns = await importer(pathToFileURL(resolved).href) as Record<string, unknown> & { default?: Record<string, unknown> }
    const expected = PACKAGE_EXPORTS[name]!
    const candidate = ns[expected] ?? ns.default?.[expected]
    if (typeof candidate !== 'function') {
      throw new Error(`identity-mismatch: ${name} does not export ${expected}`)
    }
    modules[name] = ns
  }
  return modules
}
