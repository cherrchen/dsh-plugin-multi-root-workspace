/**
 * Shared vocabulary for the platform adapters: stable denial codes, host
 * platform detection, operation budget checks and per-feature capability
 * reporting for the Store lease, protected Store and physical identity.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/platform/shared
 */

import { performance } from 'node:perf_hooks'
import { fail, type Budget, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Platform } from '@dsh-plugin-multi-root-workspace/domain'

/** Denial codes returned by the platform adapters. */
export const PLATFORM_ERROR_CODES = {
  /** The host platform or capability cannot provide the requested primitive. */
  capabilityMissing: 'capability-missing',
  /** Another live process holds the Store kernel lease. */
  registryContended: 'registry-contended',
  /** The lease was released, replaced or its path no longer names the locked file. */
  leaseLost: 'lease-lost',
  /** A trusted ancestor or the protected layout itself is unsafe. */
  storePathUnsafe: 'store-path-unsafe',
  /** A protected directory is missing, symlinked, foreign-owned, widened or has unexpected entries. */
  storeDirUnsafe: 'store-dir-unsafe',
  /** A protected file is missing, symlinked, hard-linked, foreign-owned, widened or malformed. */
  storeFileUnsafe: 'store-file-unsafe',
  /** The dedicated creation helper failed before or while creating protected paths. */
  storeCreateFailed: 'store-create-failed',
  /** A protected path is absent where a complete protected Store is required. */
  storeMissing: 'store-missing',
  /** The requested Profile names a different Store than this adapter instance. */
  storeMismatch: 'store-mismatch',
  /** The root candidate, or a relative child, does not exist. */
  rootMissing: 'root-missing',
  /** The root candidate exists but is not a directory. */
  notADirectory: 'not-a-directory',
  /** Platform evidence cannot prove the object identity or its reuse protection. */
  identityUnverified: 'identity-unverified',
  /** A relative child component is empty, dot, a separator, NUL or a device spelling. */
  relativePathRejected: 'relative-path-rejected',
  /** A relative child was opened from the anchored directory but does not exist. */
  relativeMissing: 'relative-missing',
} as const

/** Union of the stable platform-adapter denial codes. */
export type PlatformErrorCode = (typeof PLATFORM_ERROR_CODES)[keyof typeof PLATFORM_ERROR_CODES]

/** File names inside one protected Store layout. */
export const PROTECTED_STORE_LAYOUT = {
  /** Directory under the protected root that holds each Store. */
  storesDirectory: 'stores',
  /** Prefix of a Store directory name; the suffix is the SHA-256 of the StoreId. */
  storeDirectoryPrefix: 'store-',
  /** Shared identity coordination directory under the protected root. */
  identityDirectory: 'identity',
  /** SQLite database holding one Store's authority records. */
  registryDatabase: 'registry.sqlite',
  /** Kernel lease file for one Store. */
  leaseFile: 'store.lease',
  /** SQLite database holding Profile bindings and high-water marks. */
  identityDatabase: 'identity.sqlite',
  /** Installation secret used for IPC key derivation. */
  installKey: 'install.key',
  /** Number of random bytes in a newly created installation key. */
  installKeyBytes: 32,
} as const

/** SQLite sidecar suffixes a live protected database may create beside the protected files. */
export const PROTECTED_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const

/** Features the platform adapters expose. */
export type PlatformFeature = 'store-lease' | 'protected-store' | 'physical-identity'

/** Availability of one feature on one platform, with its honest reason and evidence state. */
export type PlatformFeatureAvailability = {
  readonly feature: PlatformFeature
  readonly status: 'available' | 'unavailable'
  readonly reason?: string
  /** True only when the current host is Darwin and the feature's real path is exercised there. */
  readonly verifiedOnHost: boolean
}

const PLATFORM_FEATURES: readonly PlatformFeature[] = ['store-lease', 'protected-store', 'physical-identity']

const WINDOWS_REASONS: Readonly<Record<PlatformFeature, string>> = {
  'store-lease': 'Windows Store lease requires a kernel-exclusive file handle; this adapter does not implement or verify one (Windows NOT_RUN)',
  'protected-store': 'Windows protected DACL creation is not implemented; POSIX mode checks are never used to imitate it (Windows NOT_RUN)',
  'physical-identity': 'Windows Volume GUID, FileIdInfo and reparse evidence are not implemented (Windows NOT_RUN)',
}

/**
 * Detect the frozen Platform spelling of the current process.
 * @returns the current platform, or undefined on a host the adapters do not support.
 */
export function detectHostPlatform(): Platform | undefined {
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'linux') return 'linux'
  if (process.platform === 'win32') return 'win32'
  return undefined
}

/**
 * Reject a platform request that cannot be verified on this host.
 * @param requested - optional platform supplied by the caller.
 * @returns the effective platform, or a capability denial for cross-platform or unsupported requests.
 */
export function resolveHostPlatform(requested?: Platform): Result<Platform> {
  const host = detectHostPlatform()
  if (host === undefined) {
    return fail(PLATFORM_ERROR_CODES.capabilityMissing, 'the platform adapters do not support host platform ' + process.platform)
  }
  if (requested === undefined) return { ok: true, value: host }
  if (requested !== host) {
    return fail(
      PLATFORM_ERROR_CODES.capabilityMissing,
      'the ' + requested + ' implementation cannot be executed or verified on this ' + process.platform + ' host (' + (requested === 'linux' ? 'Linux' : 'Windows') + ' NOT_RUN)',
    )
  }
  return { ok: true, value: host }
}

/**
 * Check an operation budget before starting platform work.
 * @param b - caller budget with an abort signal and a monotonic deadline.
 * @returns a cancelled or timeout denial, or undefined when work may start.
 */
export function platformBudgetDenial(b: Budget): Result<never> | undefined {
  if (b.signal.aborted) return fail('cancelled', 'the operation was cancelled')
  if (performance.now() > b.deadlineMonoMs) return fail('timeout', 'the operation deadline passed')
  return undefined
}

/**
 * Report per-feature platform availability without simulating unrun platforms.
 * @param platform - optional target platform; defaults to the current host.
 * @returns one entry per feature, with status, reason and host evidence state.
 */
export function platformAvailability(platform?: Platform): readonly PlatformFeatureAvailability[] {
  const host = detectHostPlatform()
  const target = platform ?? host
  if (target === undefined) {
    return PLATFORM_FEATURES.map(feature => ({
      feature,
      status: 'unavailable' as const,
      reason: 'host platform ' + process.platform + ' is not supported by the platform adapters',
      verifiedOnHost: false,
    }))
  }
  if (target === 'win32') {
    return PLATFORM_FEATURES.map(feature => ({
      feature,
      status: 'unavailable' as const,
      reason: WINDOWS_REASONS[feature],
      verifiedOnHost: false,
    }))
  }
  const verifiedOnHost = host === 'darwin' && target === 'darwin'
  const notRunReason = 'the ' + target + ' real path has not been exercised on this ' + process.platform + ' host (' + (target === 'linux' ? 'Linux' : 'Darwin') + ' NOT_RUN)'
  return PLATFORM_FEATURES.map((feature) => {
    if (feature === 'physical-identity' && target !== 'darwin') {
      return {
        feature,
        status: 'unavailable' as const,
        reason: 'physical identity requires Darwin volume UUID, FileID and VOL_CAP_FMT_PATH_FROM_ID evidence; Linux and Windows physical identity are not implemented (NOT_RUN)',
        verifiedOnHost: false,
      }
    }
    return {
      feature,
      status: 'available' as const,
      ...(verifiedOnHost ? {} : { reason: notRunReason }),
      verifiedOnHost,
    }
  })
}

/**
 * Extract the POSIX errno code from an unknown thrown value.
 * @param error - thrown filesystem, syscall or native error.
 * @returns the string errno code when present, otherwise undefined.
 */
export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as { code?: unknown }
  return typeof candidate.code === 'string' ? candidate.code : undefined
}

/**
 * Format an unknown thrown value for a bounded denial message.
 * @param error - thrown values from fs, child or native calls.
 * @returns a short single-line description suitable for a denial message.
 */
export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/g, ' ').slice(0, 300)
}
