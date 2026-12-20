/**
 * Node OpenSSH/SFTP adapter for the S6-5 feature ports.
 *
 * Uses the real OpenSSH client over argv-only spawns, speaks SFTP v3 frames
 * directly over stdio, and never stores credentials or private key material in
 * errors, logs or results.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/ssh
 */

import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcessByStdio, ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Readable } from 'node:stream'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  fail,
  ok,
  type Budget,
  type Hash,
  type Id,
  type Opaque,
  type Owned,
  type Result,
  type U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  buildOpenSshArgs,
  buildRemoteCommand,
  buildSshConnectionConfig,
  shellQuote,
  validateRemoteArgv,
  type SshConnectionConfig,
} from './internal/ssh-args.ts'
import {
  formatHostKey,
  parseKnownHostsCandidates,
  parseKnownHostsGeneric,
  saveKnownHosts as saveKnownHostsInternal,
  scanHostKeyRecords,
  scanHostKeys as scanHostKeysInternal,
  validateHostTarget,
  verifyKnownHostsFile,
  type HostKeyCandidate,
  type HostKeyFormatInput,
  type SaveKnownHostsOptions,
  type ScanHostKeysOptions,
  type SshCommandRunner,
} from './internal/ssh-known-hosts.ts'
import {
  attrsIsDirectory,
  attrsIsRegularFile,
  attrsIsSymlink,
  SFTP_OPEN_FLAGS,
  SftpFailure,
  SftpSession,
  type BoundSftpSession,
  type SftpAttrs,
  type SftpListEntry,
  type SftpReadStream,
  type SftpVersion,
} from './internal/ssh-sftp.ts'

export {
  buildOpenSshArgs,
  buildRemoteCommand,
  buildSshConnectionConfig,
  formatHostKey,
  parseKnownHostsCandidates,
  shellQuote,
  validateHostTarget,
  type HostKeyCandidate,
  type HostKeyFormatInput,
  type SshCommandRunner,
  type SshConnectionConfig,
}
export type { SftpAttrs, SftpListEntry, SftpReadStream, SftpVersion }
export { SFTP_OPEN_FLAGS, SftpFailure, SftpSession }

/** Scan one validated target for 1-16 host key candidates without exposing raw lines. */
export async function scanHostKeys(options: ScanHostKeysOptions): Promise<Result<readonly HostKeyCandidate[]>> {
  return await scanHostKeysInternal(options)
}

/** Verify that a protected known_hosts file resolves exactly one matching key. */
export async function verifyKnownHosts(options: {
  readonly file: string
  readonly host: string
  readonly port: number
  readonly expectedFingerprint?: string
}): Promise<Result<HostKeyCandidate>> {
  return await verifyKnownHostsFile(options)
}

/** Atomically save exactly one confirmed host key line in a private known_hosts file. */
export async function saveKnownHosts(options: SaveKnownHostsOptions): Promise<Result<{ readonly line: string; readonly type: string; readonly fingerprint: string }>> {
  return await saveKnownHostsInternal(options)
}

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const WRITE_ONLY = fsConstants.O_WRONLY ?? 1
const CREATE_EXCLUSIVE = (fsConstants.O_CREAT ?? 64) | (fsConstants.O_EXCL ?? 128)
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const DEFAULT_LIST_ENTRIES = 5000
const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_STAGE_BYTES = 64 * 1024 * 1024
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const DEFAULT_EXEC_STDOUT = 64 * 1024
const DEFAULT_EXEC_STDERR = 64 * 1024
const WRITE_BLOCK = 64 * 1024
const PREVIEW_BYTES = 2 * 1024 * 1024
const DOWNLOAD_BYTES = 16 * 1024 * 1024

export type OpenSshPortOptions = Readonly<{
  credentialRoot?: string
  configFile?: string
  knownHostsFile?: string
  identityFile?: string
  host?: string
  port?: number
  user?: string
  expectedHostKey?: string
  sshBinary?: string
  sshPrefixArgs?: readonly string[]
  sshKeyscanBinary?: string
  commandRunner?: SshCommandRunner
  maxListEntries?: number
  maxReadBytes?: number
  maxStageBytes?: number
  handshakeTimeoutMs?: number
}>

export type OpenSshEndpoint = Readonly<{
  host?: string
  credentialRoot?: string
  port?: number
  user?: string
  identityFile?: string
  knownHostsFile?: string
  configFile?: string
  hostKey?: string
  expectedHostKey?: string
  remoteRoot?: string
  rootPath?: string
  cwd?: string
}>

export type SshStat = Readonly<{
  kind: 'file' | 'dir' | 'symlink' | 'other' | 'absent'
  size: U64
  isFile: boolean
  isDirectory: boolean
  isSymbolicLink: boolean
  flags?: number
  sizeText?: string
  uid?: number
  gid?: number
  permissions?: number
  atime?: number
  mtime?: number
}>

export type BoundExecLimits = Readonly<{
  maxStdoutBytes?: number
  maxStderrBytes?: number
  timeoutMs?: number
}>

export type BoundExecOutcome = Readonly<{
  kind: 'exited' | 'signaled'
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  stdoutBytes: number
  stderrBytes: number
}>

export type StageWriteResult = Readonly<{
  stageId: string
  stagePath: string
  targetPath: string
  size: number
  digest: Hash
}>

export type PublishNewResult = Readonly<{
  path: string
  digest: Hash
  size: number
}>

export interface OpenSshHandle extends Owned {
  readonly handle: Opaque
  readonly host: string
  readonly port: number
  readonly canPublishNew: boolean
  readonly remoteRoot?: string
}

export interface OpenSshPort extends Owned {
  attachGuest?(host: string, port: number, root: string, session: BoundSftpSession): Result<OpenSshHandle>
  open(endpoint: unknown, budget?: Budget): Promise<Result<OpenSshHandle>>
  close(handle: unknown): Promise<Result<void>>
  list(handle: unknown, path: unknown, maxOrBudget?: unknown, budget?: Budget): Promise<Result<readonly SftpListEntry[]>>
  stat(handle: unknown, path: unknown, budget?: Budget): Promise<Result<SshStat>>
  probe(handle: unknown, path: unknown, budget?: Budget): Promise<Result<Readonly<{ kind: 'object' | 'path'; value: string }>>>
  capabilities(endpoint?: unknown): Promise<Result<Readonly<Record<string, boolean>>>>
  readStream(
    handle: unknown,
    path: unknown,
    maxBytes?: number,
    offset?: number,
    limit?: number,
    budget?: Budget,
  ): Promise<Result<SftpReadStream>>
  read(handle: unknown, path: unknown, purpose: 'preview' | 'download' | 'copy', budget?: Budget): Promise<Result<SftpReadStream>>
  read(
    handle: unknown,
    path: unknown,
    maxBytesOrPurpose?: number | 'preview' | 'download' | 'copy',
    budget?: Budget,
  ): Promise<Result<Uint8Array | SftpReadStream>>
  writeStage(
    handle: unknown,
    stageId: string,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    budget?: Budget,
  ): Promise<Result<StageWriteResult>>
  publishNew(handle: unknown, stageId: string, digest: Hash, budget?: Budget): Promise<Result<Hash>>
  putNew(
    handle: unknown,
    path: unknown,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    budget?: Budget,
  ): Promise<Result<PublishNewResult>>
  exec(
    handle: unknown,
    argv: readonly string[],
    limits?: BoundExecLimits,
    budget?: Budget,
  ): Promise<Result<BoundExecOutcome>>
  execBound(
    handle: unknown,
    argv: readonly string[],
    limits?: BoundExecLimits,
    budget?: Budget,
  ): Promise<Result<BoundExecOutcome>>
  spawnBound(handle: unknown, call: unknown, policy: unknown, budget?: Budget): Promise<Result<Id>>
  waitBound(id: unknown): Promise<Result<Readonly<{ exitCode: number | null; signal: string | null }>>>
  terminateBound(id: unknown): Promise<Result<void>>
  pinHost(selection: unknown, budget?: Budget): Promise<Result<readonly HostKeyCandidate[]>>
  scanHostKeys(options: ScanHostKeysOptions | (OpenSshPortOptions & { host: string; port: number; budget?: Budget })): Promise<Result<readonly HostKeyCandidate[]>>
  parseKnownHosts(text: string, host?: string, port?: number, limit?: number): Result<readonly HostKeyCandidate[]>
  scanCandidates(host: string, port: number, budget?: Budget): Promise<Result<readonly HostKeyCandidate[]>>
  currentPin(host: string, port: number, budget?: Budget): Promise<Result<string | undefined>>
  saveKnownHosts(host: string, port: number, key: HostKeyCandidate, budget?: Budget): Promise<Result<boolean>>
  saveKnownHosts(options: Partial<SaveKnownHostsOptions> & { host: string; port: number; budget?: Budget }): Promise<Result<{ line: string; type: string; fingerprint: string }>>
  dispose(): Promise<void>
}

interface StageRecord {
  readonly stageId: string
  readonly targetPath: string
  readonly stagePath: string
  readonly size: number
  readonly digest: string
}

interface InternalHandle {
  readonly id: Opaque
  readonly config: SshConnectionConfig | undefined
  readonly host: string
  readonly port: number
  readonly session: BoundSftpSession
  readonly remoteRoot: string | undefined
  readonly stages: Map<string, StageRecord>
  open: boolean
}

interface SpawnJob {
  readonly child: ChildProcessByStdio<null, Readable, Readable>
  readonly timer?: ReturnType<typeof setTimeout>
  readonly exitPromise: Promise<Result<Readonly<{ exitCode: number | null; signal: string | null }>>>
  outcome?: unknown
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as { code?: unknown }
  return typeof candidate.code === 'string' ? candidate.code : undefined
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function budgetDenial(budget: Budget | undefined, what: string): Result<never> | undefined {
  if (budget === undefined) return undefined
  if (budget.signal.aborted) return fail('cancelled', `the ${what} was cancelled`)
  if (performance.now() > budget.deadlineMonoMs) return fail('timeout', `the ${what} deadline elapsed`)
  return undefined
}

function failureFrom(error: unknown, fallbackCode: string, fallbackMessage: string): Result<never> {
  if (error instanceof SftpFailure) return fail(error.code, error.message)
  return fail(fallbackCode, fallbackMessage)
}

function mapStat(attrs: SftpAttrs): SshStat {
  const isFile = attrsIsRegularFile(attrs)
  const isDirectory = attrsIsDirectory(attrs)
  const isSymbolicLink = attrsIsSymlink(attrs)
  const kind = isFile ? 'file' : isDirectory ? 'dir' : isSymbolicLink ? 'symlink' : 'other'
  const sizeText = attrs.sizeText ?? (attrs.size === undefined ? '0' : String(attrs.size))
  return {
    kind,
    size: sizeText as U64,
    isFile,
    isDirectory,
    isSymbolicLink,
    flags: attrs.flags,
    sizeText,
    ...(attrs.uid === undefined ? {} : { uid: attrs.uid }),
    ...(attrs.gid === undefined ? {} : { gid: attrs.gid }),
    ...(attrs.permissions === undefined ? {} : { permissions: attrs.permissions }),
    ...(attrs.atime === undefined ? {} : { atime: attrs.atime }),
    ...(attrs.mtime === undefined ? {} : { mtime: attrs.mtime }),
  }
}

function parseEndpoint(endpoint: unknown): Record<string, unknown> {
  if (typeof endpoint !== 'object' || endpoint === null) return {}
  const record = endpoint as Record<string, unknown>
  const target = record.target
  if (typeof target === 'object' && target !== null) {
    return { ...record, ...(target as Record<string, unknown>) }
  }
  return record
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined
}

async function writeProtectedConfig(file: string, content: string): Promise<Result<void>> {
  if (!isAbsolute(file) || file.includes('\0') || hasControlCharacters(file)) {
    return fail('invalid-config', 'the isolated SSH config path is invalid')
  }
  const directory = dirname(file)
  try {
    const existingDir = await lstat(directory)
    if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
      return fail('store-path-unsafe', 'the SSH credential directory is not a real directory')
    }
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') return fail('store-path-unsafe', 'the SSH credential directory cannot be inspected')
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') await chmod(directory, 0o700)
    } catch {
      return fail('store-path-unsafe', 'the SSH credential directory cannot be created')
    }
  }
  const temp = join(directory, `.${randomBytes(8).toString('hex')}.ssh_config.tmp`)
  let handle: FileHandle | undefined
  try {
    handle = await open(temp, WRITE_ONLY | CREATE_EXCLUSIVE | NO_FOLLOW, 0o600)
    const bytes = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < bytes.length) {
      const written = await handle.write(bytes, offset, bytes.length - offset, offset)
      if (written.bytesWritten <= 0) return fail('io-error', 'the SSH config write made no progress')
      offset += written.bytesWritten
    }
    if (process.platform !== 'win32') await handle.chmod(0o600)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temp, file)
    return ok(undefined)
  } catch {
    if (handle !== undefined) await handle.close().catch(() => {})
    await unlink(temp).catch(() => {})
    return fail('store-path-unsafe', 'the isolated SSH config could not be written')
  }
}

async function handshake(session: SftpSession, budget?: Budget, timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS): Promise<Result<SftpVersion>> {
  const denied = budgetDenial(budget, 'SSH handshake')
  if (denied !== undefined) return denied
  const remaining = budget === undefined
    ? timeoutMs
    : Math.min(timeoutMs, Math.max(0, Math.floor(budget.deadlineMonoMs - performance.now())))
  if (remaining <= 0) return fail('timeout', 'the SSH handshake deadline elapsed')
  return await new Promise<Result<SftpVersion>>((resolvePromise) => {
    let settled = false
    const finish = (result: Result<SftpVersion>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      budget?.signal.removeEventListener('abort', onAbort)
      if (!result.ok) session.dispose()
      resolvePromise(result)
    }
    const timer = setTimeout(() => finish(fail('timeout', 'the SSH handshake timed out')), remaining)
    timer.unref?.()
    const onAbort = (): void => finish(fail('cancelled', 'the SSH handshake was cancelled'))
    budget?.signal.addEventListener('abort', onAbort, { once: true })
    session.init().then(
      version => finish(ok(version)),
      error => finish(failureFrom(error, 'connection-failed', 'the SSH handshake failed')),
    )
  })
}

async function initializeHandle(
  config: SshConnectionConfig,
  options: { readonly prefixArgs?: readonly string[]; readonly timeoutMs?: number },
  budget?: Budget,
): Promise<Result<{ session: SftpSession; id: Opaque }>> {
  const denied = budgetDenial(budget, 'SSH connection')
  if (denied !== undefined) return denied
  const args = [...(options.prefixArgs ?? []), ...config.baseArgs, '-s', config.destination, 'sftp']
  let child: ChildProcessWithoutNullStreams
  try {
    child = nodeSpawn(config.sshBinary, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
  } catch {
    return fail('connection-failed', 'the SSH process could not be started')
  }
  const session = new SftpSession(child)
  const version = await handshake(session, budget, options.timeoutMs)
  if (!version.ok) return version
  const id = `ssh-${randomUUID()}` as Opaque
  return ok({ session, id })
}

function normalizeRemoteRoot(value: string): Result<string> {
  if (
    value.length === 0
    || value.includes('\0')
    || value.includes('\\')
    || hasControlCharacters(value)
    || !value.startsWith('/')
  ) {
    return fail('invalid-path', 'the remote root must be an absolute POSIX path without control characters or backslashes')
  }
  const segments: string[] = []
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return fail('invalid-path', 'the remote root must not contain parent segments')
    segments.push(segment)
  }
  return ok(segments.length === 0 ? '/' : `/${segments.join('/')}`)
}

function isWithinRemoteRoot(candidate: string, root: string): boolean {
  if (root === '/') return candidate.startsWith('/') && !candidate.includes('\0')
  return candidate === root || candidate.startsWith(`${root}/`)
}

function normalizeCanonicalServerPath(value: string): Result<string> {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0') || hasControlCharacters(value)) {
    return fail('invalid-path', 'the SFTP server returned an invalid canonical path')
  }
  const segments: string[] = []
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return fail('invalid-path', 'the SFTP server returned a canonical path with parent segments')
    segments.push(segment)
  }
  return ok(segments.length === 0 ? '/' : `/${segments.join('/')}`)
}

function resolveRemotePath(handle: InternalHandle, path: unknown): Result<string> {
  let raw: string
  if (typeof path === 'string') {
    raw = path
  } else if (typeof path === 'object' && path !== null) {
    const record = path as { components?: unknown; path?: unknown }
    if (Array.isArray(record.components)) {
      const components: string[] = []
      for (const component of record.components) {
        if (typeof component !== 'string' || component.length === 0 || component === '.' || component === '..' || component.includes('/') || component.includes('\\') || component.includes('\0') || hasControlCharacters(component)) {
          return fail('invalid-path', 'the remote relative path component is invalid')
        }
        components.push(component)
      }
      if (components.length === 0) {
        return ok(handle.remoteRoot ?? '.')
      }
      raw = components.join('/')
    } else if (typeof record.path === 'string') {
      raw = record.path
    } else {
      return fail('invalid-path', 'the remote path is invalid')
    }
  } else {
    return fail('invalid-path', 'the remote path is invalid')
  }
  if (raw.includes('\0') || raw.includes('\r') || raw.includes('\n') || hasControlCharacters(raw)) {
    return fail('invalid-path', 'the remote path contains control characters')
  }
  if (handle.remoteRoot === undefined) {
    if (raw.length === 0) return fail('invalid-path', 'the remote path is empty or contains control characters')
    return ok(raw)
  }
  const root = handle.remoteRoot
  if (raw.length === 0) return ok(root)
  if (raw.includes('\\')) return fail('invalid-path', 'the remote path must not contain backslashes')
  const segments: string[] = []
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return fail('invalid-path', 'the remote path must not contain parent segments')
    segments.push(segment)
  }
  if (raw.startsWith('/')) {
    if (segments.length === 0) return ok(root)
    const normalized = `/${segments.join('/')}`
    if (!isWithinRemoteRoot(normalized, root)) {
      return fail('invalid-path', 'the remote path is outside the remote root')
    }
    return ok(normalized)
  }
  if (segments.length === 0) return ok(root)
  return ok(root === '/' ? `/${segments.join('/')}` : `${root}/${segments.join('/')}`)
}

async function canonicalRemoteRoot(internal: InternalHandle, budget?: Budget): Promise<Result<string | undefined>> {
  if (internal.remoteRoot === undefined) return ok(undefined)
  try {
    const resolved = await internal.session.realpath(internal.remoteRoot, budget)
    const canonical = normalizeCanonicalServerPath(resolved)
    if (!canonical.ok) return canonical
    if (canonical.value !== internal.remoteRoot) {
      return fail('invalid-path', 'the registered remote root has been redirected')
    }
    return ok(canonical.value)
  } catch (error) {
    return failureFrom(error, 'io-error', 'the remote root could not be resolved')
  }
}

async function resolveContainedPath(internal: InternalHandle, path: unknown, budget?: Budget): Promise<Result<string>> {
  const lexical = resolveRemotePath(internal, path)
  if (!lexical.ok || internal.remoteRoot === undefined) return lexical
  const rootResult = await canonicalRemoteRoot(internal, budget)
  if (!rootResult.ok) return rootResult
  const canonicalRoot = rootResult.value
  if (canonicalRoot === undefined) return lexical
  const containResolved = (value: string, trailing: readonly string[]): Result<string> => {
    const canonical = normalizeCanonicalServerPath(value)
    if (!canonical.ok) return canonical
    if (!isWithinRemoteRoot(canonical.value, canonicalRoot)) {
      return fail('invalid-path', 'the remote path escapes the remote root')
    }
    const combined = trailing.length === 0 ? canonical.value : posix.join(canonical.value, ...trailing)
    if (!isWithinRemoteRoot(combined, canonicalRoot)) {
      return fail('invalid-path', 'the remote path escapes the remote root')
    }
    return ok(combined)
  }
  let current = lexical.value
  const missing: string[] = []
  for (;;) {
    try {
      const resolved = await internal.session.realpath(current, budget)
      return containResolved(resolved, missing)
    } catch (error) {
      if (!(error instanceof SftpFailure) || error.code !== 'not-found') {
        return failureFrom(error, 'io-error', 'the remote path could not be resolved')
      }
      const parent = posix.dirname(current)
      if (parent === current) {
        return failureFrom(error, 'io-error', 'the remote path could not be resolved')
      }
      missing.unshift(posix.basename(current))
      current = parent
    }
  }
}

function validateDigest(value: unknown): Result<Hash> {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) {
    return fail('invalid-input', 'the stage digest must be lowercase SHA-256 hex')
  }
  return ok(value as Hash)
}

export function createOpenSshPort(options: OpenSshPortOptions = {}): OpenSshPort {
  const handles = new Map<string, InternalHandle>()
  const jobs = new Map<string, SpawnJob>()
  const maxListEntries = options.maxListEntries ?? DEFAULT_LIST_ENTRIES
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES
  const maxStageBytes = options.maxStageBytes ?? DEFAULT_MAX_STAGE_BYTES
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS

  const lookup = (value: unknown): InternalHandle | undefined => {
    if (typeof value === 'string') return handles.get(value)
    if (typeof value === 'object' && value !== null) {
      const record = value as { handle?: unknown; id?: unknown }
      if (typeof record.handle === 'string') return handles.get(record.handle)
      if (typeof record.id === 'string') return handles.get(record.id)
    }
    return undefined
  }

  const configuredKnownHostsFile = (): string | undefined =>
    options.knownHostsFile ?? (options.credentialRoot === undefined ? undefined : join(options.credentialRoot, 'known_hosts'))

  const readKnownHostsLines = async (file: string, host: string, portNumber: number, budget?: Budget): Promise<Result<readonly string[]>> => {
    const denied = budgetDenial(budget, 'known_hosts read')
    if (denied !== undefined) return denied
    const target = validateHostTarget(host, portNumber)
    if (!target.ok) return target
    let text: string
    try {
      let info
      try {
        info = await lstat(file)
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT' || errorCodeOf(error) === 'ENOTDIR') return ok([])
        return fail('io-error', 'the known_hosts file could not be inspected')
      }
      if (info.isSymbolicLink() || !info.isFile()) return fail('store-path-unsafe', 'the known_hosts file is not a regular file')
      if (info.size > 256 * 1024) return fail('resource-budget', 'the known_hosts file exceeds its byte ceiling')
      const handle = await open(file, fsConstants.O_RDONLY | NO_FOLLOW)
      try {
        const live = await handle.stat()
        if (!live.isFile() || live.size > 256 * 1024) return fail('store-path-unsafe', 'the known_hosts file changed while reading')
        const buffer = Buffer.alloc(live.size)
        let offset = 0
        while (offset < buffer.length) {
          const read = await handle.read(buffer, offset, buffer.length - offset, offset)
          if (read.bytesRead <= 0) break
          offset += read.bytesRead
        }
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset))
      } finally {
        await handle.close().catch(() => {})
      }
    } catch {
      return fail('io-error', 'the known_hosts file could not be read')
    }
    const patterns = new Set<string>([target.value.lookup, target.value.host, `[${target.value.host}]:${target.value.port}`])
    if (target.value.port === 22) patterns.add(`[${target.value.host}]:22`)
    const lines = text.split(/\r?\n/u).filter(line => {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) return false
      const fields = trimmed.split(/\s+/u)
      return fields.length === 3 && fields[0]!.split(',').some(pattern => patterns.has(pattern))
    })
    return ok(lines)
  }

  const closeInternal = async (internal: InternalHandle): Promise<void> => {
    if (!internal.open) return
    internal.open = false
    handles.delete(internal.id)
    for (const stage of internal.stages.values()) {
      await internal.session.remove(stage.stagePath).catch(() => {})
    }
    internal.stages.clear()
    internal.session.dispose()
  }

  const makeHandle = (internal: InternalHandle): OpenSshHandle => ({
    handle: internal.id,
    canPublishNew: internal.session.hasHardlink(),
    host: internal.host,
    port: internal.port,
    ...(internal.remoteRoot === undefined ? {} : { remoteRoot: internal.remoteRoot }),
    async dispose(): Promise<void> {
      await closeInternal(internal)
    },
  })

  const port: OpenSshPort = {
    attachGuest(host, port, root, session) {
      const normalized = normalizeCanonicalServerPath(root)
      if (!normalized.ok || normalized.value !== root) return fail('invalid-path', 'invalid guest root')
      const id = `guest-${randomUUID()}` as Opaque
      const internal: InternalHandle = { id, host, port, config: undefined, session, remoteRoot: root, stages: new Map(), open: true }
      handles.set(id, internal)
      return ok(makeHandle(internal))
    },
    async open(endpoint, budget): Promise<Result<OpenSshHandle>> {
      const denied = budgetDenial(budget, 'SSH connection')
      if (denied !== undefined) return denied
      const fields = parseEndpoint(endpoint)
      const host = stringField(fields, 'host') ?? options.host
      const portNumber = numberField(fields, 'port') ?? options.port ?? 22
      const user = stringField(fields, 'user') ?? options.user
      const identityFile = stringField(fields, 'identityFile') ?? options.identityFile
      const expectedHostKey = stringField(fields, 'hostKey') ?? stringField(fields, 'expectedHostKey') ?? options.expectedHostKey
      const rawRemoteRoot = stringField(fields, 'remoteRoot') ?? stringField(fields, 'rootPath') ?? stringField(fields, 'cwd') ?? stringField(fields, 'path')
      let remoteRoot: string | undefined
      if (rawRemoteRoot !== undefined) {
        const normalizedRoot = normalizeRemoteRoot(rawRemoteRoot)
        if (!normalizedRoot.ok) return normalizedRoot
        remoteRoot = normalizedRoot.value
      }
      if (host === undefined) return fail('invalid-input', 'the SSH endpoint requires a host')
      const target = validateHostTarget(host, portNumber)
      if (!target.ok) return target
      const credentialRoot = stringField(fields, 'credentialRoot') ?? options.credentialRoot
      let configFile = stringField(fields, 'configFile') ?? options.configFile
      let knownHostsFile = stringField(fields, 'knownHostsFile') ?? options.knownHostsFile
      const derivedConfig = configFile === undefined && credentialRoot !== undefined
      if (configFile === undefined && credentialRoot !== undefined) {
        configFile = join(credentialRoot, 'ssh_config')
      }
      if (knownHostsFile === undefined && credentialRoot !== undefined) {
        knownHostsFile = join(credentialRoot, 'known_hosts')
      }
      if (configFile === undefined || knownHostsFile === undefined) {
        return fail('invalid-config', 'the SSH connection requires an isolated config and known_hosts file')
      }
      const configResult = buildSshConnectionConfig({
        host: target.value.host,
        port: target.value.port,
        ...(user === undefined ? {} : { user }),
        ...(identityFile === undefined ? {} : { identityFile }),
        knownHostsFile,
        configFile,
        ...(options.sshBinary === undefined ? {} : { sshBinary: options.sshBinary }),
      })
      if (!configResult.ok) return configResult
      const config = configResult.value
      if (derivedConfig) {
        const written = await writeProtectedConfig(configFile, config.configText)
        if (!written.ok) return written
      }
      const knownHosts = await verifyKnownHostsFile({
        file: knownHostsFile,
        host: target.value.host,
        port: target.value.port,
        ...(expectedHostKey === undefined ? {} : { expectedFingerprint: expectedHostKey }),
      })
      if (!knownHosts.ok) return knownHosts
      const initialized = await initializeHandle(
        config,
        {
          ...(options.sshPrefixArgs === undefined ? {} : { prefixArgs: options.sshPrefixArgs }),
          timeoutMs: handshakeTimeoutMs,
        },
        budget,
      )
      if (!initialized.ok) return initialized
      const id = initialized.value.id
      const internal: InternalHandle = {
        id,
        config, host: config.host, port: config.port,
        session: initialized.value.session,
        remoteRoot,
        stages: new Map(),
        open: true,
      }
      handles.set(id, internal)
      return ok(makeHandle(internal))
    },
    async close(handle): Promise<Result<void>> {
      const internal = lookup(handle)
      if (internal === undefined) return ok(undefined)
      await closeInternal(internal)
      return ok(undefined)
    },
    async list(handle, path, maxOrBudget, maybeBudget): Promise<Result<readonly SftpListEntry[]>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const budget = typeof maxOrBudget === 'object' && maxOrBudget !== null ? maxOrBudget as Budget : maybeBudget
      const denied = budgetDenial(budget, 'SFTP listing')
      if (denied !== undefined) return denied
      const limit = typeof maxOrBudget === 'number' ? maxOrBudget : maxListEntries
      const resolved = await resolveContainedPath(internal, path, budget)
      if (!resolved.ok) return resolved
      try {
        const entries = await internal.session.listBound(resolved.value, limit, budget)
        return ok(entries)
      } catch (error) {
        return failureFrom(error, 'connection-failed', 'the SFTP listing failed')
      }
    },
    async stat(handle, path, budget): Promise<Result<SshStat>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const denied = budgetDenial(budget, 'SFTP stat')
      if (denied !== undefined) return denied
      const resolved = await resolveContainedPath(internal, path, budget)
      if (!resolved.ok) return resolved
      try {
        const attrs = await internal.session.lstat(resolved.value, budget)
        return ok(mapStat(attrs))
      } catch (error) {
        if (error instanceof SftpFailure && error.code === 'not-found') {
          return ok({
            kind: 'absent',
            size: '0' as U64,
            isFile: false,
            isDirectory: false,
            isSymbolicLink: false,
          })
        }
        return failureFrom(error, 'connection-failed', 'the SFTP stat failed')
      }
    },
    async probe(handle, path, budget): Promise<Result<Readonly<{ kind: 'object' | 'path'; value: string }>>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const denied = budgetDenial(budget, 'SFTP probe')
      if (denied !== undefined) return denied
      const resolved = await resolveContainedPath(internal, path, budget)
      if (!resolved.ok) return resolved
      try {
        const attrs = await internal.session.lstat(resolved.value, budget)
        if (!attrsIsDirectory(attrs)) return fail('invalid-content', 'the SFTP probe target is not a directory')
        return ok({ kind: 'path', value: resolved.value })
      } catch (error) {
        return failureFrom(error, 'connection-failed', 'the SFTP probe failed')
      }
    },
    async capabilities(): Promise<Result<Readonly<Record<string, boolean>>>> {
      return ok({
        read: true,
        write: true,
        list: true,
        publishNew: true,
        verifyDigest: true,
        exec: true,
        'sftp-download-v1': true,
        'sftp-search-v1': true,
        'sftp-binary-v1': true,
      })
    },
    async readStream(handle, path, maxBytes = maxReadBytes, offset = 0, limit, budget): Promise<Result<SftpReadStream>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const denied = budgetDenial(budget, 'SFTP read')
      if (denied !== undefined) return denied
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return fail('invalid-input', 'the read byte ceiling is invalid')
      if (maxBytes > (options.maxReadBytes ?? DEFAULT_MAX_STAGE_BYTES)) {
        return fail('resource-budget', 'the read byte ceiling exceeds the adapter limit')
      }
      const resolved = await resolveContainedPath(internal, path, budget)
      if (!resolved.ok) return resolved
      try {
        const stream = await internal.session.openReadStream(resolved.value, maxBytes, offset, limit, budget)
        return ok(stream)
      } catch (error) {
        return failureFrom(error, 'connection-failed', 'the SFTP read failed')
      }
    },
    read: (async (handle: unknown, path: unknown, maxBytesOrPurpose?: number | 'preview' | 'download' | 'copy', budget?: Budget): Promise<Result<Uint8Array | SftpReadStream>> => {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const denied = budgetDenial(budget, 'SFTP read')
      if (denied !== undefined) return denied
      if (typeof maxBytesOrPurpose === 'string') {
        const streamCeiling = maxBytesOrPurpose === 'preview'
          ? Math.min(PREVIEW_BYTES, maxReadBytes)
          : maxBytesOrPurpose === 'download'
            ? (options.maxReadBytes === undefined
              ? DOWNLOAD_BYTES
              : Math.min(DOWNLOAD_BYTES, options.maxReadBytes))
            : Math.max(maxReadBytes, maxStageBytes)
        return await port.readStream(handle, path, streamCeiling, 0, undefined, budget)
      }
      let ceiling: number
      if (typeof maxBytesOrPurpose === 'number') {
        ceiling = maxBytesOrPurpose
      } else {
        ceiling = maxReadBytes
      }
      const streamResult = await port.readStream(handle, path, ceiling, 0, undefined, budget)
      if (!streamResult.ok) return streamResult
      const stream = streamResult.value
      if (ceiling === 0) {
        await stream.dispose()
        return ok(new Uint8Array(0))
      }
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const check = budgetDenial(budget, 'SFTP read')
          if (check !== undefined) return check
          const pull = await stream.pull(0 + total, Math.min(WRITE_BLOCK, ceiling - total), budget)
          if (!pull.ok) return pull
          if (pull.value.byteLength === 0) break
          total += pull.value.byteLength
          if (total > ceiling) return fail('resource-budget', 'the SFTP file exceeds the read byte ceiling')
          chunks.push(pull.value)
        }
      } finally {
        await stream.dispose()
      }
      const result = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        result.set(chunk, offset)
        offset += chunk.byteLength
      }
      return ok(result)
    }) as unknown as OpenSshPort['read'],
    async writeStage(handle, stageId, bytes, budget): Promise<Result<StageWriteResult>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const denied = budgetDenial(budget, 'SFTP stage write')
      if (denied !== undefined) return denied
      if (typeof stageId !== 'string' || stageId.length === 0 || stageId.includes('\0') || hasControlCharacters(stageId)) {
        return fail('invalid-input', 'the stage identifier is invalid')
      }
      if (internal.stages.has(stageId)) return fail('already-exists', 'the stage identifier is already pending')
      const target = await resolveContainedPath(internal, stageId, budget)
      if (!target.ok) return target
      const stagePath = `${target.value}.dsh-stage-${randomBytes(6).toString('hex')}`
      const hasher = createHash('sha256')
      let total = 0
      const recordBase = { stageId, targetPath: target.value, stagePath }
      let fileHandle: Buffer | undefined
      try {
        fileHandle = await internal.session.open(
          stagePath,
          SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREAT | SFTP_OPEN_FLAGS.EXCL,
          0o600,
          budget,
        )
        let offset = 0
        const writeChunk = async (chunk: Uint8Array): Promise<Result<void>> => {
          if (!(chunk instanceof Uint8Array)) return fail('invalid-content', 'the staged stream yielded a non-byte chunk')
          if (total + chunk.byteLength > maxStageBytes) return fail('resource-budget', 'the staged content exceeds the byte ceiling')
          for (let cursor = 0; cursor < chunk.byteLength; cursor += WRITE_BLOCK) {
            if (budget?.signal.aborted === true) throw new SftpFailure('cancelled', 'the SFTP stage write was cancelled')
            if (budget !== undefined && performance.now() > budget.deadlineMonoMs) {
              throw new SftpFailure('timeout', 'the SFTP stage write deadline elapsed')
            }
            const slice = chunk.subarray(cursor, Math.min(cursor + WRITE_BLOCK, chunk.byteLength))
            await internal.session.write(fileHandle!, offset, slice, budget)
            offset += slice.byteLength
          }
          total += chunk.byteLength
          hasher.update(chunk)
          return ok(undefined)
        }
        if (bytes instanceof Uint8Array) {
          const written = await writeChunk(bytes)
          if (!written.ok) {
            await internal.session.closeHandle(fileHandle).catch(() => {})
            fileHandle = undefined
            await internal.session.remove(stagePath).catch(() => {})
            return written
          }
        } else {
          for await (const chunk of bytes) {
            const written = await writeChunk(chunk)
            if (!written.ok) {
              await internal.session.closeHandle(fileHandle).catch(() => {})
              fileHandle = undefined
              await internal.session.remove(stagePath).catch(() => {})
              return written
            }
          }
        }
        const digest = hasher.digest('hex') as Hash
        if (internal.session.hasFsync()) await internal.session.fsync(fileHandle, budget)
        await internal.session.closeHandle(fileHandle, budget)
        fileHandle = undefined
        const record: StageRecord = { ...recordBase, size: total, digest }
        internal.stages.set(stageId, record)
        return ok({ stageId, stagePath, targetPath: target.value, size: total, digest })
      } catch (error) {
        if (fileHandle !== undefined) await internal.session.closeHandle(fileHandle).catch(() => {})
        await internal.session.remove(stagePath).catch(() => {})
        return failureFrom(error, 'io-error', 'the SFTP stage write failed')
      }
    },
    async publishNew(handle, stageId, digest, budget): Promise<Result<Hash>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const denied = budgetDenial(budget, 'SFTP publish')
      if (denied !== undefined) return denied
      const checkedDigest = validateDigest(digest)
      if (!checkedDigest.ok) return checkedDigest
      const record = internal.stages.get(stageId)
      if (record === undefined) return fail('not-found', 'the SFTP stage is unknown')
      const cleanup = async (): Promise<void> => {
        internal.stages.delete(stageId)
        await internal.session.remove(record.stagePath).catch(() => {})
      }
      try {
        if (internal.remoteRoot !== undefined) {
          const checkedTarget = await resolveContainedPath(internal, record.targetPath, budget)
          if (!checkedTarget.ok) {
            await cleanup()
            return checkedTarget
          }
          if (checkedTarget.value !== record.targetPath) {
            await cleanup()
            return fail('invalid-path', 'the SFTP publish target escapes the remote root')
          }
          const checkedStage = await resolveContainedPath(internal, record.stagePath, budget)
          if (!checkedStage.ok) {
            await cleanup()
            return checkedStage
          }
          if (checkedStage.value !== record.stagePath) {
            await cleanup()
            return fail('invalid-path', 'the SFTP stage path escapes the remote root')
          }
        }
        if (!internal.session.hasHardlink()) {
          await cleanup()
          return fail('capability-unsupported', 'the SFTP server does not advertise hardlink@openssh.com')
        }
        const stream = await internal.session.openReadStream(record.stagePath, maxStageBytes, 0, undefined, budget)
        let verified: Result<{ readonly size: U64; readonly sha256: Hash }>
        try {
          verified = await stream.finish(budget)
        } finally {
          await stream.dispose()
        }
        if (!verified.ok) {
          await cleanup()
          return verified
        }
        if (verified.value.sha256 !== checkedDigest.value || String(verified.value.size) !== String(record.size)) {
          await cleanup()
          return fail('invalid-content', 'the staged content does not match its digest or size')
        }
        try {
          await internal.session.lstat(record.targetPath, budget)
          await cleanup()
          return fail('already-exists', 'the publish target already exists')
        } catch (error) {
          if (!(error instanceof SftpFailure) || error.code !== 'not-found') {
            await cleanup()
            return failureFrom(error, 'io-error', 'the publish target could not be inspected')
          }
        }
        try {
          await internal.session.hardlink(record.stagePath, record.targetPath, budget)
        } catch (error) {
          if (error instanceof SftpFailure && error.code === 'capability-unsupported') {
            await cleanup()
            return fail('capability-unsupported', error.message)
          }
          try {
            await internal.session.lstat(record.targetPath, budget)
            await cleanup()
            return fail('already-exists', 'the publish target already exists')
          } catch {
            await cleanup()
            return failureFrom(error, 'io-error', 'the SFTP publish failed')
          }
        }
        await cleanup()
        return ok(checkedDigest.value)
      } catch (error) {
        await cleanup()
        return failureFrom(error, 'io-error', 'the SFTP publish failed')
      }
    },
    async putNew(handle, path, bytes, budget): Promise<Result<PublishNewResult>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const target = await resolveContainedPath(internal, path, budget)
      if (!target.ok) return target
      const staged = await port.writeStage(handle, target.value, bytes, budget)
      if (!staged.ok) return staged
      const published = await port.publishNew(handle, target.value, staged.value.digest, budget)
      if (!published.ok) return published
      return ok({ path: target.value, digest: published.value, size: staged.value.size })
    },
    async exec(handle, argv, limits = {}, budget): Promise<Result<BoundExecOutcome>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      if (!internal.config) return fail('capability-missing', 'guest execution requires the verified Helper')
      const denied = budgetDenial(budget, 'SSH command')
      if (denied !== undefined) return denied
      const checkedArgv = validateRemoteArgv(argv)
      if (!checkedArgv.ok) return checkedArgv
      let commandRoot = internal.remoteRoot
      if (internal.remoteRoot !== undefined) {
        const canonicalRoot = await canonicalRemoteRoot(internal, budget)
        if (!canonicalRoot.ok) return canonicalRoot
        commandRoot = canonicalRoot.value
      }
      const command = buildRemoteCommand(checkedArgv.value, commandRoot)
      if (!command.ok) return command
      return await runBoundExec(
        internal.config,
        options.sshPrefixArgs ?? [],
        command.value,
        limits,
        budget,
      )
    },
    async execBound(handle, argv, limits = {}, budget): Promise<Result<BoundExecOutcome>> {
      return await port.exec(handle, argv, limits, budget)
    },
    async spawnBound(handle, call, _policy, budget): Promise<Result<Id>> {
      const internal = lookup(handle)
      if (internal === undefined || !internal.open) return fail('connection-lost', 'the SSH handle is not open')
      if (!internal.config) return fail('capability-missing', 'guest execution requires the verified Helper')
      const denied = budgetDenial(budget, 'SSH spawn')
      if (denied !== undefined) return denied
      if (typeof call !== 'object' || call === null) return fail('invalid-input', 'the bound spawn call is invalid')
      const record = call as { argv?: unknown; limits?: BoundExecLimits; onOutput?: unknown; cwdRelative?: unknown }
      const checkedArgv = validateRemoteArgv(record.argv)
      if (!checkedArgv.ok) return checkedArgv
      let commandRoot = internal.remoteRoot
      if (typeof record.cwdRelative === 'string' && record.cwdRelative.length > 0) {
        const resolvedCwd = await resolveContainedPath(internal, record.cwdRelative, budget)
        if (!resolvedCwd.ok) return resolvedCwd
        commandRoot = resolvedCwd.value
      } else if (internal.remoteRoot !== undefined) {
        const canonicalRoot = await canonicalRemoteRoot(internal, budget)
        if (!canonicalRoot.ok) return canonicalRoot
        commandRoot = canonicalRoot.value
      }
      const command = buildRemoteCommand(checkedArgv.value, commandRoot)
      if (!command.ok) return command
      const finalDenial = budgetDenial(budget, 'SSH spawn')
      if (finalDenial !== undefined) return finalDenial
      if (!internal.open) return fail('connection-lost', 'the SSH handle is not open')
      const args = [...(options.sshPrefixArgs ?? []), ...internal.config.baseArgs, internal.config.destination, command.value]
      let child: ChildProcessByStdio<null, Readable, Readable>
      try {
        child = nodeSpawn(internal.config.sshBinary, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
      } catch {
        return fail('connection-failed', 'the SSH process could not be started')
      }
      const id = randomUUID() as Id
      const timeoutMs = record.limits?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* gone */ }
      }, timeoutMs)
      timer.unref?.()
      const onOutput = typeof record.onOutput === 'function' ? record.onOutput as (stream: 'stdout' | 'stderr', chunk: Uint8Array) => void : undefined
      if (onOutput !== undefined) {
        child.stdout.on('data', (chunk: Buffer) => { onOutput('stdout', new Uint8Array(chunk)) })
        child.stderr.on('data', (chunk: Buffer) => { onOutput('stderr', new Uint8Array(chunk)) })
      } else {
        child.stdout.resume()
        child.stderr.resume()
      }
      let resolveExit!: (result: Result<Readonly<{ exitCode: number | null; signal: string | null }>>) => void
      const exitPromise = new Promise<Result<Readonly<{ exitCode: number | null; signal: string | null }>>>(resolve => { resolveExit = resolve })
      const job: SpawnJob = { child, timer, exitPromise }
      jobs.set(id, job)
      child.on('error', () => {
        clearTimeout(timer)
        resolveExit(fail('connection-failed', 'the SSH process failed'))
        if (!job.outcome) jobs.delete(id)
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        job.outcome = { closed: true, exitCode: code, signal }
        resolveExit(ok({ exitCode: code, signal }))
      })
      return await new Promise<Result<Id>>((resolvePromise) => {
        let settled = false
        child.once('spawn', () => {
          if (settled) return
          settled = true
          resolvePromise(ok(id))
        })
        child.once('error', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          jobs.delete(id)
          resolveExit(fail('connection-failed', 'the SSH process could not be started'))
          resolvePromise(fail('connection-failed', 'the SSH process could not be started'))
        })
      })
    },
    async waitBound(id: unknown): Promise<Result<Readonly<{ exitCode: number | null; signal: string | null }>>> {
      if (typeof id !== 'string') return fail('invalid-input', 'the bound process id is invalid')
      const job = jobs.get(id as Id)
      if (job === undefined) return fail('connection-lost', 'the bound process is unknown')
      return await job.exitPromise
    },
    async terminateBound(id: unknown): Promise<Result<void>> {
      if (typeof id !== 'string') return fail('invalid-input', 'the bound process id is invalid')
      const job = jobs.get(id as Id)
      if (job === undefined) return ok(undefined)
      try { job.child.kill() } catch { /* already gone */ }
      return ok(undefined)
    },
    async pinHost(selection, budget): Promise<Result<readonly HostKeyCandidate[]>> {
      const denied = budgetDenial(budget, 'host key scan')
      if (denied !== undefined) return denied
      if (typeof selection !== 'object' || selection === null) {
        return fail('invalid-input', 'the host key pin selection is invalid')
      }
      const record = selection as Record<string, unknown>
      const host = stringField(record, 'host')
      const portNumber = numberField(record, 'port') ?? 22
      if (host === undefined) return fail('invalid-input', 'the host key pin selection requires a host')
      if (stringField(record, 'knownHostsFile') !== undefined) {
        const file = stringField(record, 'knownHostsFile')!
        const verified = await verifyKnownHostsFile({
          file,
          host,
          port: portNumber,
          ...(stringField(record, 'expectedFingerprint') === undefined ? {} : { expectedFingerprint: stringField(record, 'expectedFingerprint')! }),
        })
        if (!verified.ok) return verified
        return ok([verified.value])
      }
      return await scanHostKeysInternal({
        host,
        port: portNumber,
        ...(options.commandRunner === undefined ? {} : { runner: options.commandRunner }),
        ...(options.sshKeyscanBinary === undefined ? {} : { sshKeyscanBinary: options.sshKeyscanBinary }),
        ...(budget === undefined ? {} : { signal: budget.signal }),
      })
    },
    async scanHostKeys(input): Promise<Result<readonly HostKeyCandidate[]>> {
      const record = input as ScanHostKeysOptions & { budget?: Budget }
      const budget = record.budget
      const denied = budgetDenial(budget, 'host key scan')
      if (denied !== undefined) return denied
      const signal = record.signal ?? budget?.signal
      const runner = record.runner ?? options.commandRunner
      const binary = record.sshKeyscanBinary ?? options.sshKeyscanBinary
      return await scanHostKeysInternal({
        host: record.host,
        port: record.port,
        ...(runner === undefined ? {} : { runner }),
        ...(binary === undefined ? {} : { sshKeyscanBinary: binary }),
        ...(record.timeoutMs === undefined ? {} : { timeoutMs: record.timeoutMs }),
        ...(signal === undefined ? {} : { signal }),
      })
    },
    parseKnownHosts(text, host, portNumber, limit) {
      if (host !== undefined && portNumber !== undefined) {
        return parseKnownHostsCandidates(text, host, portNumber, limit)
      }
      return parseKnownHostsGeneric(text, limit)
    },
    async scanCandidates(host, portNumber, budget): Promise<Result<readonly HostKeyCandidate[]>> {
      const denied = budgetDenial(budget, 'host key scan')
      if (denied !== undefined) return denied
      return await scanHostKeysInternal({
        host,
        port: portNumber,
        ...(options.commandRunner === undefined ? {} : { runner: options.commandRunner }),
        ...(options.sshKeyscanBinary === undefined ? {} : { sshKeyscanBinary: options.sshKeyscanBinary }),
        ...(budget === undefined ? {} : { signal: budget.signal }),
      })
    },
    async currentPin(host, portNumber, budget): Promise<Result<string | undefined>> {
      const file = configuredKnownHostsFile()
      if (file === undefined) return fail('invalid-config', 'the known_hosts path is not configured')
      const lines = await readKnownHostsLines(file, host, portNumber, budget)
      if (!lines.ok) return lines
      return ok(lines.value.length === 0 ? undefined : lines.value.join('\n'))
    },
    saveKnownHosts: (async (
      first: string | (Partial<SaveKnownHostsOptions> & { host: string; port: number; budget?: Budget }),
      second?: number | HostKeyCandidate | Budget,
      third?: HostKeyCandidate | Budget | unknown,
      fourth?: Budget,
    ): Promise<Result<boolean | { line: string; type: string; fingerprint: string }>> => {
      if (typeof first === 'string') {
        if (typeof second !== 'number' || typeof third !== 'object' || third === null) {
          return fail('invalid-input', 'saving a host key requires host, port and a host key candidate')
        }
        const denied = budgetDenial(fourth, 'known_hosts save')
        if (denied !== undefined) return denied
        const file = configuredKnownHostsFile()
        if (file === undefined) return fail('invalid-config', 'the known_hosts path is not configured')
        const key = third as HostKeyCandidate
        const host = first
        const portNumber = second
        const target = validateHostTarget(host, portNumber)
        if (!target.ok) return target
        const scanned = await scanHostKeyRecords({
          host,
          port: portNumber,
          ...(options.commandRunner === undefined ? {} : { runner: options.commandRunner }),
          ...(options.sshKeyscanBinary === undefined ? {} : { sshKeyscanBinary: options.sshKeyscanBinary }),
          ...(fourth === undefined ? {} : { signal: fourth.signal }),
        })
        if (!scanned.ok) return scanned
        const record = scanned.value.find(entry =>
          entry.candidate.type === key.type && entry.candidate.fingerprint === key.fingerprint)
        if (record === undefined) return fail('host-key-mismatch', 'the scanned host does not present the selected key')
        const saved = await saveKnownHostsInternal({
          file,
          host,
          port: portNumber,
          line: record.line,
          expectedFingerprint: key.fingerprint,
        })
        if (!saved.ok) return saved
        return ok(true)
      }
      const input = first
      const denied = budgetDenial(input.budget, 'known_hosts save')
      if (denied !== undefined) return denied
      const file = input.file ?? configuredKnownHostsFile()
      if (file === undefined) return fail('invalid-config', 'the known_hosts path is not configured')
      return await saveKnownHostsInternal({
        file,
        host: input.host,
        port: input.port,
        ...(input.type === undefined ? {} : { type: input.type }),
        ...(input.key === undefined ? {} : { key: input.key }),
        ...(input.line === undefined ? {} : { line: input.line }),
        ...(input.expectedFingerprint === undefined ? {} : { expectedFingerprint: input.expectedFingerprint }),
      })
    }) as OpenSshPort['saveKnownHosts'],
    async dispose(): Promise<void> {
      for (const job of jobs.values()) {
        if (job.timer !== undefined) clearTimeout(job.timer)
        try { job.child.kill() } catch { /* gone */ }
      }
      jobs.clear()
      for (const internal of [...handles.values()]) await closeInternal(internal)
      handles.clear()
    },
  }
  return port
}

async function runBoundExec(
  config: SshConnectionConfig,
  prefixArgs: readonly string[],
  command: string,
  limits: BoundExecLimits,
  budget?: Budget,
): Promise<Result<BoundExecOutcome>> {
  const maxStdout = limits.maxStdoutBytes ?? DEFAULT_EXEC_STDOUT
  const maxStderr = limits.maxStderrBytes ?? DEFAULT_EXEC_STDERR
  const timeoutMs = limits.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
  if (!Number.isSafeInteger(maxStdout) || maxStdout < 0 || maxStdout > 1024 * 1024) {
    return fail('invalid-input', 'the stdout limit is invalid')
  }
  if (!Number.isSafeInteger(maxStderr) || maxStderr < 0 || maxStderr > 1024 * 1024) {
    return fail('invalid-input', 'the stderr limit is invalid')
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 24 * 60 * 60 * 1000) {
    return fail('invalid-input', 'the command timeout is invalid')
  }
  const args = [...prefixArgs, ...config.baseArgs, config.destination, command]
  let child: ChildProcessByStdio<null, Readable, Readable>
  try {
    child = nodeSpawn(config.sshBinary, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
  } catch {
    return fail('connection-failed', 'the SSH process could not be started')
  }
  return await new Promise<Result<BoundExecOutcome>>((resolvePromise) => {
    let settled = false
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    const finish = (result: Result<BoundExecOutcome>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      budget?.signal.removeEventListener('abort', onAbort)
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill()
      } catch {
        // Already gone.
      }
      resolvePromise(result)
    }
    const onAbort = (): void => finish(fail('cancelled', 'the remote command was cancelled'))
    const timer = setTimeout(() => finish(fail('timeout', 'the remote command timed out')), timeoutMs)
    timer.unref?.()
    budget?.signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > maxStdout) {
        finish(fail('resource-budget', 'the remote stdout exceeded its byte ceiling'))
        return
      }
      stdoutChunks.push(Buffer.from(chunk))
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return
      stderrBytes += chunk.byteLength
      if (stderrBytes > maxStderr) {
        finish(fail('resource-budget', 'the remote stderr exceeded its byte ceiling'))
        return
      }
      stderrChunks.push(Buffer.from(chunk))
    })
    child.on('error', () => finish(fail('connection-failed', 'the SSH process could not be started')))
    child.on('close', (exitCode, signal) => {
      if (settled) return
      let stdout: string
      let stderr: string
      try {
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        stdout = decoder.decode(Buffer.concat(stdoutChunks))
        stderr = decoder.decode(Buffer.concat(stderrChunks))
      } catch {
        finish(fail('invalid-content', 'the remote command output is not valid UTF-8'))
        return
      }
      finish(ok({
        kind: exitCode === null ? 'signaled' : 'exited',
        exitCode,
        signal,
        stdout,
        stderr,
        stdoutBytes,
        stderrBytes,
      }))
    })
    if (budget?.signal.aborted === true) onAbort()
  })
}

export type { SaveKnownHostsOptions, ScanHostKeysOptions }

export {
  createWindowsInitiatorPorts,
  type GuestConnection,
  type WindowsInitiatorDeploymentJournal,
  type WindowsInitiatorDeploymentRecord,
  type WindowsInitiatorDeploymentSpec,
  type WindowsInitiatorDeploymentStore,
  type WindowsInitiatorPortsOptions,
  type WindowsInitiatorPortsSpec,
  type WindowsInitiatorProbeSpec,
  type WindowsInitiatorProofSpec,
  type WindowsInitiatorRuntimeFacts,
  type WindowsInitiatorSelectionSpec,
} from './internal/windows-initiator-ports.ts'
export {
  createTrustedSshHelperPort,
  normalizedAbsolutePath,
  type OpenTrustedSshHelper,
  type TrustedSshHelperConfinePolicy,
  type TrustedSshHelperConnection,
  type TrustedSshHelperEndpoint,
  type TrustedSshHelperOutputListener,
  type TrustedSshHelperPortOptions,
  type TrustedSshHelperProcessExit,
  type TrustedSshHelperSession,
  type TrustedSshHelperSpawnHandle,
  type TrustedSshHelperSpawnRequest,
} from './internal/ssh-helper.ts'

export { defaultSshCommandRunner } from './internal/ssh-known-hosts.ts'
