/**
 * Platform and physical identity adapters for the S6-2 Authority.
 *
 * Exports the Store kernel lease provider, protected Store path derivation,
 * creation and verification, installation key access, physical identity and
 * per-platform capability reporting.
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
  consumeLeaseContention,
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
export {
  createNodeLocalFilesPort,
  createNodeContextFsPort,
  createNodeAtomicJsonStore,
  createNodeWorktreeSidecarStore,
  LOCAL_FS_ERROR_CODES,
  type ContextFsDirEntry,
  type ContextFsPathKind,
  type ContextFsPathStat,
  type FeatureLocalByteContent,
  type FeatureLocalEntryKind,
  type FeatureLocalFileEntry,
  type FeatureLocalListing,
  type FeatureLocalPathRequest,
  type FeatureLocalReadRequest,
  type FeatureLocalRelatedRequest,
  type FeatureLocalSearchMatch,
  type FeatureLocalSearchRequest,
  type FeatureLocalSearchResult,
  type FeatureLocalStat,
  type FeatureLocalTextContent,
  type FeatureLocalWatchFrame,
  type LocalDirEntry,
  type LocalFilesPort,
  type LocalFilesPortOptions,
  type LocalFsErrorCode,
  type LocalPathKind,
  type LocalSearchInput,
  type LocalSearchMatch,
  type LocalSearchResult,
  type LocalStat,
  type LocalTextFile,
  type LocalWatchFrame,
  type NodeAtomicJsonStore,
  type NodeContextFsPort,
  type NodeAtomicJsonStoreOptions,
  type NodeWorktreeSidecarStore,
} from './platform/feature-fs.ts'

export { installationRecovery } from './platform/installation-recovery.ts'
