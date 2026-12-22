/**
 * Universal, I/O-free contracts and strict parsers for the S6-5F remote
 * feature entry. No Node builtins, no transport implementation: every
 * external effect enters through the ports declared here.
 */
import type {
  Denial,
  Hash,
  Id,
  Opaque,
  OriginRef,
  Owned,
  RemoteAction,
  Result,
  Task,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { isValidUuid } from '@dsh-plugin-multi-root-workspace/domain'
import {
  hasExactKeys,
  hasOnlyKeys,
  isRecord,
  utf8ByteLength,
} from './contracts.ts'

export type { Hash, Id, Opaque, OriginRef, Owned, RemoteAction, Result, Task, U64 }

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const REMOTE_TOOL_NAMES = ['remote_copy', 'remote_bash'] as const
export type RemoteToolName = (typeof REMOTE_TOOL_NAMES)[number]

export const REMOTE_DIRECTIONS = ['import', 'export'] as const
export type RemoteDirection = (typeof REMOTE_DIRECTIONS)[number]

export const REMOTE_MODES = ['personal', 'team', 'hardened'] as const
export type RemoteMode = (typeof REMOTE_MODES)[number]

export const WINDOWS_INITIATOR_KINDS = ['windows-openssh', 'wsl-bridge'] as const
export type WindowsInitiatorKind = (typeof WINDOWS_INITIATOR_KINDS)[number]

export const REMOTE_HOST_KEY_SCAN_LIMIT = 16

export const REMOTE_LIMITS = Object.freeze({
  /** Per-stream model-visible preview cap. */
  stdoutBytes: 64 * 1024,
  stderrBytes: 64 * 1024,
  /** Combined stdout+stderr model-visible preview cap. */
  totalPreviewBytes: 128 * 1024,
  /** Default copy bounds when the manifest does not declare tighter ones. */
  copyMaxBytes: 64 * 1024 * 1024,
  copyTimeoutMs: 60_000,
  copyConcurrent: 2,
  copyChunkBytes: 256 * 1024,
  execTimeoutMs: 60_000,
  execMaxTimeoutMs: 3_600_000,
  execTerminateGraceMs: 5_000,
  hostKeyScanLimit: REMOTE_HOST_KEY_SCAN_LIMIT,
  authLeaseConcurrent: 16,
  authLeaseTtlMs: 15_000,
} as const)

export const REMOTE_RISK_DISCLOSURE =
  'Personal SSH remote environments are experimental. Enabling them lets this Host open SSH connections with its own locally held credentials, run bounded commands on remote roots and transfer files through a temporary staging channel. Credentials, private keys and raw SSH diagnostics never enter the model context; remote stdout/stderr is returned as bounded tool data. Team and hardened broker modes are not released. Enabling requires explicit risk confirmation.'

export const REMOTE_SETTINGS_CHANNEL = '/multi-root-workspace-ssh-settings'
export const DEFAULT_REQUIRED_SSH_PACKAGES = Object.freeze([
  '@deepseek-ai/dsh-ssh',
  '@deepseek-ai/dsh-fs-ssh',
  '@deepseek-ai/dsh-subprocess-ssh',
  '@deepseek-ai/dsh-sandbox-ssh',
] as const)
export const DEFAULT_PROVIDER_BRAND = 'dsh-plugin-multi-root-workspace'
export const DEFAULT_SUPPORTED_PLATFORMS = Object.freeze(['linux', 'darwin'] as const)

/* -------------------------------------------------------------------------- */
/* Fixed error codes and sanitisation                                         */
/* -------------------------------------------------------------------------- */

export const REMOTE_FIXED_ERROR_CODES = [
  'ok',
  'remote-disabled',
  'unsupported-mode',
  'legacy-broker-rejected',
  'missing-package',
  'wrong-version',
  'platform-mismatch',
  'provider-brand-mismatch',
  'control-plane-not-ready',
  'deployment-invalid',
  'endpoint-not-registered',
  'endpoint-withheld',
  'endpoint-revoked',
  'action-not-allowed',
  'transfer-pair-not-allowed',
  'direction-unsupported',
  'destination-read-only',
  'destination-exists',
  'source-unavailable',
  'invalid-path',
  'invalid-arguments',
  'invalid-request',
  'invalid-manifest',
  'host-key-mismatch',
  'host-key-scan-rejected',
  'host-key-scan-limit',
  'host-identity-unverifiable',
  'capability-missing',
  'no-overwrite-missing',
  'verification-failed',
  'copy-too-large',
  'budget-exceeded',
  'resource-budget',
  'cancelled',
  'timeout',
  'connection-failed',
  'outcome-unknown',
  'tool-not-found',
  'unprotected-channel',
  'client-authority-rejected',
  'storage-failed',
  'windows-target-unsupported',
  'windows-initiator-deferred',
  'windows-initiator-unavailable',
  'invalid-selection',
  'initiator-not-installed',
  'confirmation-required',
  'selection-stale',
  'revision-conflict',
  'deployment-failed',
  'proof-failed',
  'admission-denied',
  'admission-changed',
  'operation-failed',
] as const
export type RemoteErrorCode = (typeof REMOTE_FIXED_ERROR_CODES)[number]

const FIXED_ERROR_SET: ReadonlySet<string> = new Set(REMOTE_FIXED_ERROR_CODES)

export const REMOTE_ERROR_MESSAGES: Readonly<Record<RemoteErrorCode, string>> = Object.freeze({
  ok: 'the remote operation completed',
  'remote-disabled': 'remote environments are disabled',
  'unsupported-mode': 'only personal remote mode is released; this mode is rejected without fallback',
  'legacy-broker-rejected': 'legacy broker fields are rejected; no personal fallback is performed',
  'missing-package': 'a required SSH peer package is unavailable',
  'wrong-version': 'the installed SSH release is outside the exact supported allowlist',
  'platform-mismatch': 'remote SSH is unavailable on this host platform',
  'provider-brand-mismatch': 'the provider brand precondition failed',
  'control-plane-not-ready': 'the remote control plane is not ready',
  'deployment-invalid': 'the remote deployment manifest is missing or invalid',
  'endpoint-not-registered': 'the remote endpoint is not registered',
  'endpoint-withheld': 'the remote endpoint is withheld pending verification',
  'endpoint-revoked': 'the remote endpoint is revoked',
  'action-not-allowed': 'the remote action is not granted',
  'transfer-pair-not-allowed': 'the transfer direction or peer pair is not declared',
  'direction-unsupported': 'this transfer direction is unsupported',
  'destination-read-only': 'the transfer destination is read-only',
  'destination-exists': 'the copy destination already exists; overwrite is forbidden',
  'source-unavailable': 'the copy source is unavailable or not a regular file',
  'invalid-path': 'the remote path is not a normalized path inside its root',
  'invalid-arguments': 'the remote tool arguments are invalid',
  'invalid-request': 'the remote management request is invalid',
  'invalid-manifest': 'the deployment manifest is invalid',
  'host-key-mismatch': 'the host key does not match the confirmed pin',
  'host-key-scan-rejected': 'the host key scan target was rejected before scanning',
  'host-key-scan-limit': 'the host key scan returned more candidates than allowed',
  'host-identity-unverifiable': 'the host key identity cannot be proven uniquely',
  'capability-missing': 'the endpoint does not advertise the required capability',
  'no-overwrite-missing': 'the destination does not advertise a no-overwrite publish primitive',
  'verification-failed': 'content verification failed',
  'copy-too-large': 'the copy exceeds its byte budget',
  'budget-exceeded': 'the operation exceeds its bounded budget',
  'resource-budget': 'the operation was refused because the concurrency budget is exhausted',
  cancelled: 'the operation was cancelled',
  timeout: 'the operation timed out',
  'connection-failed': 'the remote connection failed',
  'outcome-unknown': 'the remote outcome cannot be proven; reconcile before retrying',
  'tool-not-found': 'the remote tool is not mounted',
  'unprotected-channel': 'remote management requires the protected Settings channel',
  'client-authority-rejected': 'client-supplied authority facts are rejected',
  'storage-failed': 'the protected remote store failed',
  'windows-target-unsupported': 'Windows is not supported as a remote target',
  'windows-initiator-deferred': 'the Windows SSH initiator is deferred or its capability is absent',
  'windows-initiator-unavailable': 'the Windows SSH initiator is unavailable on this host',
  'invalid-selection': 'the Windows initiator selection is invalid',
  'initiator-not-installed': 'the selected Windows initiator backend or distribution is not trusted/installed',
  'confirmation-required': 'explicit confirmation is required',
  'selection-stale': 'the prepared initiator selection is stale',
  'revision-conflict': 'the protected selection store changed concurrently',
  'deployment-failed': 'the initiator deployment failed',
  'proof-failed': 'the initiator proof failed',
  'admission-denied': 'the ordered remote admission was denied',
  'admission-changed': 'the remote admission or binding changed before the final step',
  'operation-failed': 'the remote operation failed',
})

/** Aliased transport/foreign kinds folded onto the fixed vocabulary. */
export const REMOTE_ERROR_MAP: Readonly<Record<string, RemoteErrorCode>> = Object.freeze({
  ...Object.fromEntries(REMOTE_FIXED_ERROR_CODES.map(code => [code, code])),
  'package-missing': 'missing-package',
  'missing-ssh-package': 'missing-package',
  'missing-peer-package': 'missing-package',
  'version-unsupported': 'wrong-version',
  'ssh-wrong-version': 'wrong-version',
  'unsupported-release': 'wrong-version',
  'platform-unsupported': 'platform-mismatch',
  'brand-mismatch': 'provider-brand-mismatch',
  'capability-unavailable': 'capability-missing',
  'endpoint-unregistered': 'endpoint-not-registered',
  'endpoint-withdrawn': 'endpoint-revoked',
  'connection-lost': 'connection-failed',
  'network-error': 'connection-failed',
  'econnrefused': 'connection-failed',
  'econnreset': 'connection-failed',
  'epipe': 'connection-failed',
  'deadline-exceeded': 'timeout',
  'etimedout': 'timeout',
  'timeout-error': 'timeout',
  'aborted': 'cancelled',
  'aborterror': 'cancelled',
  'uncertain': 'outcome-unknown',
  'unknown-outcome': 'outcome-unknown',
  'permission-denied': 'action-not-allowed',
  'not-found': 'endpoint-not-registered',
})

/**
 * Fold one foreign error kind/code (or a thrown error) onto a fixed code.
 * Never copies message text, so raw SSH diagnostics or secrets cannot pass.
 */
export function mapRemoteFailure(input: unknown): RemoteErrorCode {
  if (typeof input === 'string') {
    const normalized = input.trim().toLowerCase()
    const mapped = REMOTE_ERROR_MAP[normalized]
    if (mapped !== undefined) return mapped
    if (normalized.length === 0) return 'operation-failed'
    return 'operation-failed'
  }
  if (isRecord(input)) {
    const code = input.code
    if (typeof code === 'string') {
      const mapped = REMOTE_ERROR_MAP[code.trim().toLowerCase()]
      if (mapped !== undefined) return mapped
    }
    const name = input.name
    if (typeof name === 'string') {
      const mapped = REMOTE_ERROR_MAP[name.trim().toLowerCase()]
      if (mapped !== undefined) return mapped
    }
  }
  return 'operation-failed'
}

export function isRemoteErrorCode(value: unknown): value is RemoteErrorCode {
  return typeof value === 'string' && FIXED_ERROR_SET.has(value)
}

/** Fixed message + fixed code for one failure; raw details are always dropped. */
export function sanitizeRemoteFailure(error: unknown): Readonly<{ code: RemoteErrorCode; message: string }> {
  if (isRecord(error) && error.ok === true) {
    return { code: 'ok', message: REMOTE_ERROR_MESSAGES.ok }
  }
  let source: unknown = error
  if (isRecord(error) && error.ok === false && isRecord(error.error)) source = error.error
  const code = mapRemoteFailure(source)
  return { code, message: REMOTE_ERROR_MESSAGES[code] }
}

export function remoteFailureDenial(error: unknown, fallback: RemoteErrorCode = 'operation-failed'): Denial {
  const sanitized = sanitizeRemoteFailure(error)
  const code = sanitized.code === 'operation-failed' ? fallback : sanitized.code
  return { code, message: REMOTE_ERROR_MESSAGES[code] }
}

export function failRemote<T = never>(error: unknown, fallback?: RemoteErrorCode): Result<T> {
  const denial = remoteFailureDenial(error, fallback)
  return fail(denial.code, denial.message)
}

export function fixedFail<T = never>(code: RemoteErrorCode): Result<T> {
  return fail(code, REMOTE_ERROR_MESSAGES[code])
}

/* -------------------------------------------------------------------------- */
/* Path and host validation                                                   */
/* -------------------------------------------------------------------------- */

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** Normalized remote path validation. Absolute paths are POSIX `/...`. */
export function validateRemotePath(path: unknown, mode: 'absolute' | 'relative' = 'absolute'): Result<string> {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096) {
    return fail('invalid-path', 'a remote path must be a non-empty string of at most 4096 characters')
  }
  if (path.includes('\0') || hasControlChars(path) || path.includes('\\')) {
    return fail('invalid-path', 'a remote path must not contain NUL, control characters or backslashes')
  }
  if (utf8ByteLength(path) > 4096) return fail('invalid-path', 'the remote path exceeds its byte bound')
  if (mode === 'absolute') {
    if (!path.startsWith('/')) return fail('invalid-path', 'a remote root path must be absolute')
    if (path === '/') return ok(path)
    if (path.endsWith('/')) return fail('invalid-path', 'a remote root path must not end with a separator')
    const segments = path.slice(1).split('/')
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..') {
        return fail('invalid-path', 'a remote root path must be normalized')
      }
    }
    return ok(path)
  }
  if (path.startsWith('/')) return fail('invalid-path', 'a relative remote path must not be absolute')
  if (path.endsWith('/')) return fail('invalid-path', 'a relative remote path must not end with a separator')
  const segments = path.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return fail('invalid-path', 'a relative remote path must be normalized without dot segments')
    }
  }
  return ok(path)
}

/** Relative path that may be empty (root itself) for command cwd. */
export function validateRemoteCwdPath(path: unknown): Result<string> {
  if (path === undefined || path === '') return ok('')
  return validateRemotePath(path, 'relative')
}

/** Strict hostname or IP literal: no option injection, whitespace or shell metacharacters. */
export function validateRemoteHost(host: unknown): Result<string> {
  if (typeof host !== 'string' || host.length === 0 || host.length > 253) {
    return fail('host-key-scan-rejected', 'the host must be a non-empty hostname or IP literal')
  }
  if (host.startsWith('-')) return fail('host-key-scan-rejected', 'the host must not start with an option prefix')
  if (host.includes('\0') || hasControlChars(host) || /\s/u.test(host)) {
    return fail('host-key-scan-rejected', 'the host must not contain whitespace or control characters')
  }
  if (/[;&|$`(){}<>*?!'"\\]/u.test(host)) {
    return fail('host-key-scan-rejected', 'the host must not contain shell metacharacters')
  }
  if (host.includes(':')) {
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
    if (bare.length === 0 || bare.length > 45 || !/^[0-9A-Fa-f:.]+$/u.test(bare) || !bare.includes(':')) {
      return fail('host-key-scan-rejected', 'the IPv6 literal is invalid')
    }
    if (bare.includes(':::')) return fail('host-key-scan-rejected', 'the IPv6 literal is invalid')
    return ok(host)
  }
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return fail('host-key-scan-rejected', 'the hostname must not contain empty labels')
  }
  const labels = host.split('.')
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) {
      return fail('host-key-scan-rejected', 'the hostname label is out of bounds')
    }
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(label)) {
      return fail('host-key-scan-rejected', 'the hostname contains an invalid label')
    }
  }
  return ok(host)
}

export function validateRemotePort(port: unknown): Result<number> {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return fail('host-key-scan-rejected', 'the port must be an integer from 1 to 65535')
  }
  return ok(port)
}

/* -------------------------------------------------------------------------- */
/* Host key candidates                                                        */
/* -------------------------------------------------------------------------- */

export type RemoteHostKeyCandidate = Readonly<{
  type: string
  fingerprint: string
}>

const HOST_KEY_TYPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const HOST_KEY_FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/u

export function isValidHostKeyType(type: unknown): type is string {
  return typeof type === 'string' && type.length >= 1 && type.length <= 64 && HOST_KEY_TYPE.test(type)
}

export function isValidHostKeyFingerprint(value: unknown): value is string {
  return typeof value === 'string' && HOST_KEY_FINGERPRINT.test(value)
}

/** Copy only the allowlisted candidate fields, rejecting raw lines/extra fields. */
export function parseHostKeyCandidate(raw: unknown): Result<RemoteHostKeyCandidate> {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['type', 'fingerprint'])) {
    return fail('host-key-scan-rejected', 'a host key candidate carries only type and fingerprint')
  }
  const { type, fingerprint } = raw
  if (!isValidHostKeyType(type) || !isValidHostKeyFingerprint(fingerprint)) {
    return fail('host-key-scan-rejected', 'the host key candidate is malformed')
  }
  return ok({ type, fingerprint })
}

/* -------------------------------------------------------------------------- */
/* Settings and mount decision                                                */
/* -------------------------------------------------------------------------- */

export type RemoteSettings = Readonly<{
  enabled?: unknown
  riskConfirmed?: unknown
  mode?: unknown
  team?: unknown
  broker?: unknown
  legacyBroker?: unknown
  sshRelease?: unknown
  supportedSshReleases?: unknown
  supportedDshReleases?: unknown
  packages?: unknown
  requiredSshPackages?: unknown
  platform?: unknown
  supportedPlatforms?: unknown
  providerBrand?: unknown
  expectedProviderBrand?: unknown
  controlPlaneReady?: unknown
  deploymentVerified?: unknown
}>

export const REMOTE_MOUNT_CONDITIONS = [
  'enabled-and-confirmed',
  'ssh-compatibility',
  'provider-brand',
  'control-plane-ready',
  'deployment-verified',
] as const
export type RemoteMountCondition = (typeof REMOTE_MOUNT_CONDITIONS)[number]

export type RemoteMountDecision = Readonly<{
  mounted: boolean
  mode: 'personal' | null
  tools: readonly RemoteToolName[]
  missing: readonly RemoteMountCondition[]
  missingReasons: readonly RemoteErrorCode[]
  code?: RemoteErrorCode
  rejectedMode?: string
}>

/** Exact allowlist membership; never parses semver or accepts prefixes. */
export function isSshReleaseSupported(release: unknown, supportedSshReleases: unknown): boolean {
  if (typeof release !== 'string' || release.length === 0) return false
  if (!Array.isArray(supportedSshReleases)) return false
  return supportedSshReleases.some(entry => typeof entry === 'string' && entry === release)
}

/** The SSH allowlist must be an exact suffix of the local DSH allowlist. */
export function isSshSupportSuffix(supportedSshReleases: unknown, supportedDshReleases: unknown): Result<true> {
  if (!Array.isArray(supportedSshReleases) || supportedSshReleases.length === 0) {
    return fixedFail('wrong-version')
  }
  if (!Array.isArray(supportedDshReleases) || supportedDshReleases.length < supportedSshReleases.length) {
    return fixedFail('wrong-version')
  }
  if (supportedSshReleases.some(entry => typeof entry !== 'string')
    || supportedDshReleases.some(entry => typeof entry !== 'string')) {
    return fixedFail('wrong-version')
  }
  const suffix = supportedDshReleases.slice(supportedDshReleases.length - supportedSshReleases.length)
  for (let index = 0; index < supportedSshReleases.length; index += 1) {
    if (supportedSshReleases[index] !== suffix[index]) return fixedFail('wrong-version')
  }
  return ok(true)
}

function stringList(value: unknown, fallback: readonly string[] | undefined): readonly string[] {
  if (value === undefined) return fallback ?? []
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/**
 * The SSH-compatibility group of the mount decision: exact release
 * membership, allowlist suffix, required package presence and host platform.
 * Root production profiles and the remote feature share this pure seam so
 * absent SSH always fails closed without touching the local compat verdict.
 */
export type SshCompatibilityDecision = Readonly<{
  ok: boolean
  packagesPresent: boolean
  suffixOk: boolean
  releaseSupported: boolean
  platformOk: boolean
  missingReasons: readonly RemoteErrorCode[]
}>

export function evaluateSshCompatibility(
  settings: Pick<RemoteSettings, 'sshRelease' | 'supportedSshReleases' | 'supportedDshReleases' | 'packages' | 'requiredSshPackages' | 'platform' | 'supportedPlatforms'>,
): SshCompatibilityDecision {
  const requiredPackages = stringList(settings.requiredSshPackages, DEFAULT_REQUIRED_SSH_PACKAGES)
  const packages = stringList(settings.packages, [])
  const packagesPresent = requiredPackages.length > 0 && requiredPackages.every(entry => packages.includes(entry))
  const supportedSsh = stringList(settings.supportedSshReleases, [])
  const supportedDsh = stringList(settings.supportedDshReleases, [])
  const suffixOk = isSshSupportSuffix(supportedSsh, supportedDsh).ok
  const releaseSupported = isSshReleaseSupported(settings.sshRelease, supportedSsh)
  const supportedPlatforms = stringList(settings.supportedPlatforms, DEFAULT_SUPPORTED_PLATFORMS)
  const platform = typeof settings.platform === 'string' ? settings.platform : undefined
  const platformOk = platform !== undefined && supportedPlatforms.includes(platform)
  const missingReasons: RemoteErrorCode[] = []
  if (!packagesPresent) missingReasons.push('missing-package')
  if (!suffixOk || !releaseSupported) missingReasons.push('wrong-version')
  if (!platformOk) missingReasons.push('platform-mismatch')
  return {
    ok: packagesPresent && suffixOk && releaseSupported && platformOk,
    packagesPresent,
    suffixOk,
    releaseSupported,
    platformOk,
    missingReasons,
  }
}

/**
 * Pure mount decision for the remote tools row. Settings are explicit and
 * fail closed: missing/absent means disabled; non-personal or legacy broker
 * fields are rejected before any personal fallback; every failed condition is
 * listed without mutating the local compatibility verdict.
 */
export function evaluateRemoteMount(settings: RemoteSettings | undefined, manifest: unknown): RemoteMountDecision {
  const missing: RemoteMountCondition[] = []
  const missingReasons: RemoteErrorCode[] = []
  if (settings === undefined || settings === null || !isRecord(settings)) {
    return {
      mounted: false,
      mode: null,
      tools: [],
      missing: ['enabled-and-confirmed', 'ssh-compatibility', 'provider-brand', 'control-plane-ready', 'deployment-verified'],
      missingReasons: ['remote-disabled'],
      code: 'remote-disabled',
    }
  }
  const hasLegacy = ('team' in settings && settings.team !== undefined)
    || ('broker' in settings && settings.broker !== undefined)
    || ('legacyBroker' in settings && settings.legacyBroker !== undefined)
  const modeValue = settings.mode
  if (hasLegacy) {
    return {
      mounted: false,
      mode: null,
      tools: [],
      missing: ['enabled-and-confirmed'],
      missingReasons: ['legacy-broker-rejected'],
      code: 'legacy-broker-rejected',
      ...(typeof modeValue === 'string' ? { rejectedMode: modeValue } : {}),
    }
  }
  if (modeValue !== undefined && (typeof modeValue !== 'string' || modeValue !== 'personal')) {
    return {
      mounted: false,
      mode: null,
      tools: [],
      missing: ['enabled-and-confirmed'],
      missingReasons: ['unsupported-mode'],
      code: 'unsupported-mode',
      ...(typeof modeValue === 'string' ? { rejectedMode: modeValue } : {}),
    }
  }
  if (settings.enabled !== true) {
    missing.push('enabled-and-confirmed')
    missingReasons.push('remote-disabled')
  } else if (settings.riskConfirmed !== true) {
    missing.push('enabled-and-confirmed')
    missingReasons.push('confirmation-required')
  }

  // SSH compatibility group.
  const ssh = evaluateSshCompatibility(settings)
  if (!ssh.ok) {
    missing.push('ssh-compatibility')
    missingReasons.push(...ssh.missingReasons)
  }

  // Provider brand / precondition group.
  const expectedBrand = typeof settings.expectedProviderBrand === 'string' && settings.expectedProviderBrand.length > 0
    ? settings.expectedProviderBrand
    : DEFAULT_PROVIDER_BRAND
  const providerOk = settings.providerBrand === expectedBrand
  if (!providerOk) {
    missing.push('provider-brand')
    missingReasons.push('provider-brand-mismatch')
  }

  if (settings.controlPlaneReady !== true) {
    missing.push('control-plane-ready')
    missingReasons.push('control-plane-not-ready')
  }

  // Deployment validity: manifest must parse and deployment must be verified.
  const manifestParsed = parseRemoteManifest(manifest)
  if (settings.deploymentVerified !== true || !manifestParsed.ok) {
    missing.push('deployment-verified')
    missingReasons.push(manifestParsed.ok ? 'deployment-invalid' : mapManifestError(manifestParsed.error.code))
  }

  if (missing.length > 0) {
    const firstReason = missingReasons[0]
    return {
      mounted: false,
      mode: 'personal',
      tools: [],
      missing,
      missingReasons,
      ...(firstReason === undefined ? {} : { code: firstReason }),
    }
  }
  return {
    mounted: true,
    mode: 'personal',
    tools: [...REMOTE_TOOL_NAMES],
    missing: [],
    missingReasons: [],
  }
}

function mapManifestError(code: string): RemoteErrorCode {
  return code === 'windows-target-unsupported' ? 'windows-target-unsupported' : 'deployment-invalid'
}

/* -------------------------------------------------------------------------- */
/* Manifest types and strict parser                                           */
/* -------------------------------------------------------------------------- */

export type RemoteHelperSpec = Readonly<{
  sha256: Hash
  protocol: number
  integrity?: 1 | 2
  treeSha256?: Hash
}>

export type RemoteConnectionSpec = Readonly<{
  host: string
  port: number
  nodePath?: string
  helperPath?: string
  workspace?: string
}>

export type RemoteExecSpec = Readonly<{
  shell: readonly string[]
  env: Readonly<Record<string, string>>
  maxTimeoutMs: number
  stdoutLimit: number
  stderrLimit: number
  terminateGraceMs: number
}>

export type RemoteTransferSpec = Readonly<{
  maxBytes: number
  timeoutMs: number
  destinationIsolation?: 'chroot-sftp'
}>

export type RemoteQuota = Readonly<{
  windowMs: number
  maxOperations: number
  maxBytes: number
}>

export type RemoteEnvironment = Readonly<{
  environmentId: string
  displayName?: string
  platform: 'linux' | 'darwin'
  account: string
  hostKey: string
  namespace: string
  transport: 'helper' | 'sftp'
  helper: RemoteHelperSpec | null
  connection: RemoteConnectionSpec
  exec?: RemoteExecSpec
  transfer?: RemoteTransferSpec
  quotas?: RemoteQuota
  credentialIsolation: 'attested' | 'unattested'
}>

export type RemoteOptIns = Readonly<{
  directoryListing?: 'stable-path'
  filePreview?: 'stable-path'
  fileSearch?: 'stable-path'
  fileDownload?: 'stable-path'
}>

export type RemoteOptInKey = keyof RemoteOptIns
export const REMOTE_OPT_IN_KEYS: readonly RemoteOptInKey[] = [
  'directoryListing',
  'filePreview',
  'fileSearch',
  'fileDownload',
]

export type RemotePeerRef = Readonly<{
  environmentId: string
  rootId: string
}>

export type RemoteTransferRule = Readonly<{
  direction: RemoteDirection
  peer: RemotePeerRef
}>

export type RemoteBinding = Readonly<{
  primary: string
  environmentId: string
  rootId: string
  bindingId?: Id
  path: string
  directoryListing?: 'stable-path'
  filePreview?: 'stable-path'
  fileSearch?: 'stable-path'
  fileDownload?: 'stable-path'
  actions: readonly RemoteAction[]
  transfers?: readonly RemoteTransferRule[]
}>

export type RemoteRevocation = Readonly<{
  environmentId: string
  reason?: string
}>

export type RemoteManifest = Readonly<{
  schemaVersion: 1
  configVersion: string
  environments: readonly RemoteEnvironment[]
  bindings: readonly RemoteBinding[]
  revocations: readonly RemoteRevocation[]
  quotas?: RemoteQuota
}>

const ENVIRONMENT_ID = /^[a-z0-9][a-z0-9-]{2,62}$/u
const ROOT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u
const HASH_HEX = /^[0-9a-f]{64}$/u
const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

function manifestFail<T = never>(message: string): Result<T> {
  return fail('invalid-manifest', message)
}

function isSafeLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && SAFE_LABEL.test(value)
}

function parseConnectionSpec(raw: unknown): Result<RemoteConnectionSpec> {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['host', 'port', 'nodePath', 'helperPath', 'workspace'])) {
    return manifestFail('a connection block must contain only allowlisted fields')
  }
  const host = validateRemoteHost(raw.host)
  if (!host.ok) return manifestFail('the connection host is not a valid hostname or IP literal')
  let port = 22
  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65_535) {
      return manifestFail('the connection port must be 1..65535')
    }
    port = raw.port
  }
  const optionalPath = (value: unknown): Result<string | undefined> => {
    if (value === undefined) return ok(undefined)
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0') || value.includes('\n') || value.includes('\r')) {
      return manifestFail('the connection path field is invalid')
    }
    return ok(value)
  }
  const nodePath = optionalPath(raw.nodePath)
  if (!nodePath.ok) return nodePath
  const helperPath = optionalPath(raw.helperPath)
  if (!helperPath.ok) return helperPath
  const workspace = optionalPath(raw.workspace)
  if (!workspace.ok) return workspace
  return ok({
    host: host.value,
    port,
    ...(nodePath.value === undefined ? {} : { nodePath: nodePath.value }),
    ...(helperPath.value === undefined ? {} : { helperPath: helperPath.value }),
    ...(workspace.value === undefined ? {} : { workspace: workspace.value }),
  })
}

function parseHelperSpec(raw: unknown): Result<RemoteHelperSpec | null> {
  if (raw === null) return ok(null)
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['sha256', 'protocol', 'integrity', 'treeSha256'])) {
    return manifestFail('the helper block must be null or an allowlisted object')
  }
  if (typeof raw.sha256 !== 'string' || !HASH_HEX.test(raw.sha256)) {
    return manifestFail('the helper digest must be a lowercase sha256 hex')
  }
  if (typeof raw.protocol !== 'number' || !Number.isInteger(raw.protocol) || raw.protocol < 1) {
    return manifestFail('the helper protocol must be a positive integer')
  }
  if (raw.integrity !== undefined && raw.integrity !== 1 && raw.integrity !== 2) {
    return manifestFail('the helper integrity marker must be 1 or 2')
  }
  if (raw.treeSha256 !== undefined && (typeof raw.treeSha256 !== 'string' || !HASH_HEX.test(raw.treeSha256))) {
    return manifestFail('the helper tree digest must be a lowercase sha256 hex')
  }
  return ok({
    sha256: raw.sha256 as Hash,
    protocol: raw.protocol,
    ...(raw.integrity === undefined ? {} : { integrity: raw.integrity }),
    ...(raw.treeSha256 === undefined ? {} : { treeSha256: raw.treeSha256 as Hash }),
  })
}

function parseExecSpec(raw: unknown): Result<RemoteExecSpec> {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['shell', 'env', 'maxTimeoutMs', 'stdoutLimit', 'stderrLimit', 'terminateGraceMs'])) {
    return manifestFail('the exec block contains unknown fields')
  }
  if (!Array.isArray(raw.shell) || raw.shell.length < 1 || raw.shell.length > 8) {
    return manifestFail('exec.shell must contain 1..8 elements')
  }
  const shell: string[] = []
  for (const entry of raw.shell) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 4096 || entry.includes('\0')) {
      return manifestFail('exec.shell entries must be non-empty bounded strings')
    }
    shell.push(entry)
  }
  if (!isRecord(raw.env)) return manifestFail('exec.env must be an object of strings')
  const envEntries = Object.entries(raw.env)
  if (envEntries.length > 128) return manifestFail('exec.env declares too many entries')
  const env: Record<string, string> = {}
  for (const [key, value] of envEntries) {
    if (key.length === 0 || key.length > 128 || /[\0=\s]/u.test(key)) {
      return manifestFail('exec.env keys must be safe names')
    }
    if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) {
      return manifestFail('exec.env values must be bounded strings')
    }
    env[key] = value
  }
  const intField = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
  if (!intField(raw.maxTimeoutMs, 1, 3_600_000)) return manifestFail('exec.maxTimeoutMs is out of bounds')
  if (!intField(raw.stdoutLimit, 1, 16 * 1024 * 1024)) return manifestFail('exec.stdoutLimit is out of bounds')
  if (!intField(raw.stderrLimit, 1, 16 * 1024 * 1024)) return manifestFail('exec.stderrLimit is out of bounds')
  if (!intField(raw.terminateGraceMs, 0, 60_000)) return manifestFail('exec.terminateGraceMs is out of bounds')
  return ok({
    shell,
    env,
    maxTimeoutMs: raw.maxTimeoutMs,
    stdoutLimit: raw.stdoutLimit,
    stderrLimit: raw.stderrLimit,
    terminateGraceMs: raw.terminateGraceMs,
  })
}

function parseTransferSpec(raw: unknown): Result<RemoteTransferSpec> {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['maxBytes', 'timeoutMs', 'destinationIsolation'])) {
    return manifestFail('the transfer block contains unknown fields')
  }
  if (typeof raw.maxBytes !== 'number' || !Number.isInteger(raw.maxBytes) || raw.maxBytes < 1 || raw.maxBytes > 1024 * 1024 * 1024) {
    return manifestFail('transfer.maxBytes is out of bounds')
  }
  if (typeof raw.timeoutMs !== 'number' || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > 3_600_000) {
    return manifestFail('transfer.timeoutMs is out of bounds')
  }
  if (raw.destinationIsolation !== undefined && raw.destinationIsolation !== 'chroot-sftp') {
    return manifestFail('transfer.destinationIsolation must be chroot-sftp')
  }
  return ok({
    maxBytes: raw.maxBytes,
    timeoutMs: raw.timeoutMs,
    ...(raw.destinationIsolation === undefined ? {} : { destinationIsolation: raw.destinationIsolation }),
  })
}

function parseQuota(raw: unknown): Result<RemoteQuota> {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['windowMs', 'maxOperations', 'maxBytes'])) {
    return manifestFail('a quota block contains unknown fields')
  }
  if (typeof raw.windowMs !== 'number' || !Number.isInteger(raw.windowMs) || raw.windowMs < 1_000 || raw.windowMs > 86_400_000) {
    return manifestFail('quota.windowMs is out of bounds')
  }
  if (typeof raw.maxOperations !== 'number' || !Number.isInteger(raw.maxOperations) || raw.maxOperations < 1 || raw.maxOperations > 1_000_000) {
    return manifestFail('quota.maxOperations is out of bounds')
  }
  if (typeof raw.maxBytes !== 'number' || !Number.isInteger(raw.maxBytes) || raw.maxBytes < 1 || raw.maxBytes > 1024 * 1024 * 1024 * 1024) {
    return manifestFail('quota.maxBytes is out of bounds')
  }
  return ok({ windowMs: raw.windowMs, maxOperations: raw.maxOperations, maxBytes: raw.maxBytes })
}

function parseEnvironment(raw: unknown): Result<RemoteEnvironment> {
  const allowed = [
    'environmentId', 'displayName', 'platform', 'account', 'hostKey', 'namespace', 'transport', 'helper',
    'connection', 'exec', 'transfer', 'quotas', 'credentialIsolation',
  ]
  if (!isRecord(raw) || !hasOnlyKeys(raw, allowed)) {
    return manifestFail('an environment contains unknown fields')
  }
  if (typeof raw.environmentId !== 'string' || !ENVIRONMENT_ID.test(raw.environmentId)) {
    return manifestFail('environmentId must be a lowercase slug')
  }
  if (raw.displayName !== undefined && (typeof raw.displayName !== 'string' || raw.displayName.length === 0 || raw.displayName.length > 120)) {
    return manifestFail('displayName is out of bounds')
  }
  // Target Windows is explicitly unsupported; reject before any registration.
  if (raw.platform === 'win32' || raw.platform === 'windows') {
    return fail('windows-target-unsupported', REMOTE_ERROR_MESSAGES['windows-target-unsupported'])
  }
  if (raw.platform !== 'linux' && raw.platform !== 'darwin') {
    return manifestFail('environment platform must be linux or darwin')
  }
  if (typeof raw.account !== 'string' || raw.account.length === 0 || raw.account.length > 64 || raw.account.includes('\0')) {
    return manifestFail('environment account is invalid')
  }
  if (typeof raw.hostKey !== 'string' || !isValidHostKeyFingerprint(raw.hostKey)) {
    return manifestFail('environment hostKey must be a SHA256 fingerprint')
  }
  if (typeof raw.namespace !== 'string' || raw.namespace.length === 0 || raw.namespace.length > 128
    || raw.namespace.includes('\0') || /\s/u.test(raw.namespace)) {
    return manifestFail('environment namespace is invalid')
  }
  if (raw.transport !== 'helper' && raw.transport !== 'sftp') {
    return manifestFail('environment transport must be helper or sftp')
  }
  const helper = parseHelperSpec(raw.helper)
  if (!helper.ok) return helper
  const connection = parseConnectionSpec(raw.connection)
  if (!connection.ok) return manifestFail('environment connection is invalid')
  const exec = raw.exec === undefined ? ok(undefined) : parseExecSpec(raw.exec)
  if (!exec.ok) return exec
  if (raw.transport === 'helper') {
    if (!helper.value || !connection.value.nodePath || !connection.value.helperPath) return manifestFail('the helper identity and paths are required')
    if (exec.value && !exec.value.shell[0]?.startsWith('/')) return manifestFail('the remote shell must be absolute')
  } else if (helper.value !== null || exec.value !== undefined) {
    return manifestFail('SFTP cannot provide a helper or execute commands')
  }
  const transfer = raw.transfer === undefined ? ok(undefined) : parseTransferSpec(raw.transfer)
  if (!transfer.ok) return transfer
  const quotas = raw.quotas === undefined ? ok(undefined) : parseQuota(raw.quotas)
  if (!quotas.ok) return quotas
  if (raw.credentialIsolation !== 'attested' && raw.credentialIsolation !== 'unattested') {
    return manifestFail('credentialIsolation must be attested or unattested')
  }
  return ok({
    environmentId: raw.environmentId,
    ...(raw.displayName === undefined ? {} : { displayName: raw.displayName }),
    platform: raw.platform,
    account: raw.account,
    hostKey: raw.hostKey,
    namespace: raw.namespace,
    transport: raw.transport,
    helper: helper.value,
    connection: connection.value,
    ...(exec.value === undefined ? {} : { exec: exec.value }),
    ...(transfer.value === undefined ? {} : { transfer: transfer.value }),
    ...(quotas.value === undefined ? {} : { quotas: quotas.value }),
    credentialIsolation: raw.credentialIsolation,
  })
}

function parseOptInsFromBinding(raw: Record<string, unknown>): RemoteOptIns {
  return {
    ...(raw.directoryListing === 'stable-path' ? { directoryListing: 'stable-path' as const } : {}),
    ...(raw.filePreview === 'stable-path' ? { filePreview: 'stable-path' as const } : {}),
    ...(raw.fileSearch === 'stable-path' ? { fileSearch: 'stable-path' as const } : {}),
    ...(raw.fileDownload === 'stable-path' ? { fileDownload: 'stable-path' as const } : {}),
  }
}

function validateOptInsAgainstActions(optIns: RemoteOptIns, actions: readonly RemoteAction[], context: 'manifest' | 'request'): Result<RemoteOptIns> {
  const anyOptIn = REMOTE_OPT_IN_KEYS.some(key => optIns[key] !== undefined)
  if (!anyOptIn) return ok(optIns)
  if (!actions.includes('read')) {
    return context === 'manifest'
      ? manifestFail('file opt-ins require the read action')
      : fail('invalid-arguments', 'file opt-ins require the read action')
  }
  for (const key of ['filePreview', 'fileSearch', 'fileDownload'] as const) {
    if (optIns[key] !== undefined && optIns.directoryListing !== 'stable-path') {
      return context === 'manifest'
        ? manifestFail('file preview/search/download require directoryListing')
        : fail('invalid-arguments', 'file preview/search/download require directoryListing')
    }
  }
  return ok(optIns)
}

function parseBinding(raw: unknown): Result<RemoteBinding> {
  const allowed = [
    'primary', 'environmentId', 'rootId', 'bindingId', 'path', 'directoryListing', 'filePreview',
    'fileSearch', 'fileDownload', 'actions', 'transfers',
  ]
  if (!isRecord(raw) || !hasOnlyKeys(raw, allowed)) {
    return manifestFail('a binding contains unknown fields')
  }
  if (typeof raw.primary !== 'string' || raw.primary.length === 0 || raw.primary.length > 4096 || raw.primary.includes('\0')) {
    return manifestFail('binding primary is invalid')
  }
  if (typeof raw.environmentId !== 'string' || !ENVIRONMENT_ID.test(raw.environmentId)) {
    return manifestFail('binding environmentId is invalid')
  }
  if (typeof raw.rootId !== 'string' || !ROOT_ID.test(raw.rootId)) {
    return manifestFail('binding rootId must be a lowercase root slug')
  }
  if (raw.bindingId !== undefined && (typeof raw.bindingId !== 'string' || !isValidUuid(raw.bindingId))) {
    return manifestFail('bindingId must be a UUID')
  }
  const path = validateRemotePath(raw.path, 'absolute')
  if (!path.ok) return manifestFail('binding path must be a normalized absolute POSIX path')
  for (const key of ['directoryListing', 'filePreview', 'fileSearch', 'fileDownload'] as const) {
    if (raw[key] !== undefined && raw[key] !== 'stable-path') {
      return manifestFail('file opt-ins must be stable-path')
    }
  }
  const optIns = parseOptInsFromBinding(raw)
  if (!Array.isArray(raw.actions) || raw.actions.length < 1 || raw.actions.length > 3) {
    return manifestFail('binding actions must contain 1..3 actions')
  }
  const seen = new Set<string>()
  const actions: RemoteAction[] = []
  for (const action of raw.actions) {
    if (action !== 'read' && action !== 'write' && action !== 'exec') {
      return manifestFail('binding action is invalid')
    }
    if (seen.has(action)) return manifestFail('binding actions must be unique')
    seen.add(action)
    actions.push(action)
  }
  const optInsChecked = validateOptInsAgainstActions(optIns, actions, 'manifest')
  if (!optInsChecked.ok) return optInsChecked
  let transfers: readonly RemoteTransferRule[] | undefined
  if (raw.transfers !== undefined) {
    if (!Array.isArray(raw.transfers) || raw.transfers.length > 128) {
      return manifestFail('transfers must be an array')
    }
    const rules: RemoteTransferRule[] = []
    for (const rule of raw.transfers) {
      if (!isRecord(rule) || !hasExactKeys(rule, ['direction', 'peer'])) {
        return manifestFail('a transfer rule must carry only direction and peer')
      }
      if (rule.direction !== 'import' && rule.direction !== 'export') {
        return manifestFail('transfer direction must be import or export')
      }
      if (!isRecord(rule.peer) || !hasExactKeys(rule.peer, ['environmentId', 'rootId'])) {
        return manifestFail('transfer peer must carry only environmentId and rootId')
      }
      const peerEnv = rule.peer.environmentId
      const peerRoot = rule.peer.rootId
      if (typeof peerEnv !== 'string' || (peerEnv !== 'local' && !ENVIRONMENT_ID.test(peerEnv))) {
        return manifestFail('transfer peer environmentId is invalid')
      }
      if (typeof peerRoot !== 'string' || !ROOT_ID.test(peerRoot)) {
        return manifestFail('transfer peer rootId is invalid')
      }
      rules.push({ direction: rule.direction, peer: { environmentId: peerEnv, rootId: peerRoot } })
    }
    transfers = rules
  }
  return ok({
    primary: raw.primary,
    environmentId: raw.environmentId,
    rootId: raw.rootId,
    ...(raw.bindingId === undefined ? {} : { bindingId: raw.bindingId as Id }),
    path: path.value,
    ...optIns,
    actions,
    ...(transfers === undefined ? {} : { transfers }),
  })
}

function parseRevocation(raw: unknown): Result<RemoteRevocation> {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['environmentId', 'reason'])) {
    return manifestFail('a revocation contains unknown fields')
  }
  if (typeof raw.environmentId !== 'string' || !ENVIRONMENT_ID.test(raw.environmentId)) {
    return manifestFail('revocation environmentId is invalid')
  }
  if (raw.reason !== undefined && (typeof raw.reason !== 'string' || raw.reason.length === 0 || raw.reason.length > 256)) {
    return manifestFail('revocation reason is invalid')
  }
  return ok({
    environmentId: raw.environmentId,
    ...(raw.reason === undefined ? {} : { reason: raw.reason }),
  })
}

/**
 * Strict manifest parser: unknown fields, client pins/deployed facts,
 * credentials and malformed paths are rejected with fixed codes.
 */
export function parseRemoteManifest(raw: unknown): Result<RemoteManifest> {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as unknown
    } catch {
      return manifestFail('the deployment manifest is not valid JSON')
    }
  }
  if (!isRecord(value)) return manifestFail('the deployment manifest must be an object')
  if (!hasOnlyKeys(value, ['schemaVersion', 'configVersion', 'environments', 'bindings', 'revocations', 'quotas'])) {
    return manifestFail('the deployment manifest contains unknown fields')
  }
  if (value.schemaVersion !== 1) return manifestFail('manifest schemaVersion must be 1')
  if (typeof value.configVersion !== 'string' || value.configVersion.length === 0 || value.configVersion.length > 128) {
    return manifestFail('manifest configVersion is invalid')
  }
  if (!Array.isArray(value.environments)) return manifestFail('manifest environments must be an array')
  if (!Array.isArray(value.bindings)) return manifestFail('manifest bindings must be an array')
  if (value.revocations !== undefined && !Array.isArray(value.revocations)) return manifestFail('manifest revocations must be an array')
  const environments: RemoteEnvironment[] = []
  const envIds = new Set<string>()
  for (const entry of value.environments) {
    const parsed = parseEnvironment(entry)
    if (!parsed.ok) return parsed
    if (envIds.has(parsed.value.environmentId)) return manifestFail('duplicate environmentId')
    envIds.add(parsed.value.environmentId)
    environments.push(parsed.value)
  }
  const bindings: RemoteBinding[] = []
  const bindingKeys = new Set<string>()
  for (const entry of value.bindings) {
    const parsed = parseBinding(entry)
    if (!parsed.ok) return parsed
    if (!envIds.has(parsed.value.environmentId)) return manifestFail('binding references an unknown environment')
    const key = JSON.stringify([parsed.value.primary, parsed.value.environmentId, parsed.value.rootId])
    if (parsed.value.actions.includes('exec') && !environments.find(item => item.environmentId === parsed.value.environmentId)?.exec) {
      return manifestFail('exec requires a configured helper deployment')
    }
    if (bindingKeys.has(key)) return manifestFail('duplicate binding for an environment root')
    bindingKeys.add(key)
    if (parsed.value.transfers !== undefined) {
      for (const rule of parsed.value.transfers) {
        if (rule.peer.environmentId !== 'local' && !envIds.has(rule.peer.environmentId)) {
          return manifestFail('transfer peer references an unknown environment')
        }
      }
    }
    bindings.push(parsed.value)
  }
  const revocations: RemoteRevocation[] = []
  const revocationList: readonly unknown[] = Array.isArray(value.revocations) ? value.revocations : []
  if (revocationList.length > 256) return manifestFail('too many revocations')
  for (const entry of revocationList) {
    const parsed = parseRevocation(entry)
    if (!parsed.ok) return parsed
    revocations.push(parsed.value)
  }
  const quotas = value.quotas === undefined ? ok(undefined) : parseQuota(value.quotas)
  if (!quotas.ok) return quotas
  return ok({
    schemaVersion: 1,
    configVersion: value.configVersion,
    environments,
    bindings,
    revocations,
    ...(quotas.value === undefined ? {} : { quotas: quotas.value }),
  })
}

/* -------------------------------------------------------------------------- */
/* Tool argument parsing                                                      */
/* -------------------------------------------------------------------------- */

export type RemoteParsedCopyEndpoint = Readonly<{
  environmentId: string
  rootId: string
  relativePath: string
}>

export type RemoteParsedCopyArguments = Readonly<{
  from: RemoteParsedCopyEndpoint
  to: RemoteParsedCopyEndpoint
}>

export type RemoteParsedBashArguments = Readonly<{
  environmentId: string
  rootId: string
  cwdRelative: string
  command?: string
  argv?: readonly string[]
  timeoutMs: number
  maxOutputBytes?: number
}>

export type RemoteParsedToolArguments =
  | Readonly<{ tool: 'remote_copy'; value: RemoteParsedCopyArguments }>
  | Readonly<{ tool: 'remote_bash'; value: RemoteParsedBashArguments }>

function parseCopyEndpoint(raw: unknown): Result<RemoteParsedCopyEndpoint> {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['environmentId', 'rootId', 'relativePath'])) {
    return fail('invalid-arguments', 'a copy endpoint contains unknown fields')
  }
  let environmentId = 'local'
  if ('environmentId' in raw && raw.environmentId !== undefined) {
    if (typeof raw.environmentId !== 'string' || raw.environmentId.length === 0 || raw.environmentId.length > 128
      || raw.environmentId.includes('\0') || /\s/u.test(raw.environmentId)) {
      return fail('invalid-arguments', 'the copy environmentId must be a non-empty string when supplied')
    }
    environmentId = raw.environmentId
  }
  if (!isSafeLabel(raw.rootId)) return fail('invalid-arguments', 'the copy rootId must be a safe label')
  const relativePath = validateRemotePath(raw.relativePath, 'relative')
  if (!relativePath.ok) return fail('invalid-arguments', 'the copy relativePath must be a normalized relative path')
  return ok({ environmentId, rootId: raw.rootId, relativePath: relativePath.value })
}

function parseBashArguments(raw: unknown): Result<RemoteParsedBashArguments> {
  if (!isRecord(raw)) return fail('invalid-arguments', 'remote_bash arguments must be an object')
  const allowed = ['environmentId', 'rootId', 'cwdRelative', 'command', 'argv', 'timeoutMs', 'maxOutputBytes']
  if (!hasOnlyKeys(raw, allowed)) return fail('invalid-arguments', 'remote_bash arguments contain unknown fields')
  if (!isSafeLabel(raw.environmentId) || raw.environmentId === 'local') {
    return fail('invalid-arguments', 'remote_bash requires a registered remote environmentId')
  }
  if (!isSafeLabel(raw.rootId)) return fail('invalid-arguments', 'remote_bash rootId must be a safe label')
  const hasCommand = raw.command !== undefined
  const hasArgv = raw.argv !== undefined
  if (hasCommand === hasArgv) {
    return fail('invalid-arguments', 'remote_bash requires exactly one of command or argv')
  }
  let command: string | undefined
  let argv: readonly string[] | undefined
  if (hasCommand) {
    if (typeof raw.command !== 'string' || raw.command.length === 0 || raw.command.length > 65_536 || raw.command.includes('\0')) {
      return fail('invalid-arguments', 'remote_bash command must be a bounded non-empty string')
    }
    command = raw.command
  } else {
    if (!Array.isArray(raw.argv) || raw.argv.length < 1 || raw.argv.length > 256) {
      return fail('invalid-arguments', 'remote_bash argv must contain 1..256 entries')
    }
    const list: string[] = []
    for (const entry of raw.argv) {
      if (typeof entry !== 'string' || entry.length > 4096 || entry.includes('\0')) {
        return fail('invalid-arguments', 'remote_bash argv entries must be bounded NUL-free strings')
      }
      list.push(entry)
    }
    if (list[0]!.length === 0) return fail('invalid-arguments', 'remote_bash argv executable must not be empty')
    argv = list
  }
  const cwd = validateRemoteCwdPath(raw.cwdRelative)
  if (!cwd.ok) return fail('invalid-arguments', 'remote_bash cwdRelative must be a normalized relative path')
  if (typeof raw.timeoutMs !== 'number' || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > REMOTE_LIMITS.execMaxTimeoutMs) {
    return fail('invalid-arguments', 'remote_bash timeoutMs must be a positive bounded integer')
  }
  let maxOutputBytes: number | undefined
  if (raw.maxOutputBytes !== undefined) {
    if (typeof raw.maxOutputBytes !== 'number' || !Number.isInteger(raw.maxOutputBytes)
      || raw.maxOutputBytes < 1 || raw.maxOutputBytes > REMOTE_LIMITS.totalPreviewBytes) {
      return fail('invalid-arguments', 'remote_bash maxOutputBytes is out of bounds')
    }
    maxOutputBytes = raw.maxOutputBytes
  }
  return ok({
    environmentId: raw.environmentId,
    rootId: raw.rootId,
    cwdRelative: cwd.value,
    ...(command === undefined ? {} : { command }),
    ...(argv === undefined ? {} : { argv }),
    timeoutMs: raw.timeoutMs,
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
  })
}

export function parseRemoteToolArguments(tool: string, raw: unknown): Result<RemoteParsedToolArguments> {
  if (tool === 'remote_copy') {
    if (!isRecord(raw) || !hasExactKeys(raw, ['from', 'to'])) {
      return fail('invalid-arguments', 'remote_copy requires exactly from and to')
    }
    const from = parseCopyEndpoint(raw.from)
    if (!from.ok) return from
    const to = parseCopyEndpoint(raw.to)
    if (!to.ok) return to
    return ok({ tool: 'remote_copy', value: { from: from.value, to: to.value } })
  }
  if (tool === 'remote_bash') {
    const parsed = parseBashArguments(raw)
    if (!parsed.ok) return parsed
    return ok({ tool: 'remote_bash', value: parsed.value })
  }
  return fail('tool-not-found', 'the named remote tool does not exist')
}

/* -------------------------------------------------------------------------- */
/* Protected management request parser                                        */
/* -------------------------------------------------------------------------- */

export type RemoteManagementOperation = 'hostKey.scan' | 'hostKey.save' | 'connection.save' | 'connection.remove'

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  'hostKey', 'hostKeyLine', 'knownHosts', 'knownHostsLine', 'known_hosts', 'pin', 'privateKey', 'private_key',
  'password', 'passphrase', 'secret', 'secrets', 'credential', 'credentials', 'rawKey', 'rawPrivateKey',
  'authorizedKey', 'keyMaterial', 'token', 'socketTicket', 'deployed', 'deployedAt', 'rawLine',
])

function containsForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > 8) return true
  if (Array.isArray(value)) return value.some(entry => containsForbiddenKey(entry, depth + 1))
  if (!isRecord(value)) return false
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true
    if (key === 'credentialRef') continue
    if (containsForbiddenKey(entry, depth + 1)) return true
  }
  return false
}

export type RemoteConnectionSavePayload = Readonly<{
  environmentId: string
  host: string
  port: number
  user: string
  platform: 'linux' | 'darwin'
  hostKeyFingerprint: string
  credentialRef: string
  helperDigest?: Hash
  connectionId?: Id
}>

export type RemoteManagementRequest =
  | Readonly<{ op: 'hostKey.scan'; host: string; port: number }>
  | Readonly<{ op: 'hostKey.save'; host: string; port: number; selected: RemoteHostKeyCandidate; confirmed: true }>
  | Readonly<{ op: 'connection.save'; connection: RemoteConnectionSavePayload }>
  | Readonly<{ op: 'connection.remove'; environmentId: string }>

const MANAGEMENT_OPS: readonly string[] = ['hostKey.scan', 'hostKey.save', 'connection.save', 'connection.remove']

/**
 * Strict Settings-channel management parser. A request must carry the
 * protected Settings marker and must never carry raw known_hosts lines,
 * private keys, credentials, pins or client-declared deployment facts.
 */
export function parseRemoteManagementRequest(op: string, raw: unknown): Result<RemoteManagementRequest> {
  if (!MANAGEMENT_OPS.includes(op)) return fail('invalid-request', 'unknown remote management operation')
  if (!isRecord(raw)) return fail('invalid-request', 'a management request must be an object')
  if (raw.channel !== REMOTE_SETTINGS_CHANNEL && raw.channel !== 'settings') {
    return fail('unprotected-channel', REMOTE_ERROR_MESSAGES['unprotected-channel'])
  }
  if (raw.protected !== true) return fail('unprotected-channel', REMOTE_ERROR_MESSAGES['unprotected-channel'])
  if (containsForbiddenKey(raw)) {
    return fail('client-authority-rejected', REMOTE_ERROR_MESSAGES['client-authority-rejected'])
  }
  if (op === 'hostKey.scan') {
    if (!hasExactKeys(raw, ['channel', 'protected', 'host', 'port'])) {
      return fail('invalid-request', 'hostKey.scan accepts only channel, protected, host and port')
    }
    const host = validateRemoteHost(raw.host)
    if (!host.ok) return fail('host-key-scan-rejected', REMOTE_ERROR_MESSAGES['host-key-scan-rejected'])
    const port = validateRemotePort(raw.port)
    if (!port.ok) return fail('host-key-scan-rejected', REMOTE_ERROR_MESSAGES['host-key-scan-rejected'])
    return ok({ op: 'hostKey.scan', host: host.value, port: port.value })
  }
  if (op === 'hostKey.save') {
    if (!hasExactKeys(raw, ['channel', 'protected', 'host', 'port', 'selected', 'confirmed'])) {
      return fail('invalid-request', 'hostKey.save accepts only channel, protected, host, port, selected and confirmed')
    }
    const host = validateRemoteHost(raw.host)
    if (!host.ok) return fail('host-key-scan-rejected', REMOTE_ERROR_MESSAGES['host-key-scan-rejected'])
    const port = validateRemotePort(raw.port)
    if (!port.ok) return fail('host-key-scan-rejected', REMOTE_ERROR_MESSAGES['host-key-scan-rejected'])
    if (raw.confirmed !== true) return fail('confirmation-required', REMOTE_ERROR_MESSAGES['confirmation-required'])
    const selected = parseHostKeyCandidate(raw.selected)
    if (!selected.ok) return fail('client-authority-rejected', 'hostKey.save requires exactly one parsed candidate object')
    return ok({ op: 'hostKey.save', host: host.value, port: port.value, selected: selected.value, confirmed: true })
  }
  if (op === 'connection.save') {
    if (!hasExactKeys(raw, ['channel', 'protected', 'connection'])) {
      return fail('invalid-request', 'connection.save accepts only channel, protected and connection')
    }
    const rawConnection = raw.connection
    if (!isRecord(rawConnection)) return fail('invalid-request', 'connection must be an object')
    const allowed = ['environmentId', 'host', 'port', 'user', 'platform', 'hostKeyFingerprint', 'credentialRef', 'helperDigest', 'connectionId']
    if (!hasOnlyKeys(rawConnection, allowed) || !('environmentId' in rawConnection) || !('host' in rawConnection)
      || !('port' in rawConnection) || !('user' in rawConnection) || !('platform' in rawConnection)
      || !('hostKeyFingerprint' in rawConnection) || !('credentialRef' in rawConnection)) {
      return fail('invalid-request', 'connection is missing required fields or carries unknown fields')
    }
    const c = rawConnection
    if (!isSafeLabel(c.environmentId)) return fail('invalid-request', 'connection environmentId is invalid')
    const host = validateRemoteHost(c.host)
    if (!host.ok) return fail('invalid-request', 'connection host is invalid')
    const port = validateRemotePort(c.port)
    if (!port.ok) return fail('invalid-request', 'connection port is invalid')
    if (typeof c.user !== 'string' || c.user.length === 0 || c.user.length > 64 || c.user.startsWith('-')
      || c.user.includes('\0') || /\s/u.test(c.user)) {
      return fail('invalid-request', 'connection user is invalid')
    }
    if (c.platform !== 'linux' && c.platform !== 'darwin') {
      if (c.platform === 'win32') return fail('windows-target-unsupported', REMOTE_ERROR_MESSAGES['windows-target-unsupported'])
      return fail('invalid-request', 'connection platform must be linux or darwin')
    }
    if (!isValidHostKeyFingerprint(c.hostKeyFingerprint)) {
      return fail('host-key-mismatch', REMOTE_ERROR_MESSAGES['host-key-mismatch'])
    }
    if (typeof c.credentialRef !== 'string' || !SAFE_LABEL.test(c.credentialRef)) {
      return fail('invalid-request', 'credentialRef must be an opaque host-owned reference')
    }
    if (c.helperDigest !== undefined && (typeof c.helperDigest !== 'string' || !HASH_HEX.test(c.helperDigest))) {
      return fail('invalid-request', 'helperDigest must be a lowercase sha256 hex')
    }
    if (c.connectionId !== undefined && (typeof c.connectionId !== 'string' || !SAFE_LABEL.test(c.connectionId))) {
      return fail('invalid-request', 'connectionId is invalid')
    }
    return ok({
      op: 'connection.save',
      connection: {
        environmentId: c.environmentId,
        host: host.value,
        port: port.value,
        user: c.user,
        platform: c.platform,
        hostKeyFingerprint: c.hostKeyFingerprint,
        credentialRef: c.credentialRef,
        ...(c.helperDigest === undefined ? {} : { helperDigest: c.helperDigest as Hash }),
        ...(c.connectionId === undefined ? {} : { connectionId: c.connectionId as Id }),
      },
    })
  }
  if (!hasExactKeys(raw, ['channel', 'protected', 'environmentId'])) {
    return fail('invalid-request', 'connection.remove accepts only channel, protected and environmentId')
  }
  if (!isSafeLabel(raw.environmentId)) return fail('invalid-request', 'connection.remove environmentId is invalid')
  return ok({ op: 'connection.remove', environmentId: raw.environmentId })
}

/* -------------------------------------------------------------------------- */
/* Files opt-ins                                                              */
/* -------------------------------------------------------------------------- */

export type RemoteFilesPurpose = 'list' | 'preview' | 'search' | 'download'

export const REMOTE_FILES_REQUIRED_OPT_INS: Readonly<Record<RemoteFilesPurpose, readonly RemoteOptInKey[]>> = Object.freeze({
  list: ['directoryListing'],
  preview: ['filePreview', 'directoryListing'],
  search: ['fileSearch', 'directoryListing'],
  download: ['fileDownload', 'directoryListing'],
})

export type RemoteFilesOptInRequirement = Readonly<{
  purpose: RemoteFilesPurpose
  required: readonly RemoteOptInKey[]
  granted: readonly RemoteOptInKey[]
  missing: readonly RemoteOptInKey[]
  satisfied: boolean
}>

/**
 * Independent opt-in evaluation for one binding and Files purpose. Flags are
 * never inherited from one another; preview/search/download each require
 * their own stable-path declaration plus directoryListing.
 */
export function remoteFilesOptInsFor(
  binding: Pick<RemoteBinding, 'directoryListing' | 'filePreview' | 'fileSearch' | 'fileDownload'>,
  purpose: RemoteFilesPurpose,
): RemoteFilesOptInRequirement {
  const required = REMOTE_FILES_REQUIRED_OPT_INS[purpose]
  const granted = required.filter(key => binding[key] === 'stable-path')
  const missing = required.filter(key => binding[key] !== 'stable-path')
  return { purpose, required, granted, missing, satisfied: missing.length === 0 }
}

export function bindingOptIns(binding: Pick<RemoteBinding, 'directoryListing' | 'filePreview' | 'fileSearch' | 'fileDownload'>): RemoteOptIns {
  return {
    ...(binding.directoryListing === 'stable-path' ? { directoryListing: 'stable-path' as const } : {}),
    ...(binding.filePreview === 'stable-path' ? { filePreview: 'stable-path' as const } : {}),
    ...(binding.fileSearch === 'stable-path' ? { fileSearch: 'stable-path' as const } : {}),
    ...(binding.fileDownload === 'stable-path' ? { fileDownload: 'stable-path' as const } : {}),
  }
}

export function optInsSatisfy(granted: RemoteOptIns, required: readonly RemoteOptInKey[]): boolean {
  return required.every(key => granted[key] === 'stable-path')
}

/* -------------------------------------------------------------------------- */
/* Paths relative to roots / misc                                             */
/* -------------------------------------------------------------------------- */

export function isValidEnvironmentId(value: unknown): value is string {
  return typeof value === 'string' && ENVIRONMENT_ID.test(value)
}

export function isValidRootId(value: unknown): value is string {
  return typeof value === 'string' && ROOT_ID.test(value)
}

export function isSafeLabelValue(value: unknown): value is string {
  return isSafeLabel(value)
}
