/**
 * S6-5A Files/Search/Preview feature entry.
 *
 * Exposes the frozen Files contracts (INV-FILES-001..011, ACC-FILES-001..014,
 * VOR-16 routing dependency) over injected LocalFilesPort, RemoteFilesIoPort,
 * RemoteFilesAuthorizationPort and ViewerCandidates ports. All side-effectful
 * operations enter through the injected FeatureGate; this module never
 * creates a second Registry, Authority or Scope source and never authorizes
 * by itself.
 */

import type { Budget, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { defaultNewId, defaultScheduler, type FeatureGate, type FeatureScheduler } from './internal/contracts.ts'
import { REMOTE_FILES_LIMITS } from './internal/files-contract.ts'

export {
  FILE_PREVIEW_RESOURCE_PREFIX,
  FILES_AUTH_ERROR_CODES,
  REMOTE_FILES_ENDPOINTS,
  REMOTE_FILES_ERROR_CODES,
  REMOTE_FILES_FAILURES,
  REMOTE_FILES_LIMITS,
  REMOTE_FILE_DOWNLOAD_TRANSPORT,
  REMOTE_FILE_PREVIEW_TRANSPORT,
  REMOTE_FILES_SEARCH_TRANSPORT,
  REMOTE_PREVIEW_RESOURCE_PREFIX,
  classifyFilesError,
  createPreviewResourceId,
  isAuthorizedErrorCode,
  isPreviewResourceAddress,
  isUuidV4,
  parseRemoteFilesRequest,
  parseRemoteFilesResponse,
  remoteFilesBindingAccepts,
  remoteFilesBindingRejection,
  remoteFilesFailureMessage,
  validRemoteName,
  validRemoteRelativePath,
  type FilesAuthErrorCode,
  type FilesErrorClass,
  type FilesRootKind,
  type ParsedRemoteFilesRequest,
  type ParsedRemoteFilesResponse,
  type RemoteEntry,
  type RemoteEntryKind,
  type RemoteFilesAuthorizationAnswer,
  type RemoteFilesAuthorizationRequest,
  type RemoteFilesBinding,
  type RemoteFilesDownloadCancelRequest,
  type RemoteFilesDownloadCancelResult,
  type RemoteFilesDownloadChunk,
  type RemoteFilesDownloadNextRequest,
  type RemoteFilesDownloadStartRequest,
  type RemoteFilesDownloadStartResult,
  type RemoteFilesEndpoint,
  type RemoteFilesEndpointKind,
  type RemoteFilesErrorCode,
  type RemoteFilesListing,
  type RemoteFilesListRequest,
  type RemoteFilesPurpose,
  type RemoteFilesReadContent,
  type RemoteFilesReadRequest,
  type RemoteFilesRemotesListRequest,
  type RemoteFilesSearchMatch,
  type RemoteFilesSearchRequest,
  type RemoteFilesSearchResult,
  type RemoteRemotesEndpointView,
  type RemoteRemotesView,
} from './internal/files-contract.ts'

export {
  fileNodeIdentity,
  localOpenAddress,
  normalizeRootRef,
  parseFileRelativeComponents,
  rootRefKey,
  type FileNodeIdentityInput,
  type RootRef,
} from './internal/files-identity.ts'

export {
  deriveFilesCapabilitySurfaces,
  filesCapabilityAvailable,
  filesPreviewDestinationAvailable,
  filesViewerDestinations,
  type FilesCapabilityPorts,
  type FilesCapabilityState,
  type FilesCapabilitySurfaces,
} from './internal/files-local.ts'

export {
  LocalFilesEngine,
  type LocalByteContent,
  type LocalEntryKind,
  type LocalExpandInput,
  type LocalFileEntry,
  type LocalListing,
  type LocalOpenTarget,
  type LocalReadBytesInput,
  type LocalReadInput,
  type LocalRelatedInput,
  type LocalRootInput,
  type LocalSearchInput,
  type LocalSearchMatch,
  type LocalSearchResult,
  type LocalSelectRootInput,
  type LocalStat,
  type LocalTextContent,
  type LocalTreePaneInput,
  type LocalTreeStateView,
  type LocalWatchFrame,
  type LocalWatchHandle,
  type LocalWatchInput,
  type LocalWatchResult,
  type LocalWatchSubscription,
  type LocalCollapseInput,
  type LocalFilesPort,
  type LocalPathRequest,
  type LocalReadRequest,
  type LocalByteReadRequest,
  type LocalRelatedRequest,
  type LocalSearchPortRequest,
  type LocalWatchRequest,
  type ViewerCandidatesPort,
} from './internal/files-local.ts'

export {
  RemoteFilesEngine,
  REMOTE_FILES_TRANSPORTS,
  type ReadPreviewInput,
  type RemoteAuthorizationChangeResult,
  type RemoteAuthorizationLeaseInput,
  type RemoteControlInput,
  type RemoteCopyPathInput,
  type RemoteDownloadCancelInput,
  type RemoteDownloadInput,
  type RemoteDownloadResult,
  type RemoteFilesAuthorizationGrant,
  type RemoteFilesAuthorizationInput,
  type RemoteFilesAuthorizationPort,
  type RemoteFilesIoPort,
  type RemoteFilesUnsubscribe,
  type RemoteFilesWatchResult,
  type RemoteIoBase,
  type RemoteIoDownloadCancelRequest,
  type RemoteIoDownloadNextRequest,
  type RemoteIoDownloadStartRequest,
  type RemoteIoListRequest,
  type RemoteIoReadRequest,
  type RemoteListInput,
  type RemotePreviewContent,
  type RemotePreviewDestination,
  type RemotePreviewDestinationCheck,
  type RemotePreviewOpenInput,
  type RemotePreviewOpenResult,
  type RemoteRootInput,
  type RemoteRowMenuRef,
  type RemoteRowMenuTarget,
  type RemoteSearchInput,
} from './internal/files-remote.ts'

import { LocalFilesEngine, type LocalFilesPort, type ViewerCandidatesPort } from './internal/files-local.ts'
import { RemoteFilesEngine, type RemoteFilesAuthorizationPort, type RemoteFilesIoPort, type RemotePreviewDestination } from './internal/files-remote.ts'
import { createFilesRuntime } from './internal/files-runtime.ts'
import type {
  LocalByteContent,
  LocalExpandInput,
  LocalListing,
  LocalOpenTarget,
  LocalReadBytesInput,
  LocalReadInput,
  LocalRelatedInput,
  LocalRootInput,
  LocalSearchInput,
  LocalSearchResult,
  LocalSelectRootInput,
  LocalStat,
  LocalTextContent,
  LocalTreePaneInput,
  LocalTreeStateView,
  LocalWatchFrame,
  LocalWatchInput,
  LocalWatchSubscription,
  LocalCollapseInput,
} from './internal/files-local.ts'
import type {
  ReadPreviewInput,
  RemoteAuthorizationChangeResult,
  RemoteAuthorizationLeaseInput,
  RemoteControlInput,
  RemoteCopyPathInput,
  RemoteDownloadCancelInput,
  RemoteDownloadInput,
  RemoteDownloadResult,
  RemoteListInput,
  RemotePreviewContent,
  RemotePreviewDestinationCheck,
  RemotePreviewOpenInput,
  RemotePreviewOpenResult,
  RemoteRowMenuRef,
  RemoteRowMenuTarget,
  RemoteSearchInput,
} from './internal/files-remote.ts'
import type { RemoteFilesListing, RemoteFilesSearchResult } from './internal/files-contract.ts'

export type FileNodeKey = string

export type FilesFeatureLimitsInput = Readonly<{
  entries?: number
  responseBytes?: number
  wireBytes?: number
  deadlineMs?: number
  concurrent?: number
  pathBytes?: number
  absolutePathBytes?: number
  maxRelativeSegments?: number
  waitConcurrent?: number
  waitLeaseMs?: number
  waitAdmissionMs?: number
  previewBytes?: number
  previewResources?: number
  previewContentViews?: number
  previewReadConcurrent?: number
  searchConcurrent?: number
  searchDeadlineMs?: number
  searchEntries?: number
  searchDirectories?: number
  searchDepth?: number
  searchMatches?: number
  searchResponseBytes?: number
  downloadBytes?: number
  downloadBlockBytes?: number
  downloadDeadlineMs?: number
  downloadIdleMs?: number
  downloadConcurrent?: number
}>

export type FilesFeatureOptions = Readonly<{
  gate: FeatureGate
  local?: LocalFilesPort
  remote?: RemoteFilesIoPort
  authorization?: RemoteFilesAuthorizationPort
  viewerCandidates?: ViewerCandidatesPort
  newId?: () => string
  nowMonoMs?: () => number
  scheduler?: FeatureScheduler
  limits?: FilesFeatureLimitsInput
  origin?: OriginRef
  sessionId?: string
}>

export type FilesLocalApi = Readonly<{
  list(input: LocalRootInput, budget?: Budget): Promise<Result<LocalListing>>
  stat(input: LocalRootInput, budget?: Budget): Promise<Result<LocalStat>>
  read(input: LocalReadInput, budget?: Budget): Promise<Result<LocalTextContent>>
  readBytes(input: LocalReadBytesInput, budget?: Budget): Promise<Result<LocalByteContent>>
  readAll(input: LocalRootInput, budget?: Budget): Promise<Result<LocalTextContent>>
  readRelated(input: LocalRelatedInput, budget?: Budget): Promise<Result<LocalTextContent>>
  search(input: LocalSearchInput, budget?: Budget): Promise<Result<LocalSearchResult>>
  watch(input: LocalWatchInput, listener?: (frame: LocalWatchFrame) => void, budget?: Budget): Promise<Result<LocalWatchSubscription>>
  changes(input: LocalWatchInput, listener?: (frame: LocalWatchFrame) => void, budget?: Budget): Promise<Result<LocalWatchSubscription>>
  openTarget(input: LocalRootInput, budget?: Budget): Promise<Result<LocalOpenTarget>>
  selectRoot(input: LocalSelectRootInput, budget?: Budget): Promise<Result<LocalTreeStateView>>
  expand(input: LocalExpandInput, budget?: Budget): Promise<Result<LocalListing>>
  collapse(input: LocalCollapseInput, budget?: Budget): Promise<Result<LocalTreeStateView>>
  treeState(input: LocalTreePaneInput): Result<LocalTreeStateView>
}>

export type FilesRemoteApi = Readonly<{
  list(input: RemoteListInput, budget?: Budget): Promise<Result<RemoteFilesListing>>
  search(input: RemoteSearchInput, budget?: Budget): Promise<Result<RemoteFilesSearchResult>>
  download(input: RemoteDownloadInput, budget?: Budget): Promise<Result<RemoteDownloadResult>>
  downloadCancel(input: RemoteDownloadCancelInput, budget?: Budget): Promise<Result<Readonly<{ cancelled: true }>>>
  openPreview(input: RemotePreviewOpenInput, budget?: Budget): Promise<Result<RemotePreviewOpenResult>>
  readPreview(resource: string | ReadPreviewInput, control?: RemoteControlInput | Budget): Promise<Result<RemotePreviewContent>>
  disposePreview(resource: string, control?: RemoteControlInput | Budget): Promise<Result<Readonly<{ disposed: boolean; count: number }>>>
  previewDestination(resource: string, destination: RemotePreviewDestination, control?: RemoteControlInput | Budget): Promise<Result<RemotePreviewDestinationCheck>>
  previewDestinations(resource: string, control?: RemoteControlInput | Budget): Promise<Result<readonly RemotePreviewDestination[]>>
  copyRemotePath(input: RemoteCopyPathInput, budget?: Budget): Promise<Result<string>>
  rowMenuTarget(input: RemoteRowMenuRef): Result<RemoteRowMenuTarget>
  waitForAuthorizationChange(input: RemoteAuthorizationLeaseInput, budget?: Budget): Promise<Result<RemoteAuthorizationChangeResult>>
}>

export interface FilesFeature {
  readonly remote: FilesRemoteApi
  readonly local: FilesLocalApi

  // Local tree/browse operations
  list(input: LocalRootInput, budget?: Budget): Promise<Result<LocalListing>>
  stat(input: LocalRootInput, budget?: Budget): Promise<Result<LocalStat>>
  read(input: LocalReadInput, budget?: Budget): Promise<Result<LocalTextContent>>
  readBytes(input: LocalReadBytesInput, budget?: Budget): Promise<Result<LocalByteContent>>
  readAll(input: LocalRootInput, budget?: Budget): Promise<Result<LocalTextContent>>
  readRelated(input: LocalRelatedInput, budget?: Budget): Promise<Result<LocalTextContent>>
  search(input: LocalSearchInput, budget?: Budget): Promise<Result<LocalSearchResult>>
  watch(input: LocalWatchInput, listener?: (frame: LocalWatchFrame) => void, budget?: Budget): Promise<Result<LocalWatchSubscription>>
  changes(input: LocalWatchInput, listener?: (frame: LocalWatchFrame) => void, budget?: Budget): Promise<Result<LocalWatchSubscription>>
  openTarget(input: LocalRootInput, budget?: Budget): Promise<Result<LocalOpenTarget>>
  localOpenTarget(input: LocalRootInput, budget?: Budget): Promise<Result<LocalOpenTarget>>

  // Tree state
  selectRoot(input: LocalSelectRootInput, budget?: Budget): Promise<Result<LocalTreeStateView>>
  expand(input: LocalExpandInput, budget?: Budget): Promise<Result<LocalListing>>
  collapse(input: LocalCollapseInput, budget?: Budget): Promise<Result<LocalTreeStateView>>
  treeState(input: LocalTreePaneInput): Result<LocalTreeStateView>

  // Remote operations
  remoteList(input: RemoteListInput, budget?: Budget): Promise<Result<RemoteFilesListing>>
  remoteSearch(input: RemoteSearchInput, budget?: Budget): Promise<Result<RemoteFilesSearchResult>>
  remoteDownload(input: RemoteDownloadInput, budget?: Budget): Promise<Result<RemoteDownloadResult>>
  remoteDownloadCancel(input: RemoteDownloadCancelInput, budget?: Budget): Promise<Result<Readonly<{ cancelled: true }>>>
  listRemote(input: RemoteListInput, budget?: Budget): Promise<Result<RemoteFilesListing>>
  searchRemote(input: RemoteSearchInput, budget?: Budget): Promise<Result<RemoteFilesSearchResult>>
  downloadRemote(input: RemoteDownloadInput, budget?: Budget): Promise<Result<RemoteDownloadResult>>
  openPreview(input: RemotePreviewOpenInput, budget?: Budget): Promise<Result<RemotePreviewOpenResult>>
  readPreview(resource: string | ReadPreviewInput, control?: RemoteControlInput | Budget): Promise<Result<RemotePreviewContent>>
  disposePreview(resource: string, control?: RemoteControlInput | Budget): Promise<Result<Readonly<{ disposed: boolean; count: number }>>>
  previewDestination(resource: string, destination: RemotePreviewDestination, control?: RemoteControlInput | Budget): Promise<Result<RemotePreviewDestinationCheck>>
  previewDestinations(resource: string, control?: RemoteControlInput | Budget): Promise<Result<readonly RemotePreviewDestination[]>>
  copyRemotePath(input: RemoteCopyPathInput, budget?: Budget): Promise<Result<string>>
  remoteRowMenuTarget(input: RemoteRowMenuRef): Result<RemoteRowMenuTarget>
  rowMenuTarget(input: RemoteRowMenuRef): Result<RemoteRowMenuTarget>
  waitForAuthorizationChange(input: RemoteAuthorizationLeaseInput, budget?: Budget): Promise<Result<RemoteAuthorizationChangeResult>>

  dispose(): Promise<void>
}

function withBudget<T extends { budget?: Budget }>(input: T, budget: Budget | undefined): T {
  if (budget === undefined) return input
  return { ...input, budget }
}

function controlFrom(input: RemoteControlInput | Budget | undefined): RemoteControlInput {
  if (input === undefined) return {}
  if ('deadlineMonoMs' in input && 'signal' in input && typeof input.deadlineMonoMs === 'number') {
    return { budget: input as Budget }
  }
  return input as RemoteControlInput
}

function mergeLimits(overrides: FilesFeatureLimitsInput | undefined): typeof REMOTE_FILES_LIMITS {
  if (overrides === undefined) return REMOTE_FILES_LIMITS
  const base = REMOTE_FILES_LIMITS
  const choose = <T>(value: T | undefined, fallback: T): T => value === undefined ? fallback : value
  // The option type carries independent numeric budgets; the cast restores
  // the frozen literal-shaped contract type after the numeric merge.
  const merged = {
    entries: choose(overrides.entries, base.entries),
    responseBytes: choose(overrides.responseBytes, base.responseBytes),
    wireBytes: choose(overrides.wireBytes, base.wireBytes),
    deadlineMs: choose(overrides.deadlineMs, base.deadlineMs),
    concurrent: choose(overrides.concurrent, base.concurrent),
    pathBytes: choose(overrides.pathBytes, base.pathBytes),
    absolutePathBytes: choose(overrides.absolutePathBytes, base.absolutePathBytes),
    maxRelativeSegments: choose(overrides.maxRelativeSegments, base.maxRelativeSegments),
    waitConcurrent: choose(overrides.waitConcurrent, base.waitConcurrent),
    waitLeaseMs: choose(overrides.waitLeaseMs, base.waitLeaseMs),
    waitAdmissionMs: choose(overrides.waitAdmissionMs, base.waitAdmissionMs),
    previewBytes: choose(overrides.previewBytes, base.previewBytes),
    previewResources: choose(overrides.previewResources, base.previewResources),
    previewContentViews: choose(overrides.previewContentViews, base.previewContentViews),
    previewReadConcurrent: choose(overrides.previewReadConcurrent, base.previewReadConcurrent),
    searchConcurrent: choose(overrides.searchConcurrent, base.searchConcurrent),
    searchDeadlineMs: choose(overrides.searchDeadlineMs, base.searchDeadlineMs),
    searchEntries: choose(overrides.searchEntries, base.searchEntries),
    searchDirectories: choose(overrides.searchDirectories, base.searchDirectories),
    searchDepth: choose(overrides.searchDepth, base.searchDepth),
    searchMatches: choose(overrides.searchMatches, base.searchMatches),
    searchResponseBytes: choose(overrides.searchResponseBytes, base.searchResponseBytes),
    downloadBytes: choose(overrides.downloadBytes, base.downloadBytes),
    downloadBlockBytes: choose(overrides.downloadBlockBytes, base.downloadBlockBytes),
    downloadDeadlineMs: choose(overrides.downloadDeadlineMs, base.downloadDeadlineMs),
    downloadIdleMs: choose(overrides.downloadIdleMs, base.downloadIdleMs),
    downloadConcurrent: choose(overrides.downloadConcurrent, base.downloadConcurrent),
    read: {
      ...base.read,
      concurrent: choose(overrides.previewReadConcurrent, base.read.concurrent),
      deadlineMs: choose(overrides.deadlineMs, base.read.deadlineMs),
    },
    search: {
      ...base.search,
      concurrent: choose(overrides.searchConcurrent, base.search.concurrent),
      deadlineMs: choose(overrides.searchDeadlineMs, base.search.deadlineMs),
      entries: choose(overrides.searchEntries, base.search.entries),
      directories: choose(overrides.searchDirectories, base.search.directories),
      depth: choose(overrides.searchDepth, base.search.depth),
      matches: choose(overrides.searchMatches, base.search.matches),
      responseBytes: choose(overrides.searchResponseBytes, base.search.responseBytes),
    },
    download: {
      ...base.download,
      bytes: choose(overrides.downloadBytes, base.download.bytes),
      blockBytes: choose(overrides.downloadBlockBytes, base.download.blockBytes),
      deadlineMs: choose(overrides.downloadDeadlineMs, base.download.deadlineMs),
      idleMs: choose(overrides.downloadIdleMs, base.download.idleMs),
      concurrent: choose(overrides.downloadConcurrent, base.download.concurrent),
    },
  } as unknown as typeof REMOTE_FILES_LIMITS
  return merged
}

export function createFilesFeature(options: FilesFeatureOptions): FilesFeature {
  if (typeof options !== 'object' || options === null || typeof options.gate !== 'object' || options.gate === null) {
    throw new TypeError('createFilesFeature requires an injected FeatureGate')
  }
  const lifetime = new AbortController()
  const scheduler = options.scheduler ?? defaultScheduler
  const runtime = createFilesRuntime({
    gate: options.gate,
    lifetime: lifetime.signal,
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.nowMonoMs === undefined ? {} : { nowMonoMs: options.nowMonoMs }),
  })
  const limits = mergeLimits(options.limits)
  const local = new LocalFilesEngine({
    runtime,
    local: options.local,
    ...(options.viewerCandidates === undefined ? {} : { viewerCandidates: options.viewerCandidates }),
  })
  const newId = options.newId ?? (() => String(defaultNewId()))
  const remoteEngine = new RemoteFilesEngine({
    runtime,
    remote: options.remote,
    authorization: options.authorization,
    ...(options.viewerCandidates === undefined ? {} : { viewerCandidates: options.viewerCandidates }),
    newId,
    scheduler,
    ...(options.nowMonoMs === undefined ? {} : { nowMonoMs: options.nowMonoMs }),
    limits,
  })
  let disposed = false

  const remoteList = async (input: RemoteListInput, budget?: Budget): Promise<Result<RemoteFilesListing>> =>
    await remoteEngine.list(withBudget(input, budget))
  const remoteSearch = async (input: RemoteSearchInput, budget?: Budget): Promise<Result<RemoteFilesSearchResult>> =>
    await remoteEngine.search(withBudget(input, budget))
  const remoteDownload = async (input: RemoteDownloadInput, budget?: Budget): Promise<Result<RemoteDownloadResult>> =>
    await remoteEngine.download(withBudget(input, budget))
  const remoteDownloadCancel = async (input: RemoteDownloadCancelInput, budget?: Budget): Promise<Result<Readonly<{ cancelled: true }>>> =>
    await remoteEngine.cancelDownload(withBudget(input, budget))

  const localList = async (input: LocalRootInput, budget?: Budget): Promise<Result<LocalListing>> =>
    await local.list(withBudget(input, budget))
  const localStat = async (input: LocalRootInput, budget?: Budget): Promise<Result<LocalStat>> =>
    await local.stat(withBudget(input, budget))
  const localRead = async (input: LocalReadInput, budget?: Budget): Promise<Result<LocalTextContent>> =>
    await local.read(withBudget(input, budget))
  const localReadBytes = async (input: LocalReadBytesInput, budget?: Budget): Promise<Result<LocalByteContent>> =>
    await local.readBytes(withBudget(input, budget))
  const localReadAll = async (input: LocalRootInput, budget?: Budget): Promise<Result<LocalTextContent>> =>
    await local.readAll(withBudget(input, budget))
  const localReadRelated = async (input: LocalRelatedInput, budget?: Budget): Promise<Result<LocalTextContent>> =>
    await local.readRelated(withBudget(input, budget))
  const localSearch = async (input: LocalSearchInput, budget?: Budget): Promise<Result<LocalSearchResult>> =>
    await local.search(withBudget(input, budget))
  const localWatch = async (input: LocalWatchInput, listener?: (frame: LocalWatchFrame) => void, budget?: Budget): Promise<Result<LocalWatchSubscription>> =>
    await local.watch(withBudget(input, budget), listener)
  const localChanges = async (input: LocalWatchInput, listener?: (frame: LocalWatchFrame) => void, budget?: Budget): Promise<Result<LocalWatchSubscription>> =>
    await local.changes(withBudget(input, budget), listener)
  const localOpenTarget = async (input: LocalRootInput, budget?: Budget): Promise<Result<LocalOpenTarget>> =>
    await local.openTarget(withBudget(input, budget))
  const localSelectRoot = async (input: LocalSelectRootInput, budget?: Budget): Promise<Result<LocalTreeStateView>> =>
    await local.selectRoot(withBudget(input, budget))
  const localExpand = async (input: LocalExpandInput, budget?: Budget): Promise<Result<LocalListing>> =>
    await local.expand(withBudget(input, budget))
  const localCollapse = async (input: LocalCollapseInput, budget?: Budget): Promise<Result<LocalTreeStateView>> =>
    await local.collapse(withBudget(input, budget))
  const localApi: FilesLocalApi = {
    list: localList,
    stat: localStat,
    read: localRead,
    readBytes: localReadBytes,
    readAll: localReadAll,
    readRelated: localReadRelated,
    search: localSearch,
    watch: localWatch,
    changes: localChanges,
    openTarget: localOpenTarget,
    selectRoot: localSelectRoot,
    expand: localExpand,
    collapse: localCollapse,
    treeState: input => local.treeState(input),
  }
  const remote: FilesRemoteApi = {
    list: remoteList,
    search: remoteSearch,
    download: remoteDownload,
    downloadCancel: remoteDownloadCancel,
    openPreview: async (input, budget) => await remoteEngine.openPreview(withBudget(input, budget)),
    readPreview: async (resource, control) => await remoteEngine.readPreview(resource, controlFrom(control)),
    disposePreview: async (resource, control) => await remoteEngine.disposePreview(resource, controlFrom(control)),
    previewDestination: async (resource, destination, control) =>
      await remoteEngine.previewDestination(resource, destination, controlFrom(control)),
    previewDestinations: async (resource, control) => await remoteEngine.previewDestinations(resource, controlFrom(control)),
    copyRemotePath: async input => await remoteEngine.copyRemotePath(input),
    rowMenuTarget: input => remoteEngine.rowMenuTarget(input),
    waitForAuthorizationChange: async (input, budget) => await remoteEngine.waitForAuthorizationChange(withBudget(input, budget)),
  }

  return {
    remote,
    local: localApi,
    list: localList,
    stat: localStat,
    read: localRead,
    readBytes: localReadBytes,
    readAll: localReadAll,
    readRelated: localReadRelated,
    search: localSearch,
    watch: localWatch,
    changes: localChanges,
    openTarget: localOpenTarget,
    localOpenTarget,
    selectRoot: localSelectRoot,
    expand: localExpand,
    collapse: localCollapse,
    treeState: input => local.treeState(input),
    remoteList,
    remoteSearch,
    remoteDownload,
    remoteDownloadCancel,
    listRemote: remoteList,
    searchRemote: remoteSearch,
    downloadRemote: remoteDownload,
    openPreview: remote.openPreview,
    readPreview: remote.readPreview,
    disposePreview: remote.disposePreview,
    previewDestination: remote.previewDestination,
    previewDestinations: remote.previewDestinations,
    copyRemotePath: remote.copyRemotePath,
    remoteRowMenuTarget: remote.rowMenuTarget,
    rowMenuTarget: remote.rowMenuTarget,
    waitForAuthorizationChange: remote.waitForAuthorizationChange,
    async dispose() {
      if (disposed) return
      disposed = true
      lifetime.abort()
      remoteEngine.dispose()
      local.dispose()
    },
  }
}
