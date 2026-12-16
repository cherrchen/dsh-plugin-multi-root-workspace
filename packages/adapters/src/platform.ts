/**
 * Platform and physical identity adapters for the S6-2 Authority.
 *
 * Exports the Store kernel lease provider, protected Store path derivation,
 * creation and verification, installation key access, Darwin physical identity
 * evidence and honest per-platform capability reporting. Only POSIX
 * lease/creation and Darwin physical identity are implemented for real;
 * Windows and non-Darwin physical anchors return capability-missing and are
 * reported as NOT_RUN.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/platform
 */

export {
  detectHostPlatform,
  PLATFORM_ERROR_CODES,
  platformAvailability,
  PROTECTED_SIDECAR_SUFFIXES,
  PROTECTED_STORE_LAYOUT,
  type PlatformErrorCode,
  type PlatformFeature,
  type PlatformFeatureAvailability,
} from './platform/shared.ts'
export {
  createPlatformLeaseProvider,
  PlatformLeaseProvider,
  StoreLease,
  type PlatformLeaseOptions,
  type StoreLeaseInit,
} from './platform/lease.ts'
export {
  prepareProtectedStore,
  protectedStorePaths,
  readInstallKey,
  verifyProtectedStore,
  type ProtectedStoreOptions,
  type ProtectedStorePathOptions,
  type ProtectedStorePaths,
} from './platform/protected-store.ts'
export {
  AnchoredDirectory,
  createPhysicalIdentity,
  DARWIN_PHYSICAL_PROOF,
  type CandidateResolver,
  type CandidateSource,
  type PhysicalIdentityAdapter,
  type PhysicalIdentityOptions,
} from './platform/darwin.ts'
