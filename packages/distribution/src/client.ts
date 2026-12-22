/**
 * Browser-safe client composition surface.
 *
 * Re-exports the accepted pure Files capability and node-identity helpers from
 * `@dsh-plugin-multi-root-workspace/features/files` for the root client bundle.
 * Nothing here imports Node builtins or host-side composition modules: the
 * browser assembly consumes only these pure capability/identity contracts.
 *
 * @module @dsh-plugin-multi-root-workspace/distribution/client
 */

export {
  deriveFilesCapabilitySurfaces,
  fileNodeIdentity,
  filesCapabilityAvailable,
  filesPreviewDestinationAvailable,
  filesViewerDestinations,
  localOpenAddress,
  normalizeRootRef,
  parseFileRelativeComponents,
  rootRefKey,
  type FileNodeIdentityInput,
  type FilesCapabilityPorts,
  type FilesCapabilityState,
  type FilesCapabilitySurfaces,
  type RootRef,
} from '@dsh-plugin-multi-root-workspace/features/files'
