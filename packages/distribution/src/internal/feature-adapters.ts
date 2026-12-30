/**
 * Node adapter binding between the private S6-5 feature ports and the
 * existing adapters package. All real filesystem, Git metadata, SSH and
 * atomic-store operations stay inside `@dsh-plugin-multi-root-workspace/adapters`;
 * this file only translates port shapes and serializes the remote metadata
 * store's single write port.
 */
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  addRootCommand,
  approveRootPlan,
  getRootReceipt,
  listRoots,
  proposeRootCommand,
  removeRootCommand,
  submitRootPlan,
  type RootManagementSession,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type {
  AuthorityControlFacade,
  Budget,
  Hash,
  HostContext,
  Id,
  Opaque,
  OriginRef,
  Profile,
  Result,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createNodeAtomicJsonStore,
  createNodeContextFsPort,
  createNodeLocalFilesPort,
  createNodeWorktreeSidecarStore,
  type NodeAtomicJsonStore,
} from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { createNodeGitInventory, type GitWorktreeCandidate, type GitWorktreeInventory } from '@dsh-plugin-multi-root-workspace/adapters/git'
import {
  createTrustedSshHelperPort,
  type GuestConnection,
  type TrustedSshHelperSession,
  type HostKeyCandidate,
  type OpenSshHandle,
  type OpenSshPort,
  type SftpReadStream,
  type TrustedSshHelperConnection,
  type TrustedSshHelperEndpoint,
  type TrustedSshHelperPortOptions,
  type WindowsInitiatorDeploymentJournal,
  type WindowsInitiatorDeploymentRecord,
  type WindowsInitiatorDeploymentStore,
} from '@dsh-plugin-multi-root-workspace/adapters/ssh'
import type { ContextFsPort } from '@dsh-plugin-multi-root-workspace/features/context'
import type {
  LocalFilesPort as FeatureLocalFilesPort,
  RemoteFilesAuthorizationPort,
  RemoteFilesIoPort,
} from '@dsh-plugin-multi-root-workspace/features/files'
import {
  REMOTE_FILE_DOWNLOAD_TRANSPORT,
  REMOTE_FILE_PREVIEW_TRANSPORT,
  REMOTE_FILES_LIMITS,
  REMOTE_FILES_SEARCH_TRANSPORT,
  validRemoteRelativePath,
} from '@dsh-plugin-multi-root-workspace/features/files'
import type {
  RemoteConnectionRecord,
  RemoteFilesEndpoint,
  RemoteHostKeyCandidate,
  RemoteHostKeyPort,
  RemoteLocalIoPort,
  RemoteLocalRootContext,
  RemoteSpawnRequest,
  RemoteSettingsStore,
  RemoteTransportCapabilities,
  RemoteSpawnHandle,
  RemoteStoredState,
  RemoteTransportEndpoint,
  RemoteTransportHandle,
  WindowsInitiatorState,
  WindowsInitiatorStore,
  RemoteTransportPort,
  RemoteTransportStream,
} from '@dsh-plugin-multi-root-workspace/features/remote'
import { createRemoteFeature, type RemoteFeature } from '@dsh-plugin-multi-root-workspace/features/remote'
import {
  WORKTREE_ERROR_CODES,
  type WorktreeCandidate,
  type WorktreeInventoryPort,
  type WorktreeRecheckResult,
  type WorktreeRegistryPort,
  type WorktreeSidecarState,
  type WorktreeRegistryMember,
  type WorktreeSidecarStore,
} from '@dsh-plugin-multi-root-workspace/features/worktrees'

export type NodeFeatureAdapters = Readonly<{
  localFiles: FeatureLocalFilesPort
  contextFs: ContextFsPort
  git: GitWorktreeInventory
}>

export function createNodeFeatureAdapters(
  options: { localFiles?: FeatureLocalFilesPort; supervisedFiles?: boolean } = {},
): NodeFeatureAdapters {
  return {
    localFiles: options.localFiles ??
      createNodeLocalFilesPort(options.supervisedFiles ? { followSymlinks: false } : {}) as unknown as FeatureLocalFilesPort,
    contextFs: createNodeContextFsPort() as unknown as ContextFsPort,
    git: createNodeGitInventory(),
  }
}

/* -------------------------------------------------------------------------- */
/* Worktree port adapters                                                     */
/* -------------------------------------------------------------------------- */

function worktreeCandidate(candidate: GitWorktreeCandidate): WorktreeCandidate {
  return {
    id: String(candidate.id),
    kind: candidate.kind,
    path: candidate.path,
    canonicalPath: candidate.canonicalPath,
    proof: candidate.proof,
    common: candidate.commonDir ?? candidate.common,
    access: candidate.access,
    ambiguousPath: candidate.ambiguousPath,
    ...(candidate.adminId === undefined ? {} : { adminId: candidate.adminId }),
    ...(candidate.adminGitdir === undefined ? {} : { adminGitdir: candidate.adminGitdir }),
    ...(candidate.adminHead === undefined ? {} : { adminHead: candidate.adminHead }),
    ...(candidate.commonHead === undefined ? {} : { commonHead: candidate.commonHead }),
    ...(candidate.branch === undefined ? {} : { branch: candidate.branch }),
    ...(candidate.ambiguousLabel === undefined ? {} : { ambiguousLabel: candidate.ambiguousLabel }),
  }
}

/** Translate the metadata-only Git inventory into the Worktree feature port. */
export function createWorktreeInventoryPort(git: GitWorktreeInventory = createNodeGitInventory()): WorktreeInventoryPort {
  return {
    async discover(primaryRoot: string, budget: Budget): Promise<Result<readonly WorktreeCandidate[]>> {
      const result = await git.discoverWorktrees(primaryRoot, { budget })
      return result.ok ? ok(result.value.map(worktreeCandidate)) : result
    },
    async recheck(primaryRoot: string, candidate: WorktreeCandidate, budget: Budget): Promise<Result<WorktreeRecheckResult>> {
      const result = await git.recheck(primaryRoot, {
        id: candidate.id,
        path: candidate.path,
        canonical: candidate.canonicalPath,
        canonicalPath: candidate.canonicalPath,
        proof: candidate.proof,
        common: candidate.common,
        commonDir: candidate.common,
        kind: candidate.kind,
        access: candidate.access,
        ambiguousPath: candidate.ambiguousPath,
        ...(candidate.adminId === undefined ? {} : { adminId: candidate.adminId }),
        ...(candidate.adminGitdir === undefined ? {} : { adminGitdir: candidate.adminGitdir }),
        ...(candidate.adminHead === undefined ? {} : { adminHead: candidate.adminHead }),
        ...(candidate.commonHead === undefined ? {} : { commonHead: candidate.commonHead }),
        ...(candidate.branch === undefined ? {} : { branch: candidate.branch }),
        ...(candidate.ambiguousLabel === undefined ? {} : { ambiguousLabel: candidate.ambiguousLabel }),
      }, budget)
      if (!result.ok) return result
      return result.value === 'same' || result.value === 'stale' || result.value === 'missing'
        ? ok(result.value)
        : fail('worktree/unavailable', 'the Git inventory returned an unknown recheck verdict')
    },
    async confirmMissing(path: string, expected, _budget: Budget): Promise<Result<boolean>> {
      if (typeof expected.memberId !== 'string' || expected.memberId.length === 0
        || typeof expected.rootAddedAt !== 'string' || expected.rootAddedAt.length === 0
        || !/^[0-9a-f]{64}$/u.test(expected.proof)) {
        return fail('invalid-input', 'the worktree cleanup identity is incomplete')
      }
      // The sidecar proof is validated by the adapter expectation parser; the
      // canonical checkout path binds the absent-path check to this identity.
      const result = await git.confirmMissing(path, { canonical: path, proof: expected.proof })
      if (!result.ok) return result
      return result
    },
  }
}

export function createWorktreeSidecarStore(directory: string | undefined): WorktreeSidecarStore | undefined {
  if (directory === undefined || directory.length === 0) return undefined
  const raw = createNodeWorktreeSidecarStore(directory)
  return {
    async read(primaryKey) {
      const result = await raw.read(primaryKey)
      if (!result.ok) return result
      return ok(result.value === null ? { tracked: [] } : result.value as WorktreeSidecarState)
    },
    async write(primaryKey, state) {
      const result = await raw.write(primaryKey, state)
      return result.ok ? ok(true) : result
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Remote metadata store                                                      */
/* -------------------------------------------------------------------------- */

const EMPTY_REMOTE_STATE: RemoteStoredState = Object.freeze({
  settings: {},
  connections: [],
  hostKeys: [],
  grants: [],
})

function isRemoteStateRecord(value: unknown): value is RemoteStoredState {
  return typeof value === 'object' && value !== null
    && !Array.isArray(value)
    && typeof (value as { settings?: unknown }).settings === 'object'
    && (value as { settings?: unknown }).settings !== null
    && Array.isArray((value as { connections?: unknown }).connections)
    && Array.isArray((value as { hostKeys?: unknown }).hostKeys)
    && Array.isArray((value as { grants?: unknown }).grants)
}

export type FeatureRemoteStore = RemoteSettingsStore & Readonly<{ dispose(): Promise<void> }>

/** Fail-closed store used when no protected data directory was supplied. */
export function createUnavailableRemoteStore(): FeatureRemoteStore {
  return {
    async load(): Promise<Result<RemoteStoredState>> {
      return fail('storage-failed', 'the protected remote metadata directory is unavailable')
    },
    async update(): Promise<Result<RemoteStoredState>> {
      return fail('storage-failed', 'the protected remote metadata directory is unavailable')
    },
    async dispose(): Promise<void> {},
  }
}

/** Non-authoritative metadata only. Never import grants from the candidate JSON store. */
export function createFileRemoteStore(directory: string | undefined): FeatureRemoteStore {
  if (directory === undefined || directory.length === 0) return createUnavailableRemoteStore()
  const store: NodeAtomicJsonStore<unknown> = createNodeAtomicJsonStore<unknown>({
    directory,
    name: 'remote-settings.json',
    mode: 0o600,
    maxBytes: 4 * 1024 * 1024,
  })
  let tail: Promise<void> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.then(() => undefined, () => undefined)
    return run
  }
  const readState = async (): Promise<Result<RemoteStoredState>> => {
    const read = await store.read()
    if (!read.ok) return fail('storage-failed', `the remote metadata store could not be read: ${read.error.message}`)
    if (read.value === null) return ok(EMPTY_REMOTE_STATE)
    if (!isRemoteStateRecord(read.value)) return fail('storage-failed', 'the remote metadata store has an invalid shape')
    return ok({ ...read.value, grants: [] })
  }
  return {
    load: readState,
    update(mutator) {
      return enqueue(async () => {
        const current = await readState()
        if (!current.ok) return current
        let mutated: Result<RemoteStoredState>
        try {
          mutated = mutator(current.value)
        } catch (error) {
          return fail('storage-failed', error instanceof Error ? error.message : 'the remote metadata mutation failed')
        }
        if (!mutated.ok) return mutated
        if (!isRemoteStateRecord(mutated.value)) return fail('storage-failed', 'the remote metadata mutation returned an invalid shape')
        if (mutated.value.grants.length !== 0) return fail('storage-failed', 'remote grants require Authority')
        const written = await store.write({ ...mutated.value, grants: [] })
        if (!written.ok) return fail('storage-failed', `the remote metadata store could not be written: ${written.error.message}`)
        return ok(mutated.value)
      })
    },
    async dispose(): Promise<void> {
      await tail
      await store.dispose()
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Remote host keys and transport                                             */
/* -------------------------------------------------------------------------- */

function hostKeyCandidate(candidate: HostKeyCandidate): RemoteHostKeyCandidate {
  return { type: candidate.type, fingerprint: candidate.fingerprint }
}

export function createOpenSshHostKeyPort(ssh: OpenSshPort): RemoteHostKeyPort {
  return {
    async scanCandidates(host, port, budget) {
      const result = await ssh.scanCandidates(host, port, budget)
      return result.ok ? ok(result.value.map(hostKeyCandidate)) : result
    },
    parseKnownHosts(pin) {
      const result = ssh.parseKnownHosts(pin)
      return result.ok ? ok(result.value.map(hostKeyCandidate)) : result
    },
    async saveKnownHosts(host, port, key, budget) {
      const result = await ssh.saveKnownHosts(host, port, { type: key.type, fingerprint: key.fingerprint }, budget)
      if (!result.ok) return result
      return ok(true)
    },
    currentPin: (host, port, budget) => ssh.currentPin(host, port, budget),
  }
}

// Supplied only by the Host that owns the live, pinned DSH helper.
// No second SSH process may be started from the SFTP connection.
export type BoundHelper = Readonly<{
  generation: string
  currentGeneration(): string
  digest: Hash
  protocol: number
  probe(path: string, budget: Budget): Promise<Result<{ kind: 'object'; value: string }>>
  confine(
    argv: readonly string[],
    policy: { mode: 'read-only' | 'workspace-write'; workspaceRoot: string; sessionId: string },
    signal: AbortSignal,
  ): Promise<{ enforcement: string; argv: readonly string[] }>
  spawn(request: RemoteSpawnRequest, budget: Budget): Promise<Result<RemoteSpawnHandle>>
  dispose(): Promise<void>
}>

export type OpenSshTransportOptions = Readonly<{
  filesOnlyCurrent?: () => boolean
  current?: (endpoint: RemoteTransportEndpoint) => Promise<boolean>
  openGuest?: (endpoint: RemoteTransportEndpoint, connection: RemoteConnectionRecord, budget: Budget) => Promise<Result<GuestConnection>>
  openHelper?: (endpoint: RemoteTransportEndpoint, budget: Budget) => Promise<Result<BoundHelper>>
  ssh: OpenSshPort
  resolveConnection?: (environmentId: string) => Promise<RemoteConnectionRecord | undefined> | RemoteConnectionRecord | undefined
  identityFileFor?: (connection: RemoteConnectionRecord) => string | undefined
}>

/**
 * Translate the production adapters trusted-helper opener into the private
 * composition's BoundHelper shape. This is the default Host Helper provider
 * used by the unified composition root; missing protocol/identity evidence
 * fails closed inside the adapter.
 */
export function createDefaultOpenSshHelper(
  options: TrustedSshHelperPortOptions,
): NonNullable<OpenSshTransportOptions['openHelper']> {
  const open = createTrustedSshHelperPort(options)
  return async (endpoint, budget) => {
    const opened = await open({
      origin: { session: endpoint.origin.session },
      environmentId: endpoint.environmentId,
      rootId: endpoint.rootId,
      connectionId: endpoint.connectionId,
      host: endpoint.host,
      port: endpoint.port,
      path: endpoint.path,
      hostKey: endpoint.hostKey,
      configVersion: endpoint.configVersion,
      helper: endpoint.helper ?? null,
      ...(endpoint.platform === undefined ? {} : { platform: endpoint.platform }),
      ...(endpoint.nodePath === undefined ? {} : { nodePath: endpoint.nodePath }),
      ...(endpoint.helperPath === undefined ? {} : { helperPath: endpoint.helperPath }),
    }, budget)
    if (!opened.ok) return opened
    return wrapHelper(opened.value)
  }
}

function wrapHelper(session: TrustedSshHelperSession): Result<BoundHelper> {
  return ok({
    generation: session.generation,
    currentGeneration: () => session.currentGeneration(),
    digest: session.digest,
    protocol: session.protocol,
    probe: (path, probeBudget) => session.probe(path, probeBudget),
    confine: (argv, policy, signal) => session.confine(argv, policy, signal),
    async spawn(request, spawnBudget) {
      const spawned = await session.spawn(request, spawnBudget)
      if (!spawned.ok) return spawned
      const handle = spawned.value
      return ok({
        callId: request.callId,
        reconcileId: handle.reconcileId,
        started: handle.started,
        exited: handle.exited,
        onOutput: handle.onOutput,
        terminate: handle.terminate,
        waitForExit: handle.waitForExit,
        dispose: () => handle.dispose(),
      })
    },
    dispose: () => session.dispose(),
  })
}

/** Expose the adapter connection shape without leaking feature internals. */
export function toTrustedSshHelperConnection(connection: RemoteConnectionRecord): TrustedSshHelperConnection {
  return {
    connectionId: connection.connectionId,
    environmentId: connection.environmentId,
    host: connection.host,
    port: connection.port,
    user: connection.user,
    platform: connection.platform,
    hostKeyFingerprint: connection.hostKeyFingerprint,
  }
}

/** Expose the adapter endpoint shape for direct adapter tests. */
export function toTrustedSshHelperEndpoint(endpoint: RemoteTransportEndpoint): TrustedSshHelperEndpoint {
  return {
    origin: { session: endpoint.origin.session },
    environmentId: endpoint.environmentId,
    rootId: endpoint.rootId,
    connectionId: endpoint.connectionId,
    host: endpoint.host,
    port: endpoint.port,
    path: endpoint.path,
    hostKey: endpoint.hostKey,
    configVersion: endpoint.configVersion,
    helper: endpoint.helper ?? null,
    ...(endpoint.platform === undefined ? {} : { platform: endpoint.platform }),
    ...(endpoint.nodePath === undefined ? {} : { nodePath: endpoint.nodePath }),
    ...(endpoint.helperPath === undefined ? {} : { helperPath: endpoint.helperPath }),
  }
}

type PendingStage = {
  readonly relativePath: string
  readonly raw: OpenSshHandle
  readonly controller: AbortController
  readonly queue: Uint8Array[]
  readonly waiters: Array<() => void>
  readonly drainWaiters: Array<() => void>
  ended: boolean
  failure: Error | undefined
  queuedBytes: number
  done: Promise<Result<{ readonly stageId: string; readonly stagePath: string; readonly targetPath: string; readonly size: number; readonly digest: Hash }>>
}

/** Translate the OpenSSH adapter into the Remote feature's transport port. */
export function createOpenSshTransportPort(options: OpenSshTransportOptions): RemoteTransportPort & Readonly<{ dispose(): Promise<void> }> {
  const { ssh } = options
  const handles = new Map<Opaque, OpenSshHandle>()
  const endpoints = new Map<Opaque, RemoteTransportEndpoint>()
  const helpers = new Map<Opaque, { session: BoundHelper; endpoint: RemoteTransportEndpoint }>()
  const release = async (raw: OpenSshHandle): Promise<void> => {
    const helper = helpers.get(raw.handle)
    endpoints.delete(raw.handle)
    helpers.delete(raw.handle)
    try { await helper?.session.dispose() } finally { await raw.dispose() }
  }
  const stages = new Map<string, PendingStage>()
  const MAX_STAGE_QUEUE_BYTES = 512 * 1024

  const lookup = async (handle: Opaque): Promise<OpenSshHandle | undefined> => {
    const endpoint = endpoints.get(handle)
    if (!endpoint || (options.current && !await options.current(endpoint))) return undefined
    return handles.get(handle)
  }

  const mapOpen = async (endpoint: RemoteTransportEndpoint, budget: Budget): Promise<Result<OpenSshHandle>> => {
    let connection: RemoteConnectionRecord | undefined
    try {
      connection = options.resolveConnection === undefined ? undefined : await options.resolveConnection(endpoint.environmentId)
    } catch {
      return fail('connection-failed', 'the SSH connection could not be resolved')
    }
    if (options.resolveConnection && (!connection || connection.connectionId !== endpoint.connectionId
      || connection.environmentId !== endpoint.environmentId || connection.host !== endpoint.host
      || connection.port !== endpoint.port || connection.hostKeyFingerprint !== endpoint.hostKey)) {
      return fail('endpoint-withheld', 'the SSH connection identity changed')
    }
    if (connection?.initiator?.backend !== endpoint.initiator?.backend
      || connection?.initiator?.generation !== endpoint.initiator?.generation
      || (options.current && !await options.current(endpoint))) return fail('endpoint-withheld', 'the initiator changed')
    if (endpoint.initiator?.backend === 'wsl-bridge') {
      if (!connection || !options.openGuest || !ssh.attachGuest) return fail('capability-missing', 'guest transport unavailable')
      const guest = await options.openGuest(endpoint, connection, budget)
      if (!guest.ok) return guest
      const { session, helper } = guest.value
      if (budget.signal.aborted || (options.current && !await options.current(endpoint))
        || (endpoint.helper && (!helper || helper.digest !== endpoint.helper.sha256 || helper.protocol !== endpoint.helper.protocol
          || !helper.generation || helper.currentGeneration() !== helper.generation))) {
        session.dispose()
        return fail('endpoint-withheld', 'the guest session changed')
      }
      const attached = ssh.attachGuest(endpoint.host, endpoint.port, endpoint.path, session)
      if (!attached.ok) { session.dispose(); return attached }
      if (helper) {
        const wrapped = wrapHelper(helper)
        if (!wrapped.ok) { await attached.value.dispose(); return wrapped }
        helpers.set(attached.value.handle, { session: wrapped.value, endpoint })
      }
      return attached
    }
    const identityFile = connection === undefined || options.identityFileFor === undefined
      ? undefined
      : options.identityFileFor(connection)
    return await ssh.open({
      host: endpoint.host,
      port: endpoint.port,
      path: endpoint.path,
      expectedHostKey: endpoint.hostKey,
      ...(connection === undefined ? {} : { user: connection.user }),
      ...(identityFile === undefined ? {} : { identityFile }),
    }, budget)
  }

  const validStagePath = (relativePath: string): boolean => {
    if (relativePath.length === 0 || relativePath.includes('\\') || relativePath.includes('\0') || relativePath.startsWith('/')) return false
    return relativePath.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
  }

  const releases = new Map<Opaque, Promise<void>>()
  const openings = new Set<Promise<void>>()
  let shutdown: Promise<void> | undefined
  const drainStages = async (raw?: OpenSshHandle): Promise<void> => {
    const closing: PendingStage[] = []
    for (const [key, pending] of [...stages]) {
      if (raw && !key.startsWith(`${raw.handle}\u0000`)) continue
      stages.delete(key)
      pending.controller.abort()
      pending.ended = true
      if (pending.failure === undefined) pending.failure = new Error('cancelled')
      for (const resolveWait of pending.waiters.splice(0)) resolveWait()
      for (const resolveWait of pending.drainWaiters.splice(0)) resolveWait()
      closing.push(pending)
    }
    await Promise.all(closing.map(async pending => { await pending.done.catch(() => undefined) }))
  }

  const transport: RemoteTransportPort & { dispose(): Promise<void> } = {
    async capabilities() {
      const raw = await ssh.capabilities()
      if (!raw.ok) return raw
      return ok({ ...raw.value, exec: options.openHelper !== undefined } as RemoteTransportCapabilities)
    },
    async pinHost(request, budget) {
      const result = await ssh.pinHost({ host: request.host, port: request.port }, budget)
      return result.ok ? ok(result.value.map(hostKeyCandidate)) : result
    },
    async open(endpoint, budget) {
      if (shutdown) return fail('endpoint-withheld', 'the SSH transport is closing')
      const opening = options.filesOnlyCurrent ? Promise.withResolvers<void>() : undefined
      if (opening) openings.add(opening.promise)
      try {
        if (endpoint.helper && endpoint.initiator?.backend !== 'wsl-bridge' && !options.openHelper) return fail('capability-missing', 'the protected SSH helper is unavailable')
        const opened = await mapOpen(endpoint, budget)
        if (!opened.ok) return opened
        const raw = opened.value
        const checkSource = () => {
          if (!options.filesOnlyCurrent) return undefined
          const interrupted = () => budget.signal.aborted
            ? fail('cancelled', 'the SSH open was cancelled')
            : !(performance.now() < budget.deadlineMonoMs)
              ? fail('timeout', 'the SSH open deadline elapsed')
              : shutdown ? fail('endpoint-withheld', 'the SSH transport is closing') : undefined
          const denied = interrupted()
          if (denied) return denied
          let current = false
          try { current = options.filesOnlyCurrent() === true } catch { /* withhold on missing evidence */ }
          return interrupted() ?? (current ? undefined : fail('endpoint-withheld', 'the SSH source changed'))
        }
        const denied = checkSource()
        if (denied) {
          try { await release(raw) } catch { /* preserve the handoff failure */ }
          return denied
        }
        if (endpoint.helper && endpoint.initiator?.backend !== 'wsl-bridge') {
          let candidate: BoundHelper | undefined
          const discard = async () => {
            try { await candidate?.dispose() } catch { /* preserve the opening failure */ }
            try { await raw.dispose() } catch { /* preserve the opening failure */ }
          }
          try {
            const result = await options.openHelper!(endpoint, budget)
            if (result.ok) candidate = result.value
            if (!result.ok || result.value.digest !== endpoint.helper.sha256 || result.value.protocol !== endpoint.helper.protocol
              || !result.value.generation || result.value.generation !== result.value.currentGeneration()) {
              if (options.filesOnlyCurrent) await discard()
              else {
                if (result.ok) await result.value.dispose()
                await raw.dispose()
              }
              return fail('endpoint-withheld', 'the SSH helper identity is unavailable')
            }
            const stale = checkSource()
            if (stale) {
              await discard()
              return stale
            }
            helpers.set(raw.handle, { session: result.value, endpoint })
          } catch {
            if (options.filesOnlyCurrent) await discard()
            else await raw.dispose()
            return fail('connection-failed', 'the SSH helper could not be opened')
          }
        }
        endpoints.set(raw.handle, endpoint)
        handles.set(raw.handle, raw)
        return ok({
          handle: raw.handle,
          canPublishNew: raw.canPublishNew === true,
          async dispose(): Promise<void> {
            if (options.filesOnlyCurrent) return transport.close(raw.handle)
            const current = handles.get(raw.handle)
            if (current === undefined) return
            handles.delete(raw.handle)
            await release(current)
          },
        })
      } finally {
        if (opening) {
          openings.delete(opening.promise)
          opening.resolve()
        }
      }
    },
    async probe(handle, path, budget) {
      const raw = await lookup(handle)
      if (raw === undefined) return fail('connection-lost', 'the SSH handle is not open')
      const bound = helpers.get(handle)
      if (bound) {
        if (bound.endpoint.path !== path || bound.session.generation !== bound.session.currentGeneration()) {
          return fail('endpoint-withheld', 'the SSH helper generation changed')
        }
        try {
          const result = await bound.session.probe(path, budget)
          return result.ok ? ok({ kind: result.value.kind, value: result.value.value }) : result
        } catch {
          return fail('connection-failed', 'the SSH helper endpoint probe failed')
        }
      }
      const result = await ssh.probe(raw.handle, path, budget)
      return result.ok && (result.value.kind === 'object' || result.value.kind === 'path')
        ? ok({ kind: result.value.kind, value: result.value.value })
        : result.ok ? fail('connection-failed', 'the SSH probe returned an invalid target') : result
    },
    async stat(handle, relativePath, budget) {
      const raw = await lookup(handle)
      if (raw === undefined) return fail('connection-lost', 'the SSH handle is not open')
      const result = await ssh.stat(raw.handle, relativePath, budget)
      if (!result.ok) return result
      if (result.value.kind === 'file' || result.value.kind === 'dir') {
        return ok({ kind: result.value.kind, size: result.value.size as U64 })
      }
      if (result.value.kind === 'absent') return ok({ kind: 'absent', size: '0' as U64 })
      return fail('not-regular-file', 'the remote target is not a regular file or directory')
    },
    async list(handle, relativePath, budget) {
      const raw = await lookup(handle)
      if (raw === undefined) return fail('connection-lost', 'the SSH handle is not open')
      const result = await ssh.list(raw.handle, relativePath, budget)
      return result.ok ? ok(result.value.map(entry => ({ name: entry.name, dir: entry.dir }))) : result
    },
    async read(handle, relativePath, purpose, budget) {
      const raw = await lookup(handle)
      if (raw === undefined) return fail('connection-lost', 'the SSH handle is not open')
      const result = purpose === 'search'
        ? await ssh.readStream(raw.handle, relativePath, REMOTE_FILES_LIMITS.search.ignoreFileBytes, 0, undefined, budget)
        : await ssh.read(raw.handle, relativePath, purpose, budget)
      if (!result.ok) return result
      const stream = result.value as SftpReadStream
      const wrapped: RemoteTransportStream = {
        async pull(offset: U64, limit: number, pullBudget: Budget): Promise<Result<Uint8Array>> {
          if (await lookup(handle) !== raw) return fail('admission-changed', 'the initiator changed')
          return await stream.pull(offset, limit, pullBudget)
        },
        async finish(finishBudget: Budget): Promise<Result<Readonly<{ size: U64; sha256: Hash }>>> {
          if (await lookup(handle) !== raw) return fail('admission-changed', 'the initiator changed')
          const finished = await stream.finish(finishBudget)
          return finished.ok ? ok({ size: finished.value.size as U64, sha256: finished.value.sha256 as Hash }) : finished
        },
        async dispose(): Promise<void> {
          await stream.dispose()
        },
      }
      return ok(wrapped)
    },
    async stage(handle, relativePath, budget) {
      const raw = await lookup(handle)
      if (raw === undefined) return fail('connection-lost', 'the SSH handle is not open')
      if (!validStagePath(relativePath)) return fail('invalid-path', 'the remote stage path is invalid')
      const key = `${raw.handle}\u0000${relativePath}`
      if (stages.has(key)) return fail('already-exists', 'a remote stage for this path is already pending')
      const controller = new AbortController()
      const stageBudget: Budget = {
        signal: AbortSignal.any([budget.signal, controller.signal]),
        deadlineMonoMs: budget.deadlineMonoMs,
      }
      const pending: PendingStage = {
        relativePath,
        raw,
        controller,
        queue: [],
        waiters: [],
        drainWaiters: [],
        ended: false,
        failure: undefined,
        queuedBytes: 0,
        done: Promise.resolve(fail('invalid-transfer', 'the remote stage was not started')),
      }
      const wake = (list: Array<() => void>): void => {
        for (const resolveWait of list.splice(0)) resolveWait()
      }
      const queue = (async function* (): AsyncGenerator<Uint8Array> {
        for (;;) {
          if (pending.failure !== undefined) throw pending.failure
          const chunk = pending.queue.shift()
          if (chunk !== undefined) {
            pending.queuedBytes -= chunk.byteLength
            wake(pending.drainWaiters)
            if (controller.signal.aborted) throw new Error('cancelled')
            yield chunk
            continue
          }
          if (pending.ended) return
          await new Promise<void>(resolve => { pending.waiters.push(resolve) })
        }
      })()
      pending.done = (async () => {
        try {
          const result = await ssh.writeStage(raw.handle, relativePath, queue, stageBudget)
          if (!result.ok) return result
          if (controller.signal.aborted) return fail('cancelled', 'the remote stage was cancelled')
          return ok(result.value)
        } catch {
          return fail('connection-failed', 'the remote stage write failed')
        }
      })()
      stages.set(key, pending)
      const endStage = (error?: Error): void => {
        if (!pending.ended) pending.ended = true
        if (error !== undefined && pending.failure === undefined) pending.failure = error
        wake(pending.waiters)
        wake(pending.drainWaiters)
      }
      const cleanupStage = async (): Promise<void> => {
        if (stages.get(key) === pending) stages.delete(key)
        controller.abort()
        endStage(new Error('cancelled'))
        await pending.done.catch(() => undefined)
      }
      return ok({
        stageId: relativePath as unknown as Id,
        async write(chunk: Uint8Array, writeBudget: Budget): Promise<Result<true>> {
          if (!(chunk instanceof Uint8Array)) return fail('invalid-content', 'the remote stage chunk is not bytes')
          if (writeBudget.signal.aborted) return fail('cancelled', 'the remote stage write was cancelled')
          if (performance.now() >= writeBudget.deadlineMonoMs) return fail('timeout', 'the remote stage write deadline elapsed')
          if (stages.get(key) !== pending || pending.ended) return fail('invalid-transfer', 'the remote stage is no longer active')
          if (pending.failure !== undefined) return fail('connection-failed', 'the remote stage write failed')
          while (pending.queuedBytes >= MAX_STAGE_QUEUE_BYTES && pending.failure === undefined && !pending.ended) {
            if (writeBudget.signal.aborted) return fail('cancelled', 'the remote stage write was cancelled')
            if (performance.now() >= writeBudget.deadlineMonoMs) return fail('timeout', 'the remote stage write deadline elapsed')
            await new Promise<void>(resolve => {
              const onAbort = (): void => { resolve() }
              writeBudget.signal.addEventListener('abort', onAbort, { once: true })
              pending.drainWaiters.push(() => {
                writeBudget.signal.removeEventListener('abort', onAbort)
                resolve()
              })
            })
          }
          if (pending.failure !== undefined) return fail('connection-failed', 'the remote stage write failed')
          if (stages.get(key) !== pending || pending.ended) return fail('invalid-transfer', 'the remote stage is no longer active')
          if (await lookup(handle) !== raw || stages.get(key) !== pending || pending.ended) return fail('admission-changed', 'the initiator changed')
          pending.queue.push(chunk)
          pending.queuedBytes += chunk.byteLength
          wake(pending.waiters)
          return ok(true)
        },
        cleanup: cleanupStage,
        dispose: cleanupStage,
      })
    },
    async publishNew(handle, stageId, digest, budget) {
      const raw = await lookup(handle)
      if (raw === undefined) return fail('connection-lost', 'the SSH handle is not open')
      if (budget.signal.aborted) return fail('cancelled', 'the remote publish was cancelled')
      if (performance.now() >= budget.deadlineMonoMs) return fail('timeout', 'the remote publish deadline elapsed')
      const relativePath = String(stageId)
      if (!validStagePath(relativePath)) return fail('invalid-path', 'the remote stage path is invalid')
      const key = `${raw.handle}\u0000${relativePath}`
      const pending = stages.get(key)
      if (pending === undefined) return fail('invalid-transfer', 'the remote stage is unknown')
      if (stages.get(key) === pending) stages.delete(key)
      pending.ended = true
      for (const resolveWait of pending.waiters.splice(0)) resolveWait()
      const staged = await pending.done
      if (!staged.ok) return staged
      if (staged.value.digest !== digest) return fail('invalid-content', 'the staged bytes do not match the requested digest')
      if (budget.signal.aborted) return fail('cancelled', 'the remote publish was cancelled')
      if (performance.now() >= budget.deadlineMonoMs) return fail('timeout', 'the remote publish deadline elapsed')
      const active = endpoints.get(handle)
      if (!active || (options.current && !await options.current(active))) return fail('admission-changed', 'the initiator changed')
      const published = await ssh.publishNew(raw.handle, relativePath, digest, budget)
      return published
    },
    async spawnBound(handle, request, budget) {
      const raw = await lookup(handle)
      if (raw === undefined) return fail('connection-lost', 'the SSH handle is not open')
      const bound = helpers.get(handle)
      if (!bound) return fail('capability-missing', 'remote execution requires a confined helper')
      const { endpoint, session } = bound
      const valid = () => helpers.get(handle) === bound && session.currentGeneration() === session.generation
        && endpoint.environmentId === request.environmentId && endpoint.rootId === request.rootId
        && endpoint.configVersion === request.configVersion
      if (!valid()) return fail('admission-changed', 'the SSH helper generation changed')
      if (budget.signal.aborted) return fail('cancelled', 'the command was cancelled')
      if (!(performance.now() < budget.deadlineMonoMs)) return fail('timeout', 'the command deadline elapsed')
      let confined: { enforcement: string; argv: readonly string[] }
      try {
        confined = await session.confine(request.argv, {
          mode: 'workspace-write', workspaceRoot: endpoint.path, sessionId: endpoint.origin.session,
        }, budget.signal)
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'cancelled') return fail('cancelled', 'the command was cancelled')
        if (code === 'timeout') return fail('timeout', 'the command deadline elapsed')
        if (code === 'capability-missing') return fail('capability-missing', 'full remote confinement is required')
        return fail('connection-failed', 'the SSH helper confinement failed')
      }
      if (confined.enforcement !== 'full' || !confined.argv.length) return fail('capability-missing', 'full remote confinement is required')
      if (typeof request.cwdRelative === 'string' && request.cwdRelative !== '') {
        if (request.cwdRelative.startsWith('/') || request.cwdRelative.includes('\\') || request.cwdRelative.includes('\0')
          || request.cwdRelative.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
          return fail('invalid-path', 'the command directory leaves the granted root')
        }
        const cwd = endpoint.path === '/' ? `/${request.cwdRelative}` : `${endpoint.path}/${request.cwdRelative}`
        let probed: Result<{ kind: 'object'; value: string }>
        try {
          probed = await session.probe(cwd, budget)
        } catch {
          return fail('connection-failed', 'the SSH helper directory probe failed')
        }
        if (!probed.ok) return fail('invalid-path', 'the command directory is unavailable')
      }
      if (!valid()) return fail('admission-changed', 'the SSH helper generation changed')
      if (budget.signal.aborted) return fail('cancelled', 'the command was cancelled')
      if (!(performance.now() < budget.deadlineMonoMs)) return fail('timeout', 'the command deadline elapsed')
      if (options.current && !await options.current(endpoint)) return fail('admission-changed', 'the initiator changed')
      let spawned: Result<RemoteSpawnHandle>
      try {
        spawned = await session.spawn({ ...request, argv: confined.argv }, budget)
      } catch {
        return fail('connection-failed', 'the remote command could not be started')
      }
      return spawned
    },
    async close(handle) {
      const raw = handles.get(handle)
      if (!raw) return releases.get(handle)
      handles.delete(handle)
      if (options.filesOnlyCurrent) {
        // Publish before aborting stages or invoking any cleanup callback.
        const pending = Promise.resolve().then(async () => {
          await drainStages(raw)
          await release(raw)
        }).finally(() => releases.delete(handle))
        releases.set(handle, pending)
        return pending
      }
      await drainStages(raw)
      await release(raw)
    },
    async dispose(): Promise<void> {
      if (options.filesOnlyCurrent) {
        shutdown ??= Promise.resolve().then(async () => {
          const pending = [...releases.values(), ...Array.from(handles.keys(), handle => transport.close(handle))]
          await Promise.allSettled([...pending, ...openings])
          await drainStages()
          await ssh.dispose()
        })
        return shutdown
      }
      await drainStages()
      for (const raw of [...handles.values()]) {
        try { await release(raw) } catch { /* fixed cleanup */ }
      }
      handles.clear()
      await ssh.dispose()
    },
  }
  return transport
}

/* -------------------------------------------------------------------------- */
/* Remote files bridge                                                        */
/* -------------------------------------------------------------------------- */

const FILES_ERROR_CODES = new Set([
  'provider-unavailable', 'capability-unsupported', 'session-unavailable', 'permission-denied',
  'root-unregistered', 'root-identity-changed', 'binding-changed', 'environment-changed',
  'connection-failed', 'connection-lost', 'directory-not-found', 'not-directory', 'path-escapes-root',
  'timeout', 'cancelled', 'resource-budget', 'invalid-request', 'invalid-listing', 'preview-not-authorized',
  'preview-expired', 'file-not-found', 'not-regular-file', 'file-too-large', 'file-changed',
  'invalid-content', 'search-not-authorized', 'invalid-search', 'download-not-authorized',
  'invalid-transfer', 'invalid-download', 'download-offset-mismatch', 'download-length-mismatch',
  'download-sha256-mismatch', 'capability-missing',
])

function filesFailure<T = never>(code: string): Result<T> {
  const chosen = FILES_ERROR_CODES.has(code) ? code : 'provider-unavailable'
  return fail(chosen, `remote files operation failed (${chosen})`)
}

function mapRemoteAuthFailure(code: string): string {
  switch (code) {
    case 'endpoint-not-registered': return 'root-unregistered'
    case 'endpoint-withheld': return 'binding-changed'
    case 'endpoint-revoked': return 'root-unregistered'
    case 'host-key-mismatch': return 'environment-changed'
    case 'remote-disabled':
    case 'confirmation-required':
    case 'unsupported-mode':
    case 'legacy-broker-rejected': return 'root-unregistered'
    case 'capability-missing':
    case 'capability-unsupported-on-host': return 'capability-unsupported'
    case 'admission-denied':
    case 'session-stale':
    case 'admission-changed': return 'binding-changed'
    case 'storage-failed': return 'provider-unavailable'
    case 'cancelled':
    case 'timeout':
    case 'resource-budget': return code
    default: return 'provider-unavailable'
  }
}

function bindingFromRemote(
  grant: Readonly<{
    actions: readonly string[]
    optIns: Readonly<Record<string, unknown>>
    path: string
  }>,
  capabilities: Readonly<Record<string, boolean>>,
) {
  const stable = (key: string): string | null => grant.optIns[key] === 'stable-path' ? 'stable-path' : null
  return {
    actions: [...grant.actions],
    read: grant.actions.includes('read'),
    directoryListing: stable('directoryListing'),
    filePreview: stable('filePreview'),
    fileSearch: stable('fileSearch'),
    fileDownload: stable('fileDownload'),
    ...(capabilities['sftp-binary-v1'] === true ? { previewTransport: REMOTE_FILE_PREVIEW_TRANSPORT } : {}),
    ...(capabilities['sftp-search-v1'] === true ? { searchTransport: REMOTE_FILES_SEARCH_TRANSPORT } : {}),
    ...(capabilities['sftp-download-v1'] === true ? { downloadTransport: REMOTE_FILE_DOWNLOAD_TRANSPORT } : {}),
  }
}

type RemoteSource = {
  response: object
  origin: OriginRef
  endpoint: RemoteFilesEndpoint
  purpose: 'list' | 'preview' | 'search' | 'download'
  budget: Budget
  signal: AbortSignal
  deadline: number
  busy: boolean
}

type RemoteTransfer = {
  source: RemoteSource
  stop: () => void
  transferId: string
  sessionId: string
  environmentId: string
  rootId: string
  authorization: string
  relativePath: string
  handle: RemoteTransportHandle
  reading: boolean
  cancelled?: boolean
  closing?: Promise<Result<void>>
  stream: RemoteTransportStream
  size: number
  hasher: ReturnType<typeof createHash>
  offset: number
  timer?: ReturnType<typeof setTimeout>
}


export interface RemoteFilesBridge extends Readonly<{
  authorization: RemoteFilesAuthorizationPort
  io: RemoteFilesIoPort
  dispose(): Promise<void>
}> {}

function remoteLocalFailure(code: string): Result<never> {
  switch (code) {
    case 'not-found': return fail('source-unavailable', 'the local copy source is unavailable')
    case 'already-exists': return fail('destination-exists', 'the local copy destination already exists')
    case 'permission-denied':
    case 'not-a-file':
    case 'not-a-directory': return fail('operation-failed', 'the local copy path is unavailable')
    case 'invalid-path':
    case 'store-path-unsafe': return fail('path-escapes-root', 'the local copy path is outside the authorized root')
    case 'file-too-large':
    case 'resource-budget': return fail('resource-budget', 'the local copy exceeds its byte budget')
    case 'cancelled': return fail('cancelled', 'the local copy was cancelled')
    case 'timeout': return fail('timeout', 'the local copy timed out')
    default: return fail('operation-failed', 'the local copy operation failed')
  }
}

function localBoundaryContains(path: string, root: string, platform: RemoteLocalRootContext['platform']): boolean {
  const fold = (value: string): string => platform === 'win32' ? value.toLowerCase() : value
  const separator = platform === 'win32' ? '\\' : '/'
  const normalize = (value: string): string => {
    let out = value.replace(/[\\/]+/gu, separator)
    while (out.length > 1 && out.endsWith(separator)) out = out.slice(0, -1)
    return out
  }
  const target = fold(normalize(path))
  const base = fold(normalize(root))
  return target === base || target.startsWith(base.endsWith(separator) ? base : `${base}${separator}`)
}

/**
 * Default local-copy adapter backed by the real Node files adapter. It is
 * only invoked by the Remote feature after that feature has resolved the live
 * root/authority projection; this layer enforces canonical containment and
 * deny/protected-home boundaries before any local byte is read or written.
 */
export function createNodeRemoteLocalIo(): RemoteLocalIoPort {
  const local = createNodeLocalFilesPort()
  const targetOf = (context: RemoteLocalRootContext, relativePath: string): Result<Readonly<{ path: string; canonicalRoot: string }>> => {
    if (relativePath.length === 0 || relativePath.includes('\\') || relativePath.includes('\0')) {
      return fail('invalid-path', 'the local copy relative path is invalid')
    }
    const segments = relativePath.split('/')
    if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
      return fail('invalid-path', 'the local copy relative path is invalid')
    }
    const candidate = join(context.rootPath, ...segments)
    if (!localBoundaryContains(candidate, context.rootPath, context.platform)) {
      return fail('path-escapes-root', 'the local copy path escapes its root')
    }
    return ok({ path: candidate, canonicalRoot: context.rootPath })
  }

  const secureTarget = async (
    context: RemoteLocalRootContext,
    relativePath: string,
    budget: Budget,
    write: boolean,
  ): Promise<Result<Readonly<{ path: string; canonicalRoot: string; canonicalTarget: string; exists: boolean }>>> => {
    if (write && !context.writable) return fail('destination-read-only', 'the local copy destination is read-only')
    const lexical = targetOf(context, relativePath)
    if (!lexical.ok) return lexical
    const canonicalRoot = await local.canonicalize(context.rootPath, budget)
    if (!canonicalRoot.ok) return remoteLocalFailure(canonicalRoot.error.code)
    const rootCanonical = canonicalRoot.value
    let canonicalTarget: string
    let exists = true
    const canonical = await local.canonicalize(lexical.value.path, budget)
    if (canonical.ok) {
      canonicalTarget = canonical.value
    } else {
      if (canonical.error.code !== 'not-found') return remoteLocalFailure(canonical.error.code)
      exists = false
      const parent = dirname(lexical.value.path)
      const canonicalParent = await local.canonicalize(parent, budget)
      if (!canonicalParent.ok) {
        if (canonicalParent.error.code !== 'not-found') return remoteLocalFailure(canonicalParent.error.code)
        canonicalTarget = join(rootCanonical, ...relativePath.split('/'))
      } else {
        canonicalTarget = join(canonicalParent.value, basename(lexical.value.path))
      }
    }
    const withinCanonical = localBoundaryContains(canonicalTarget, rootCanonical, context.platform)
    if (!withinCanonical) {
      return fail('path-escapes-root', 'the local copy path resolves outside its root')
    }
    // A symlinked final component inside the root is not a regular copy target.
    if (exists) {
      const stat = await local.lstat(lexical.value.path, budget.signal)
      if (stat.ok && stat.value.isSymbolicLink) return fail('path-escapes-root', 'the local copy target must not be a symbolic link')
    }
    if (write) {
      const boundaries = [...context.deniedRoots, ...(context.protectedHome === undefined ? [] : [context.protectedHome])]
      for (const boundary of boundaries) {
        if (localBoundaryContains(canonicalTarget, boundary, context.platform)
          || localBoundaryContains(lexical.value.path, boundary, context.platform)) {
          return fail('destination-read-only', 'the local copy destination is protected')
        }
        const canonicalBoundary = await local.canonicalize(boundary, budget)
        if (canonicalBoundary.ok && localBoundaryContains(canonicalTarget, canonicalBoundary.value, context.platform)) {
          return fail('destination-read-only', 'the local copy destination is protected')
        }
      }
    }
    return ok({ path: lexical.value.path, canonicalRoot: rootCanonical, canonicalTarget, exists })
  }

  return {
    async stat(_rootId, relativePath, budget, context) {
      if (context === undefined) return fail('operation-failed', 'local copy root context is required')
      const target = await secureTarget(context, relativePath, budget, false)
      if (!target.ok) return target
      if (!target.value.exists) return ok({ kind: 'absent', size: '0' as U64 })
      const stat = await local.lstat(target.value.path, budget.signal)
      if (!stat.ok) {
        if (stat.error.code === 'not-found') return ok({ kind: 'absent', size: '0' as U64 })
        return remoteLocalFailure(stat.error.code)
      }
      if (stat.value.isSymbolicLink || stat.value.kind === 'other') return fail('operation-failed', 'the local copy target is not a regular file or directory')
      return ok({
        kind: stat.value.isDirectory ? 'dir' : 'file',
        size: String(stat.value.size) as U64,
      })
    },
    async readStream(_rootId, relativePath, budget, context) {
      if (context === undefined) return fail('operation-failed', 'local copy root context is required')
      const target = await secureTarget(context, relativePath, budget, false)
      if (!target.ok) return target
      if (!target.value.exists) return fail('source-unavailable', 'the local copy source is unavailable')
      const stat = await local.lstat(target.value.path, budget.signal)
      if (!stat.ok) return remoteLocalFailure(stat.error.code)
      if (!stat.value.isFile || stat.value.isSymbolicLink) return fail('operation-failed', 'the local copy source is not a regular file')
      const size = stat.value.size
      return ok({
        size: String(size) as U64,
        async pull(offset, limit, pullBudget) {
          const numericOffset = Number(offset)
          if (!Number.isSafeInteger(numericOffset) || numericOffset < 0 || numericOffset > size) {
            return fail('download-offset-mismatch', 'the local copy offset is invalid')
          }
          const length = Math.max(0, Math.min(limit, size - numericOffset))
          if (length === 0) return ok(new Uint8Array(0))
          const read = await local.readBytes({
            path: target.value.path,
            offset: numericOffset,
            length,
            maxBytes: length,
          }, pullBudget)
          if (!read.ok) return remoteLocalFailure(read.error.code)
          return ok(read.value.bytes)
        },
        async dispose() {},
      })
    },
    async writeNoReplace(_rootId, relativePath, budget, context) {
      if (context === undefined) return fail('operation-failed', 'local copy root context is required')
      if (!context.writable) return fail('destination-read-only', 'the local copy destination is read-only')
      const target = await secureTarget(context, relativePath, budget, true)
      if (!target.ok) return target
      if (target.value.exists) return fail('destination-exists', 'the local copy destination already exists')
      const chunks: Uint8Array[] = []
      let total = 0
      const maxBytes = 16 * 1024 * 1024
      return ok({
        async write(chunk, writeBudget) {
          if (writeBudget.signal.aborted) return fail('cancelled', 'the local copy was cancelled')
          if (!(chunk instanceof Uint8Array)) return fail('invalid-content', 'the local copy chunk is invalid')
          if (total + chunk.byteLength > maxBytes) return fail('copy-too-large', 'the local copy exceeds its byte budget')
          chunks.push(new Uint8Array(chunk))
          total += chunk.byteLength
          return ok(true)
        },
        async publishNew(digest, publishBudget) {
          if (publishBudget.signal.aborted) return fail('cancelled', 'the local copy was cancelled')
          const bytes = new Uint8Array(total)
          let offset = 0
          for (const chunk of chunks) {
            bytes.set(chunk, offset)
            offset += chunk.byteLength
          }
          const actual = createHash('sha256').update(bytes).digest('hex')
          if (actual !== digest) return fail('verification-failed', 'the local copy staged content digest mismatch')
          const written = await local.writeNoReplace(target.value.path, bytes, { mode: 0o600, signal: publishBudget.signal })
          if (!written.ok) return remoteLocalFailure(written.error.code)
          return ok(digest)
        },
        async dispose() { chunks.length = 0 },
      })
    },
  }
}

/**
 * Compose RemoteFeature's binding verification and SSH transport into the
 * Files feature's remote authorization and IO ports. No registry, grant or
 * preview data source is created here.
 */
export function createRemoteFilesBridge(
  remote: Pick<RemoteFeature, 'filesAuthorization' | 'filesEndpoint'>,
  transport: RemoteTransportPort,
  filesOnlyCurrent?: () => boolean,
): RemoteFilesBridge {
  const transfers = new Map<string, RemoteTransfer>()
  const watches = new Set<() => void>()
  // Only an actual response from this bridge can identify an I/O source.
  // Equal Session strings, grant digests and copied responses are insufficient.
  const sources = new WeakMap<object, RemoteSource>()
  let disposed = false
  let disposal: Promise<void> | undefined
  const interrupted = (budget: Budget, signal = budget.signal, deadline = budget.deadlineMonoMs): Result<never> | undefined => {
    if (signal.aborted) return filesFailure('cancelled')
    if (!(performance.now() < deadline)) return filesFailure('timeout')
    if (filesOnlyCurrent && !filesOnlyCurrent()) return filesFailure('binding-changed')
    if (disposed || signal !== budget.signal || deadline !== budget.deadlineMonoMs) return filesFailure('binding-changed')
    return undefined
  }
  // Every step is attempted even after a failure; the caller decides whether
  // an unconfirmed release may still commit.
  const release = async (handle: RemoteTransportHandle, stream?: RemoteTransportStream): Promise<Result<void>> => {
    let confirmed = true
    try { await stream?.dispose() } catch { confirmed = false }
    try { await transport.close(handle.handle) } catch { confirmed = false }
    try { await handle.dispose() } catch { confirmed = false }
    return confirmed ? ok(undefined) : filesFailure('connection-failed')
  }

  const authorization: RemoteFilesAuthorizationPort = {
    async authorize(input, budget) {
      const { origin, purpose: mappedPurpose } = input
      const { signal, deadlineMonoMs: deadline } = budget
      const stopped = () => interrupted(budget, signal, deadline)
      const early = stopped()
      if (early) return early
      if (!origin || origin.session !== input.sessionId ||
        !mappedPurpose || mappedPurpose === 'read') return filesFailure('invalid-request')
      const authorized = await remote.filesAuthorization.authorize({
        origin,
        environmentId: input.environmentId,
        rootId: input.rootId,
        purpose: mappedPurpose,
        budget,
      })
      const afterAuthorization = stopped()
      if (afterAuthorization) return afterAuthorization
      if (!authorized.ok) return filesFailure(mapRemoteAuthFailure(authorized.error.code))
      const grant = authorized.value
      if (!isDeepStrictEqual(grant.origin, origin) || grant.purpose !== mappedPurpose ||
        grant.environmentId !== input.environmentId || grant.rootId !== input.rootId ||
        (input.authorization !== undefined && input.authorization !== grant.grantDigest)) return filesFailure('binding-changed')
      // Keep the public probe request closed. Only the bridge supplies the second argument.
      type Probe = RemoteFeature['filesAuthorization']['probe']
      const probeBinding: (request: Parameters<Probe>[0], budget: Budget) => ReturnType<Probe> =
        remote.filesAuthorization.probe
      const probe = await probeBinding.call(remote.filesAuthorization, {
        origin,
        environmentId: input.environmentId,
        rootId: input.rootId,
      }, budget)
      const afterProbe = stopped()
      if (afterProbe) return afterProbe
      if (!probe.ok) return filesFailure(mapRemoteAuthFailure(probe.error.code))
      const endpoint = await remote.filesEndpoint({
        origin,
        environmentId: input.environmentId,
        rootId: input.rootId,
        authorization: grant.grantDigest,
        budget,
      })
      const afterEndpoint = stopped()
      if (afterEndpoint) return afterEndpoint
      if (!endpoint.ok) return filesFailure(mapRemoteAuthFailure(endpoint.error.code))
      const token = grant.grantDigest
      if (endpoint.value.grantDigest !== token || probe.value.grant.digest !== token ||
        !isDeepStrictEqual(endpoint.value.endpoint.origin, origin) || endpoint.value.endpoint.environmentId !== input.environmentId ||
        endpoint.value.endpoint.rootId !== input.rootId || endpoint.value.endpoint.path !== grant.path ||
        !isDeepStrictEqual(endpoint.value.target, grant.verifiedTarget)) return filesFailure('binding-changed')
      const binding = bindingFromRemote(probe.value.grant, grant.capabilities)
      const response = {
        sessionId: input.sessionId,
        environmentId: input.environmentId,
        rootId: input.rootId,
        path: grant.path,
        rootPath: grant.path,
        absolutePath: grant.path,
        authorization: token,
        incarnation: grant.incarnation,
        bindingDigest: grant.bindingDigest,
        environmentDigest: probe.value.digest,
        binding,
      }
      sources.set(response, {
        response, origin, endpoint: structuredClone(endpoint.value), purpose: mappedPurpose, budget, signal, deadline, busy: false,
      })
      return ok(response)
    },
    async watch(input, listener) {
      const { origin } = input
      if (filesOnlyCurrent || disposed || !origin || origin.session !== input.sessionId) return filesFailure('invalid-request')
      const controller = new AbortController()
      const deadline = performance.now() + 60_000
      const stop = () => {
        watches.delete(stop)
        clearTimeout(timer)
        controller.abort()
      }
      const timer = setTimeout(stop, 60_000)
      timer.unref?.()
      watches.add(stop)
      void remote.filesAuthorization.waitForAuthorizationChange({
        origin,
        environmentId: input.environmentId,
        rootId: input.rootId,
        budget: { signal: controller.signal, deadlineMonoMs: deadline },
        leaseMs: 60_000,
      }).then(result => {
        if (!controller.signal.aborted && result.ok && result.value.changed) listener()
      }).catch(() => undefined).finally(stop)
      return ok(stop)
    },
    async listRemotes(input) {
      if (input.origin === undefined) return ok({ endpoints: [] })
      const grants = await remote.filesAuthorization.listBindings({ origin: input.origin })
      if (!grants.ok) return grants
      const endpointsView = grants.value.map(grant => {
        const optIns = grant.optIns
        const state = grant.state
        const listed = optIns.directoryListing === 'stable-path'
        return {
          environmentId: grant.environmentId,
          rootId: grant.rootId,
          path: grant.path,
          state,
          actions: [...grant.actions],
          ...(listed && optIns.filePreview === 'stable-path' ? { preview: REMOTE_FILE_PREVIEW_TRANSPORT } : {}),
          ...(listed && optIns.fileSearch === 'stable-path' ? { search: REMOTE_FILES_SEARCH_TRANSPORT } : {}),
          ...(listed && optIns.fileDownload === 'stable-path' ? { download: REMOTE_FILE_DOWNLOAD_TRANSPORT } : {}),
          ...(listed ? { capabilities: { read: grant.actions.includes('read'), write: grant.actions.includes('write'), exec: grant.actions.includes('exec'), receive: true, send: true } } : {}),
          ...(state === 'registered' ? { browseAuthorization: grant.digest } : {}),
          ...(grant.verifiedTarget === null ? { reason: 'endpoint-withheld' } : {}),
        }
      })
      return ok({ endpoints: endpointsView })
    },
  }

  type Input = { source?: object; sessionId: string; environmentId: string; rootId: string; authorization: string }
  const sourceOf = (input: Input) => {
    const source = input.source && sources.get(input.source)
    if (!source) return
    const { endpoint, grantDigest } = source.endpoint
    if (endpoint.origin.session === input.sessionId && endpoint.environmentId === input.environmentId &&
      endpoint.rootId === input.rootId && grantDigest === input.authorization) return source
  }
  // Operations still acquiring their handle hold no registered transfer; the
  // bridge shutdown joins this set before reporting closed.
  const inflight = new Set<Promise<unknown>>()
  const withVerifiedHandle = <T>(
    input: Input, budget: Budget, action: 'list' | 'preview' | 'download',
    body: (handle: Opaque, source: RemoteSource, retain: () => RemoteTransportHandle, stopped: () => Result<never> | undefined) => Promise<Result<T>>,
  ): Promise<Result<T>> => {
    const source = sourceOf(input)
    if (!source || source.busy || source.budget !== budget || (source.purpose !== action &&
      !(source.purpose === 'search' && action !== 'download'))) return Promise.resolve(filesFailure('binding-changed'))
    // One list, preview read or download start consumes its response before
    // yielding. DFS uses the same response serially until its request ends.
    source.busy = true
    if (source.purpose !== 'search') sources.delete(source.response)
    const stopped = () => interrupted(budget, source.signal, source.deadline)
    let handle: RemoteTransportHandle | undefined
    let retained = false
    const operation = (async (): Promise<Result<T>> => {
      try {
        const early = stopped()
        if (early) return early
        const validated = await remote.filesEndpoint({
          origin: source.origin,
          environmentId: input.environmentId,
          rootId: input.rootId,
          authorization: input.authorization,
          budget,
        })
        const afterEndpoint = stopped()
        if (afterEndpoint) return afterEndpoint
        if (!validated.ok) return filesFailure(mapRemoteAuthFailure(validated.error.code))
        if (!isDeepStrictEqual(validated.value, source.endpoint)) return filesFailure('binding-changed')
        const opened = await transport.open(validated.value.endpoint, budget)
        if (!opened.ok) return stopped() ?? filesFailure(opened.error.code)
        handle = opened.value
        const afterOpen = stopped()
        if (afterOpen) return afterOpen
        const probe = await transport.probe(handle.handle, source.endpoint.endpoint.path, budget)
        const afterProbe = stopped()
        if (afterProbe) return afterProbe
        if (!probe.ok) return filesFailure(probe.error.code)
        if (!isDeepStrictEqual(probe.value, source.endpoint.target)) return filesFailure('root-identity-changed')
        const result = await body(handle.handle, source, () => {
          retained = true
          return opened.value
        }, stopped)
        return retained ? result : stopped() ?? result
      } catch {
        return stopped() ?? filesFailure('connection-failed')
      } finally {
        if (handle && !retained) await release(handle)
        source.busy = false
      }
    })()
    inflight.add(operation)
    void operation.finally(() => { inflight.delete(operation) })
    return operation
  }

  const readAllBytes = async (
    stream: RemoteTransportStream,
    maxBytes: number,
    budget: Budget,
    stopped: () => Result<never> | undefined,
  ): Promise<Result<Readonly<{ bytes: Uint8Array; size: number; sha256: Hash }>>> => {
    const chunks: Uint8Array[] = []
    let total = 0
    while (total < maxBytes) {
      const beforePull = stopped()
      if (beforePull) return beforePull
      const limit = Math.min(128 * 1024, maxBytes - total)
      const pulled = await stream.pull(String(total) as U64, limit, budget)
      if (!pulled.ok) return filesFailure(pulled.error.code)
      if (pulled.value.byteLength === 0) break
      total += pulled.value.byteLength
      if (total > maxBytes) return filesFailure('file-too-large')
      chunks.push(pulled.value)
    }
    const beforeFinish = stopped()
    if (beforeFinish) return beforeFinish
    const finished = await stream.finish(budget)
    if (!finished.ok) return filesFailure(finished.error.code)
    if (Number(finished.value.size) > maxBytes) return filesFailure('file-too-large')
    if (Number(finished.value.size) !== total) return filesFailure('invalid-content')
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== finished.value.sha256) return filesFailure('invalid-content')
    return ok({ bytes, size: total, sha256: finished.value.sha256 })
  }

  const io: RemoteFilesIoPort = {
    async list(input, budget) {
      return await withVerifiedHandle(input, budget, 'list', async handle => {
        const listed = await transport.list(handle, input.relativePath, budget)
        if (!listed.ok) return filesFailure(listed.error.code)
        return ok({
          entries: listed.value.map(entry => ({ name: entry.name, type: entry.dir ? 'directory' as const : 'file' as const })),
          truncated: false,
        })
      })
    },
    async read(input, budget) {
      const { relativePath, maxBytes: requestedLimit } = input
      const search = sourceOf(input)?.purpose === 'search'
      if (search && (!validRemoteRelativePath(relativePath) ||
        !/(?:^|\/)\.(?:gitignore|rgignore|ignore|git\/info\/exclude)$/u.test(relativePath))) return filesFailure('search-not-authorized')
      return await withVerifiedHandle(input, budget, 'preview', async (handle, _source, _retain, stopped) => {
        const limit = search ? REMOTE_FILES_LIMITS.search.ignoreFileBytes : REMOTE_FILES_LIMITS.previewBytes
        const maxBytes = Math.min(requestedLimit ?? limit, limit)
        const stats = await transport.stat(handle, relativePath, budget)
        if (!stats.ok) return filesFailure(stats.error.code)
        if (stats.value.kind === 'absent') return filesFailure('file-not-found')
        if (stats.value.kind !== 'file') return filesFailure('not-regular-file')
        if (Number(stats.value.size) > maxBytes) return filesFailure('file-too-large')
        const afterStat = stopped()
        if (afterStat) return afterStat
        const opened = await transport.read(handle, relativePath, search ? 'search' : 'preview', budget)
        if (!opened.ok) return filesFailure(opened.error.code)
        try {
          const read = await readAllBytes(opened.value, maxBytes, budget, stopped)
          if (!read.ok) return read
          return ok({ kind: 'file', size: read.value.size, complete: true, bytes: read.value.bytes })
        } finally {
          try { await opened.value.dispose() } catch { /* fixed cleanup */ }
        }
      })
    },
    async downloadStart(input, budget) {
      return await withVerifiedHandle(input, budget, 'download', async (handle, source, retain, stopped) => {
        const stats = await transport.stat(handle, input.relativePath, budget)
        if (!stats.ok) return filesFailure(stats.error.code)
        if (stats.value.kind === 'absent') return filesFailure('file-not-found')
        if (stats.value.kind !== 'file') return filesFailure('not-regular-file')
        const sizeNumber = Number(stats.value.size)
        if (!Number.isSafeInteger(sizeNumber) || sizeNumber < 0) return filesFailure('file-too-large')
        if (sizeNumber > REMOTE_FILES_LIMITS.downloadBytes) return filesFailure('file-too-large')
        const transferId = randomUUID()
        const hasher = createHash('sha256')
        const afterStat = stopped()
        if (afterStat) return afterStat
        const streamRead = await transport.read(handle, input.relativePath, 'download', budget)
        if (!streamRead.ok) return filesFailure(streamRead.error.code)
        const afterRead = stopped()
        if (afterRead || transfers.has(transferId)) {
          await streamRead.value.dispose()
          return afterRead ?? filesFailure('invalid-transfer')
        }
        const transfer: RemoteTransfer = {
          source,
          stop: () => { void cleanupTransfer(transfer) },
          transferId,
          sessionId: input.sessionId,
          environmentId: input.environmentId,
          rootId: input.rootId,
          authorization: input.authorization,
          relativePath: input.relativePath,
          handle: retain(),
          reading: false,
          stream: streamRead.value,
          size: sizeNumber,
          hasher,
          offset: 0,
        }
        transfers.set(transferId, transfer)
        source.signal.addEventListener('abort', transfer.stop, { once: true })
        const timer = setTimeout(transfer.stop, Math.min(60_000, source.deadline - performance.now()))
        timer.unref?.()
        transfer.timer = timer
        return ok({ transferId, size: sizeNumber })
      })
    },
    async downloadNext(input, budget) {
      const existing = findTransfer(input, budget)
      if (existing === undefined) return interrupted(budget) ?? filesFailure('invalid-transfer')
      if (existing.reading) return filesFailure('invalid-transfer')
      existing.reading = true
      const interruption = () => interrupted(budget, existing.source.signal, existing.source.deadline)
        ?? (existing.cancelled ? filesFailure('cancelled') : undefined)
      const stopped = () => interruption() ?? (existing.closing ? filesFailure('binding-changed') : undefined)
      try {
        const early = stopped()
        if (early) return early
        const fresh = await remote.filesEndpoint({
          origin: existing.source.origin,
          environmentId: input.environmentId,
          rootId: input.rootId,
          authorization: input.authorization,
          budget,
        })
        const afterEndpoint = stopped()
        if (afterEndpoint) return afterEndpoint
        if (!fresh.ok) {
          await cleanupTransfer(existing)
          return filesFailure(mapRemoteAuthFailure(fresh.error.code))
        }
        if (!isDeepStrictEqual(fresh.value, existing.source.endpoint)) {
          await cleanupTransfer(existing)
          return filesFailure('binding-changed')
        }
        if (input.offset < 0 || input.offset > existing.size) return filesFailure('download-offset-mismatch')
        if (input.offset === existing.size) {
          const verified = await existing.stream.finish(budget)
          const afterFinish = stopped()
          if (afterFinish) return afterFinish
          if (!verified.ok) {
            await cleanupTransfer(existing)
            return filesFailure(verified.error.code)
          }
          if (Number(verified.value.size) !== existing.size) {
            await cleanupTransfer(existing)
            return filesFailure('download-length-mismatch')
          }
          if (existing.offset !== existing.size) {
            await cleanupTransfer(existing)
            return filesFailure('download-length-mismatch')
          }
          const digest = existing.hasher.digest('hex') as Hash
          if (digest !== verified.value.sha256) {
            await cleanupTransfer(existing)
            return filesFailure('download-sha256-mismatch')
          }
          const released = await cleanupTransfer(existing)
          const withheld = interruption()
          if (withheld) return withheld
          if (!released.ok) return released
          return ok({ offset: existing.size, done: true, bytes: new Uint8Array(0), sha256: digest })
        }
        if (input.offset !== existing.offset) return filesFailure('download-offset-mismatch')
        const remaining = existing.size - input.offset
        const limit = Math.min(REMOTE_FILES_LIMITS.download.blockBytes, remaining)
        const chunks: Uint8Array[] = []
        let length = 0
        while (length < limit) {
          const part = Math.min(128 * 1024, limit - length)
          const pulled = await existing.stream.pull(String(existing.offset + length) as U64, part, budget)
          const afterPull = stopped()
          if (afterPull) return afterPull
          if (!pulled.ok) {
            await cleanupTransfer(existing)
            return filesFailure(pulled.error.code)
          }
          if (pulled.value.byteLength === 0 || pulled.value.byteLength > part) {
            await cleanupTransfer(existing)
            return filesFailure('download-length-mismatch')
          }
          chunks.push(pulled.value)
          length += pulled.value.byteLength
        }
        if (length === 0) return filesFailure('download-length-mismatch')
        const bytes = new Uint8Array(length)
        let cursor = 0
        for (const chunk of chunks) {
          bytes.set(chunk, cursor)
          cursor += chunk.byteLength
        }
        existing.hasher.update(bytes)
        existing.offset = input.offset + length
        return ok({ offset: input.offset, done: false, bytes })
      } catch {
        const failure = stopped() ?? filesFailure('connection-failed')
        await cleanupTransfer(existing)
        return failure
      } finally {
        existing.reading = false
        if (stopped()) await cleanupTransfer(existing)
      }
    },
    async downloadCancel(input, budget) {
      const existing = findTransfer(input, budget, true)
      if (existing === undefined) return filesFailure('invalid-transfer')
      existing.cancelled = true
      await cleanupTransfer(existing)
      return ok({ cancelled: true })
    },
    async remotesList(input, budget) {
      const list = authorization.listRemotes
      return list === undefined ? ok({ endpoints: [] }) : await list(input, budget)
    },
  }

  const findTransfer = (input: Input & Readonly<{
    transferId: string
    sessionId: string
    environmentId: string
    rootId: string
    authorization: string
    relativePath: string
  }>, budget: Budget, cancel = false): RemoteTransfer | undefined => {
    const transfer = transfers.get(input.transferId)
    if (!transfer || (transfer.closing && !cancel)) return undefined
    if (transfer.source.response !== input.source || transfer.source.budget !== budget) {
      // A separately authorized cancel may release this exact transfer only.
      const fresh = cancel && sourceOf(input)
      if (!fresh || fresh.purpose !== 'download' || fresh.budget !== budget ||
        interrupted(budget, fresh.signal, fresh.deadline) || !isDeepStrictEqual(transfer.source.endpoint, fresh.endpoint)) return undefined
      sources.delete(fresh.response)
    }
    if (transfer.sessionId !== input.sessionId
      || transfer.environmentId !== input.environmentId
      || transfer.rootId !== input.rootId
      || transfer.authorization !== input.authorization
      || transfer.relativePath !== input.relativePath) return undefined
    return transfer
  }

  // Abort can start release before the Files engine calls downloadCancel.
  // Keep the transfer addressable for cleanup only until the handle is gone.
  const cleanupTransfer = (transfer: RemoteTransfer): Promise<Result<void>> => {
    if (transfer.closing) return transfer.closing
    transfer.source.signal.removeEventListener('abort', transfer.stop)
    if (transfer.timer !== undefined) clearTimeout(transfer.timer)
    transfer.closing = Promise.resolve()
      .then(() => release(transfer.handle, transfer.stream))
      .finally(() => { transfers.delete(transfer.transferId) })
    return transfer.closing
  }

  return {
    authorization,
    io,
    dispose(): Promise<void> {
      if (disposal) return disposal
      disposed = true
      for (const stop of watches) stop()
      const drain = (async () => {
        // Starts still acquiring their stream register no transfer; joining
        // them lets their release finish instead of leaking the handle.
        while (inflight.size !== 0) await Promise.all([...inflight])
        await Promise.all([...transfers.values()].map(cleanupTransfer))
      })()
      disposal = drain.then(() => undefined)
      return disposal
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Local ephemeral store for tests and isolated callers replaced by caller    */
/* -------------------------------------------------------------------------- */

export function emptyRemoteStoredState(): RemoteStoredState {
  return EMPTY_REMOTE_STATE
}

export { createRemoteFeature }


/* -------------------------------------------------------------------------- */
/* Application root-management adapter for Worktree registry mutations        */
/* -------------------------------------------------------------------------- */

export type ApplicationWorktreeRegistryOptions = Readonly<{
  authority: AuthorityControlFacade
  host: HostContext
  sessionFor: (origin: OriginRef, budget: Budget) => Promise<Result<RootManagementSession>>
  list: (origin: OriginRef, budget: Budget) => Promise<Result<readonly WorktreeRegistryMember[]>>
  nowMonoMs?: () => number
  newRequestId?: () => Id
}>

/**
 * Register the Worktree registry port over the S6-2 application commands and
 * the Authority's single write port. Each mutation proposes a real command,
 * binds the trusted host interaction, approves and submits with a fresh
 * request id; no second registry or direct store write exists.
 */
export function createApplicationWorktreeRegistryPort(options: ApplicationWorktreeRegistryOptions): WorktreeRegistryPort {
  const nowMonoMs = options.nowMonoMs ?? (() => performance.now())
  const newRequestId = options.newRequestId ?? (() => randomUUID() as Id)
  const deps = {
    host: options.host,
    authority: options.authority,
    nowMonoMs,
  }
  const confirmAndSubmit = async (
    session: RootManagementSession,
    plan: import('@dsh-plugin-multi-root-workspace/application/ports').Plan,
    budget: Budget,
  ): Promise<Result<import('@dsh-plugin-multi-root-workspace/application/ports').Receipt>> => {
    const interaction = await options.authority.bindInteraction(plan.id, budget)
    if (!interaction.ok) return interaction
    const token = await approveRootPlan(deps, { planId: plan.id, interaction: interaction.value, budget })
    if (!token.ok) return token
    const request = newRequestId()
    const receipt = await submitRootPlan(deps, { planId: plan.id, token: token.value, request, budget })
    if (!receipt.ok) return receipt
    if (receipt.value.request !== request || receipt.value.digest !== plan.digest
      || receipt.value.rev !== (BigInt(plan.version.rev) + 1n).toString()) {
      return fail('outcome-unknown', 'the worktree receipt did not match the plan', { correlation: request })
    }
    return receipt
  }
  return {
    list: options.list,
    async addNew(origin, candidate, budget) {
      const session = await options.sessionFor(origin, budget)
      if (!session.ok) return session
      const before = await listRoots(deps, session.value)
      if (!before.ok) return before
      const source = options.host.origin(session.value.live, session.value.sessionId)
      if (!source.ok) return source
      if (source.value.session !== origin.session || source.value.epoch !== origin.epoch
        || source.value.hostRun !== origin.hostRun
        || !isDeepStrictEqual(source.value.key, before.value.key)) {
        return fail('session-stale', 'the worktree source changed')
      }
      const bound = await options.authority.bindCandidate(candidate.path, budget)
      if (!bound.ok) return bound
      const plan = await proposeRootCommand(deps, {
        ...session.value,
        command: addRootCommand(bound.value, candidate.access),
      })
      if (!plan.ok) {
        if (plan.error.code === 'root-limit' || plan.error.code === 'already-registered' || plan.error.code === 'candidate-not-found') {
          return ok({ status: 'not-eligible', reason: plan.error.message })
        }
        return plan
      }
      if (!isDeepStrictEqual(plan.value.version, before.value.version)) {
        await options.authority.cancel(plan.value.id, budget)
        return ok({ status: 'prompt-stale', reason: 'the registry changed before the worktree plan was confirmed' })
      }
      const receipt = await confirmAndSubmit(session.value, plan.value, budget)
      if (!receipt.ok) {
        if (receipt.error.code === 'already-committed' || receipt.error.code === 'revision-conflict') {
          return ok({ status: 'prompt-stale', reason: receipt.error.message })
        }
        return receipt
      }
      const unknown = () => fail<never>('outcome-unknown', 'the committed worktree membership could not be verified', { correlation: receipt.value.request })
      try {
        const stored = await getRootReceipt(deps, { ...session.value, request: receipt.value.request })
        if (!stored.ok || stored.value === null || !isDeepStrictEqual(stored.value, receipt.value)) return unknown()
        const after = await options.authority.management(source.value, budget)
        if (!after.ok) return unknown()
        const view = after.value
        const stamp = plan.value.version
        if (!isDeepStrictEqual(view.key, source.value.key)
          || view.version.hostRun !== stamp.hostRun
          || view.version.gen !== stamp.gen
          || view.version.composition !== stamp.composition
          || view.version.compositionEpoch !== stamp.compositionEpoch
          || view.version.capabilityEpoch !== stamp.capabilityEpoch
          || view.version.registration !== stamp.registration
          || view.version.rev !== receipt.value.rev) {
          return unknown()
        }
        const prior = before.value
        if (prior.version.incarnations.length !== prior.rows.length
          || view.version.incarnations.length !== view.rows.length
          || view.rows.length !== prior.rows.length + 1
          || !prior.rows.every((row, index) => view.rows[index]!.member.id === row.id
            && view.rows[index]!.incarnation === prior.version.incarnations[index])
          || !prior.version.incarnations.every((incarnation, index) => view.version.incarnations[index] === incarnation)) {
          return unknown()
        }
        const added = view.rows[prior.rows.length]!
        if (prior.rows.some(row => row.id === added.member.id)
          || prior.version.incarnations.includes(added.incarnation)
          || added.path !== candidate.path
          || added.member.access !== candidate.access
          || added.member.state !== 'available'
          || added.addedAt.length === 0
          || view.version.incarnations[prior.rows.length] !== added.incarnation) {
          return unknown()
        }
        const again = options.host.origin(session.value.live, session.value.sessionId)
        if (!again.ok || !isDeepStrictEqual(again.value, source.value)) return unknown()
        return ok({ status: 'added', memberId: added.member.id, rootAddedAt: added.addedAt })
      } catch {
        return unknown()
      }
    },
    async removeTracked(origin, memberId, expected, budget) {
      const session = await options.sessionFor(origin, budget)
      if (!session.ok) return session
      const members = await options.list(origin, budget)
      if (!members.ok) return members
      const current = members.value.find(member => member.id === memberId)
      if (current === undefined || current.path !== expected.path || current.addedAt !== expected.rootAddedAt) {
        return ok({ status: 'not-eligible', reason: WORKTREE_ERROR_CODES.promptStale })
      }
      const plan = await proposeRootCommand(deps, {
        ...session.value,
        command: removeRootCommand(memberId),
      })
      if (!plan.ok) {
        if (plan.error.code === 'root-not-found' || plan.error.code === 'member-not-found') {
          return ok({ status: 'not-eligible', reason: plan.error.message })
        }
        return plan
      }
      const receipt = await confirmAndSubmit(session.value, plan.value, budget)
      if (!receipt.ok) {
        if (receipt.error.code === 'already-committed' || receipt.error.code === 'revision-conflict') {
          return ok({ status: 'not-eligible', reason: receipt.error.message })
        }
        return receipt
      }
      return ok({ status: 'removed' })
    },
    refresh(origin, budget) {
      return options.list(origin, budget)
    },
  }
}


/* -------------------------------------------------------------------------- */
/* Windows initiator protected selection store                                */
/* -------------------------------------------------------------------------- */

function initialWindowsInitiatorState(): WindowsInitiatorState {
  return {
    version: 0,
    selection: null,
    backend: null,
    stage: 'unset',
    active: false,
    generation: null,
    selectionId: null,
    retired: [],
  }
}

function isWindowsInitiatorState(value: unknown): value is WindowsInitiatorState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Number.isInteger(record.version) && (record.version as number) >= 0
    && (record.selection === null || typeof record.selection === 'object')
    && typeof record.stage === 'string'
    && typeof record.active === 'boolean'
    && Array.isArray(record.retired)
}

/** Atomic, serialized compare-and-swap store for the Windows initiator selection. */
export function createFileWindowsInitiatorStore(directory: string | undefined, profile: Profile): WindowsInitiatorStore {
  const store = directory === undefined || directory.length === 0
    ? undefined
    : createNodeAtomicJsonStore<unknown>({ directory, name: 'windows-initiator.json', mode: 0o600, maxBytes: 512 * 1024 })
  let state: WindowsInitiatorState = initialWindowsInitiatorState()
  let tail: Promise<void> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.then(() => undefined, () => undefined)
    return run
  }
  const loadState = async (): Promise<Result<WindowsInitiatorState>> => {
    if (store === undefined) return ok(state)
    const read = await store.read()
    if (!read.ok) return fail('storage-failed', `the Windows initiator store could not be read: ${read.error.message}`)
    if (read.value === null) {
      state = initialWindowsInitiatorState()
    } else if (!isWindowsInitiatorState(read.value)) {
      return fail('storage-failed', 'the Windows initiator store has an invalid shape')
    } else {
      state = read.value
    }
    return ok(state)
  }
  return {
    async load() {
      return await enqueue(async () => await loadState())
    },
    async compareAndSwap(expectedVersion, next) {
      const update = async (): Promise<Result<WindowsInitiatorState>> => {
        const current = await loadState()
        if (!current.ok) return current
        if (current.value.version !== expectedVersion) return fail('revision-conflict', 'the Windows initiator selection changed')
        if (!isWindowsInitiatorState(next)) return fail('storage-failed', 'the Windows initiator selection is invalid')
        const stored: WindowsInitiatorState = { ...next, version: expectedVersion + 1 }
        if (store !== undefined) {
          const written = await store.write(stored)
          if (!written.ok) return fail('storage-failed', `the Windows initiator store could not be written: ${written.error.message}`)
        }
        state = stored
        return ok(stored)
      }
      return enqueue(() => store ? store.withExclusiveLock(profile, update) : update())
    },
  }
}

function isDeploymentRecord(value: unknown): value is WindowsInitiatorDeploymentRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const hash = (entry: unknown): boolean => typeof entry === 'string' && /^[0-9a-f]{64}$/u.test(entry)
  const selection = record.selection
  if (typeof selection !== 'object' || selection === null || Array.isArray(selection)) return false
  const selected = selection as Record<string, unknown>
  const validSelection = selected.kind === 'windows-openssh'
    || (selected.kind === 'wsl-bridge' && typeof selected.distribution === 'string'
      && (selected.user === undefined || typeof selected.user === 'string'))
  return validSelection
    && typeof record.selectionId === 'string' && record.selectionId.length > 0
    && typeof record.deploymentId === 'string' && record.deploymentId.length > 0
    && Array.isArray(record.pins) && record.pins.length > 0 && record.pins.every(pin => typeof pin === 'string')
    && hash(record.treeDigest) && hash(record.evidenceDigest) && hash(record.proofDigest)
    && typeof record.recordedAtMonoMs === 'number' && Number.isFinite(record.recordedAtMonoMs)
}

function parseDeploymentJournal(value: unknown): Result<WindowsInitiatorDeploymentJournal> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('storage-failed', 'the Windows initiator deployment journal has an invalid shape')
  }
  const record = value as Record<string, unknown>
  if (!Number.isInteger(record.version) || (record.version as number) < 0
    || !Array.isArray(record.records) || record.records.length > 256
    || !record.records.every(isDeploymentRecord)) {
    return fail('storage-failed', 'the Windows initiator deployment journal is invalid')
  }
  return ok({
    version: record.version as number,
    records: record.records as readonly WindowsInitiatorDeploymentRecord[],
  })
}

/** Durable, serialized CAS journal for Host-minted Windows deployment records. */
export function createFileWindowsInitiatorDeploymentStore(
  directory: string | undefined,
  profile: Profile,
): WindowsInitiatorDeploymentStore & Readonly<{ dispose(): Promise<void> }> {
  const store = directory === undefined || directory.length === 0
    ? undefined
    : createNodeAtomicJsonStore<unknown>({ directory, name: 'windows-initiator-deployments.json', mode: 0o600, maxBytes: 1024 * 1024 })
  let journal: WindowsInitiatorDeploymentJournal = { version: 0, records: [] }
  let tail: Promise<void> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.then(() => undefined, () => undefined)
    return run
  }
  const loadJournal = async (): Promise<Result<WindowsInitiatorDeploymentJournal>> => {
    if (store === undefined) return ok(journal)
    const read = await store.read()
    if (!read.ok) return fail('storage-failed', `the Windows initiator deployment journal could not be read: ${read.error.message}`)
    if (read.value === null) {
      journal = { version: 0, records: [] }
      return ok(journal)
    }
    const parsed = parseDeploymentJournal(read.value)
    if (!parsed.ok) return parsed
    journal = parsed.value
    return ok(journal)
  }
  return {
    async load() {
      return await enqueue(async () => await loadJournal())
    },
    async compareAndSwap(expectedVersion, records) {
      const update = async (): Promise<Result<WindowsInitiatorDeploymentJournal>> => {
        const current = await loadJournal()
        if (!current.ok) return current
        if (current.value.version !== expectedVersion) {
          return fail('revision-conflict', 'the Windows initiator deployment journal changed')
        }
        const next: WindowsInitiatorDeploymentJournal = {
          version: expectedVersion + 1,
          records: records.map(record => ({ ...record, pins: [...record.pins] })),
        }
        const checked = parseDeploymentJournal(next)
        if (!checked.ok) return fail('storage-failed', 'the Windows initiator deployment record is invalid')
        if (store !== undefined) {
          const written = await store.write({ version: next.version, records: next.records })
          if (!written.ok) return fail('storage-failed', `the Windows initiator deployment journal could not be written: ${written.error.message}`)
        }
        journal = next
        return ok(next)
      }
      return enqueue(() => store ? store.withExclusiveLock(profile, update) : update())
    },
    async dispose(): Promise<void> {
      await tail
      await store?.dispose?.()
    },
  }
}
