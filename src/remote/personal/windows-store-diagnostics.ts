/**
 * The single source of truth for the Windows personal-store diagnostic
 * vocabulary.
 *
 * Tokens are stable, path-free and safe to place on the wire or in Host logs.
 * `windowsPersonalStoreDiagnosticMessage` is the short fixed user-facing cause;
 * `windowsPersonalStoreRefusalReason` is the longer fixed explanation the
 * initiator resolution/status projection publishes. Both never contain a path,
 * SID, DACL byte or secret.
 */

/** Stable, path-free classification of a Windows personal-store failure. */
export type WindowsPersonalStoreDiagnostic =
  | 'store-invalid-path'
  | 'store-parent-not-private'
  | 'store-owner-mismatch'
  | 'store-untrusted-ace'
  | 'store-reparse-point'
  | 'store-unsupported-filesystem'
  | 'store-unsupported-platform'
  | 'store-native-unavailable'
  | 'store-native-failed'
  | 'store-directory-init-failed'
  | 'store-file-untrusted'
  | 'store-read-failed'
  | 'store-write-failed'
  | 'store-busy'

const MESSAGES: Readonly<Record<WindowsPersonalStoreDiagnostic, string>> = {
  'store-invalid-path': 'the Windows personal store path is not a canonical local NTFS file path',
  'store-parent-not-private': 'the Windows personal store directory does not have a protected owner-only DACL',
  'store-owner-mismatch': 'the Windows personal store directory is not owned by the current user',
  'store-untrusted-ace': 'the Windows personal store directory grants access to an untrusted principal',
  'store-reparse-point': 'the Windows personal store path resolves through a reparse point or junction',
  'store-unsupported-filesystem': 'the Windows personal store requires a local fixed NTFS volume',
  'store-unsupported-platform': 'a protected Windows personal store requires win32 x64/arm64',
  'store-native-unavailable': 'the native Windows file security API is unavailable',
  'store-native-failed': 'native Windows file security verification failed',
  'store-directory-init-failed': 'the Windows personal store directory could not be initialized safely',
  'store-file-untrusted': 'a Windows personal store file is not a protected regular file',
  'store-read-failed': 'the Windows personal store could not be read',
  'store-write-failed': 'the Windows personal store could not be written',
  'store-busy': 'the Windows personal store is busy; retry',
}

const REASONS: Readonly<Record<WindowsPersonalStoreDiagnostic, string>> = {
  'store-invalid-path': 'the Windows personal store path is not a canonical local NTFS file path',
  'store-parent-not-private': 'the Windows personal store directory is not protected (its DACL is inherited or not owner-only)',
  'store-owner-mismatch': 'the Windows personal store directory is not owned by the current user',
  'store-untrusted-ace': 'the Windows personal store directory grants access to an untrusted principal',
  'store-reparse-point': 'the Windows personal store path resolves through a reparse point or junction',
  'store-unsupported-filesystem': 'the Windows personal store requires a local fixed NTFS volume',
  'store-unsupported-platform': 'a protected Windows personal store requires win32 x64/arm64',
  'store-native-unavailable': 'the native Windows file security API is unavailable',
  'store-native-failed': 'native Windows file security verification failed',
  'store-directory-init-failed': 'the Windows personal store directory could not be initialized safely',
  'store-file-untrusted': 'a Windows personal store file is not a protected regular file',
  'store-read-failed': 'the Windows personal store could not be read',
  'store-write-failed': 'the Windows personal store could not be written',
  'store-busy': 'the Windows personal store is busy; retry',
}

/** Fixed user-facing cause for one store diagnostic (never a path). */
export const windowsPersonalStoreDiagnosticMessage = (diagnostic: WindowsPersonalStoreDiagnostic | string): string =>
  MESSAGES[diagnostic as WindowsPersonalStoreDiagnostic] ?? MESSAGES['store-read-failed']

/** Fixed longer explanation for the resolution/status projection, or
 * `undefined` for an unknown token (callers keep their generic fallback). */
export const windowsPersonalStoreRefusalReason = (diagnostic: string | undefined): string | undefined =>
  diagnostic === undefined ? undefined : REASONS[diagnostic as WindowsPersonalStoreDiagnostic]
