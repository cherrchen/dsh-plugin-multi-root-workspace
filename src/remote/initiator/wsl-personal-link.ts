/** Linux-guest protected personal ssh_config publication and restore primitive. */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, renameSync, rmdirSync, statfsSync, unlinkSync, writeSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { userInfo } from 'node:os'
import { posix } from 'node:path'
import { ManifestError, type RemoteEnvironment } from '../manifest.ts'

export type WslLinkTarget = {
  readonly environment: RemoteEnvironment
  readonly key: Buffer
  readonly knownHost: string
}

export interface WslLinkReceipt {
  readonly store: string
  readonly digest: string
  readonly backupName?: string | undefined
  readonly userConfigDigest: string
  readonly backupDigest?: string | undefined
}

export type WslPersonalLinkProjectionRecord = {
  readonly environmentId: string
  readonly hostname: string
  readonly port: number
  readonly account: string
  readonly hostKey: string
  readonly credentialDigest: string
  readonly keyDigest: string
  readonly knownHostDigest: string
}

const LINK_LIMIT = 1024 * 1024
const KEY_LIMIT = 128 * 1024
const KNOWN_HOST_LIMIT = 4096
const MAX_TARGETS = 20
const hex64 = /^[0-9a-f]{64}$/u
const generationPattern = /^gen-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const backupPattern = /^config\.dsh-backup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const compareCodepoint = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0
const linkFailed = (): ManifestError => new ManifestError('ssh-config-link-failed', 'the WSL personal SSH configuration could not be linked')
const conflict = (): ManifestError => new ManifestError('personal-config-conflict', 'the WSL personal SSH configuration changed; reload and retry')
const fixed = (error: unknown): never => {
  if (error instanceof ManifestError && (error.code === 'ssh-config-link-failed' || error.code === 'personal-config-conflict')) throw error
  throw linkFailed()
}

export function wslPersonalLinkProjectionDigest(records: readonly WslPersonalLinkProjectionRecord[]): string {
  const rows = records.map(record => [
    record.environmentId,
    record.hostname,
    record.port,
    record.account,
    record.hostKey,
    record.credentialDigest,
    record.keyDigest,
    record.knownHostDigest,
  ])
  rows.sort((left, right) => compareCodepoint(String(left[0]), String(right[0])))
  return sha256(JSON.stringify(rows))
}

interface DirStamp {
  readonly dev: number
  readonly ino: number
  readonly uid: number
  readonly mode: number
}

interface FileStamp {
  readonly dev: number
  readonly ino: number
  readonly uid: number
  readonly mode: number
  readonly nlink: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

interface PinnedFile {
  readonly bytes: Buffer
  readonly stamp: FileStamp
}

interface OwnedFile {
  readonly path: string
  readonly stamp: FileStamp
}

interface ValidTarget {
  readonly environment: RemoteEnvironment
  readonly key: Buffer
  readonly knownHost: string
  readonly id: string
  readonly alias: string
  readonly hostname: string
  readonly port: number
  readonly account: string
  readonly keyDigest: string
  readonly knownHostDigest: string
}

interface StableRecord {
  readonly id: string
  readonly hostname: string
  readonly port: number
  readonly account: string
}

interface ParsedStable {
  readonly store: string
  readonly digest: string
  readonly generation: string
  readonly records: readonly StableRecord[]
  readonly text: string
  readonly file: PinnedFile
}

const fileStamp = (state: {
  readonly dev: number
  readonly ino: number
  readonly uid: number
  readonly mode: number
  readonly nlink: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}): FileStamp => ({
  dev: state.dev,
  ino: state.ino,
  uid: state.uid,
  mode: state.mode & 0o777,
  nlink: state.nlink,
  size: state.size,
  mtimeMs: state.mtimeMs,
  ctimeMs: state.ctimeMs,
})

const dirStamp = (state: { readonly dev: number; readonly ino: number; readonly uid: number; readonly mode: number }): DirStamp => ({
  dev: state.dev,
  ino: state.ino,
  uid: state.uid,
  mode: state.mode & 0o777,
})

const sameFileStamp = (left: FileStamp, right: FileStamp): boolean =>
  left.dev === right.dev && left.ino === right.ino && left.uid === right.uid && left.mode === right.mode
  && left.nlink === right.nlink && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs

const sameDirStamp = (left: DirStamp, right: DirStamp): boolean =>
  left.dev === right.dev && left.ino === right.ino && left.uid === right.uid && left.mode === right.mode

const missingEnoent = (path: string): boolean => {
  try {
    lstatSync(path)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw linkFailed()
  }
}

function assertFileState(state: { isFile(): boolean; isSymbolicLink(): boolean; readonly uid: number; readonly mode: number; readonly nlink: number }, uid: number): void {
  if (!state.isFile() || state.isSymbolicLink() || state.uid !== uid || (state.mode & 0o777) !== 0o600 || state.nlink !== 1) throw linkFailed()
}

function readPinnedFile(path: string, limit: number, uid: number): PinnedFile {
  const before = lstatSync(path)
  assertFileState(before, uid)
  if (before.size > limit) throw linkFailed()
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd)
    assertFileState(opened, uid)
    const openedStamp = fileStamp(opened)
    if (!sameFileStamp(fileStamp(before), openedStamp)) throw conflict()
    const bytes = Buffer.alloc(opened.size)
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (count === 0) throw linkFailed()
      offset += count
    }
    const after = fstatSync(fd)
    assertFileState(after, uid)
    if (!sameFileStamp(openedStamp, fileStamp(after))) throw conflict()
    const closedState = lstatSync(path)
    assertFileState(closedState, uid)
    if (!sameFileStamp(openedStamp, fileStamp(closedState))) throw conflict()
    return { bytes, stamp: openedStamp }
  } finally {
    closeSync(fd)
  }
}

function readPinnedFileIfPresent(path: string, limit: number, uid: number): PinnedFile | undefined {
  try {
    return readPinnedFile(path, limit, uid)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function createOwnedFile(path: string, bytes: Buffer, uid: number): OwnedFile {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
  let initial: { readonly dev: number; readonly ino: number; readonly uid: number; readonly mode: number; readonly nlink: number } | undefined
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== uid || (opened.mode & 0o777) !== 0o600) throw linkFailed()
    initial = { dev: opened.dev, ino: opened.ino, uid: opened.uid, mode: opened.mode & 0o777, nlink: opened.nlink }
    try {
      for (let offset = 0; offset < bytes.length;) {
        const count = writeSync(fd, bytes, offset, bytes.length - offset)
        if (count === 0) throw linkFailed()
        offset += count
      }
      fsyncSync(fd)
      const readback = Buffer.alloc(bytes.length)
      for (let offset = 0; offset < readback.length;) {
        const count = readSync(fd, readback, offset, readback.length - offset, offset)
        if (count === 0) throw linkFailed()
        offset += count
      }
      const equal = readback.equals(bytes)
      readback.fill(0)
      if (!equal) throw conflict()
      const finished = fstatSync(fd)
      if (!finished.isFile() || finished.nlink !== 1 || finished.uid !== uid || (finished.mode & 0o777) !== 0o600
        || finished.dev !== initial.dev || finished.ino !== initial.ino) throw conflict()
      return { path, stamp: fileStamp(finished) }
    } catch (error) {
      try {
        const current = lstatSync(path)
        if (current.isFile() && current.dev === initial.dev && current.ino === initial.ino && current.uid === initial.uid
          && (current.mode & 0o777) === initial.mode && current.nlink === initial.nlink) unlinkSync(path)
      } catch { /* unknown objects are left in place */ }
      throw error
    }
  } finally {
    closeSync(fd)
  }
}

function removeOwnedFile(file: OwnedFile): void {
  const current = lstatSync(file.path)
  assertFileState(current, file.stamp.uid)
  if (!sameFileStamp(file.stamp, fileStamp(current))) throw conflict()
  unlinkSync(file.path)
}

function assertPrivateDirectory(path: string, uid: number, expectedDev?: number): DirStamp {
  const state = lstatSync(path)
  if (!state.isDirectory() || state.isSymbolicLink() || state.uid !== uid || (state.mode & 0o777) !== 0o700) throw linkFailed()
  if (expectedDev !== undefined && state.dev !== expectedDev) throw linkFailed()
  return dirStamp(state)
}

function assertSameDirectory(path: string, stamp: DirStamp, uid: number): void {
  const current = assertPrivateDirectory(path, uid, stamp.dev)
  if (!sameDirStamp(stamp, current)) throw conflict()
}

function removeOwnedDirectory(path: string, stamp: DirStamp, uid: number): void {
  assertSameDirectory(path, stamp, uid)
  rmdirSync(path)
}

const unsafePath = (path: string): boolean => /[%$"\\\p{Cc}]/u.test(path)
const lookupToken = (host: string, port: number): string => port === 22 ? host : `[${host}]:${port}`
const validAccount = (account: string): boolean => /^[A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,63}$/u.test(account)
const validHostname = (hostname: string): boolean => !hostname.includes('%') && (isIP(hostname) !== 0 || /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/u.test(hostname))

function validateKnownHost(target: RemoteEnvironment, knownHost: string): void {
  if (target.personalIdentity === undefined) throw linkFailed()
  const lookup = lookupToken(target.personalIdentity.hostname, target.personalIdentity.port)
  const parts = knownHost.split(' ')
  if (knownHost.length > KNOWN_HOST_LIMIT || parts.length !== 3 || parts[0]!.toLowerCase() !== lookup.toLowerCase()
    || !/^(ssh-ed25519|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-rsa)$/u.test(parts[1]!)
    || !/^[A-Za-z0-9+/]+={0,2}$/u.test(parts[2]!)) throw linkFailed()
  const decoded = Buffer.from(parts[2]!, 'base64')
  const fingerprint = 'SHA256:' + createHash('sha256').update(decoded).digest('base64').replace(/=+$/u, '')
  decoded.fill(0)
  if (fingerprint !== target.hostKey) throw linkFailed()
}

function validateTargets(targets: readonly WslLinkTarget[]): ValidTarget[] {
  if (!Array.isArray(targets) || targets.length > MAX_TARGETS) throw linkFailed()
  const seen = new Set<string>()
  let aggregate = 0
  const valid = targets.map(target => {
    const environment = target.environment
    const id = environment.environmentId
    if (!/^[a-z0-9][a-z0-9-]{2,62}$/u.test(id) || seen.has(id) || environment.connection.host !== `dsh-${id}` || environment.personalIdentity === undefined) throw linkFailed()
    seen.add(id)
    const { hostname, port, credentialDigest } = environment.personalIdentity
    if (!validHostname(hostname) || !Number.isInteger(port) || port < 1 || port > 65535 || !hex64.test(credentialDigest)
      || !validAccount(environment.account) || !/^SHA256:[A-Za-z0-9+/]{43}$/u.test(environment.hostKey)) throw linkFailed()
    validateKnownHost(environment, target.knownHost)
    if (!Buffer.isBuffer(target.key) || target.key.length === 0 || target.key.length > KEY_LIMIT) throw linkFailed()
    const keyDigest = sha256(target.key)
    const knownHostDigest = sha256(Buffer.from(target.knownHost, 'utf8'))
    aggregate += target.key.length + Buffer.byteLength(target.knownHost)
    if (aggregate > LINK_LIMIT) throw linkFailed()
    return {
      environment,
      key: target.key,
      knownHost: target.knownHost,
      id,
      alias: environment.connection.host,
      hostname,
      port,
      account: environment.account,
      keyDigest,
      knownHostDigest,
    }
  })
  valid.sort((left, right) => compareCodepoint(left.id, right.id))
  return valid
}

function projectionDigest(valid: readonly ValidTarget[]): string {
  return wslPersonalLinkProjectionDigest(valid.map(target => ({
    environmentId: target.id,
    hostname: target.hostname,
    port: target.port,
    account: target.account,
    hostKey: target.environment.hostKey,
    credentialDigest: target.environment.personalIdentity!.credentialDigest,
    keyDigest: target.keyDigest,
    knownHostDigest: target.knownHostDigest,
  })))
}

const quotePath = (path: string): string => {
  if (unsafePath(path)) throw linkFailed()
  return `"${path}"`
}

function renderStableConfig(home: string, root: string, store: string, digest: string, generation: string, targets: readonly ValidTarget[]): string {
  if (unsafePath(home) || unsafePath(root)) throw linkFailed()
  const lines = [`# dsh-wsl-link-v1 ${store} ${digest} ${generation}`]
  for (const target of targets) {
    const keyPath = posix.join(root, generation, `id-${target.id}`)
    const knownPath = posix.join(root, generation, `kh-${target.id}`)
    lines.push(
      `Host ${target.alias}`,
      `  HostName ${target.hostname}`,
      `  Port ${target.port}`,
      `  User ${target.account}`,
      `  IdentityFile ${quotePath(keyPath)}`,
      '  IdentityAgent none',
      '  IdentitiesOnly yes',
      `  UserKnownHostsFile ${quotePath(knownPath)}`,
      '  GlobalKnownHostsFile none',
      '  StrictHostKeyChecking yes',
      '  PasswordAuthentication no',
      '  KbdInteractiveAuthentication no',
      '  BatchMode yes',
      '  ForwardAgent no',
      '  ClearAllForwardings yes',
      '  ProxyCommand none',
      '  ControlMaster no',
      '  ControlPath none',
      '  ControlPersist no',
      '  UpdateHostKeys no',
      '  PermitLocalCommand no',
      '',
    )
  }
  const text = `${lines.join('\n')}\n`
  if (Buffer.byteLength(text) > LINK_LIMIT) throw linkFailed()
  return text
}

function parseStableConfig(text: string, root: string): Omit<ParsedStable, 'file'> {
  if (text.length > LINK_LIMIT || text.includes('\0') || text.startsWith('\ufeff')) throw linkFailed()
  const lines = text.split('\n')
  const header = /^# dsh-wsl-link-v1 ([0-9a-f]{64}) ([0-9a-f]{64}) (gen-[0-9a-f-]{36})$/u.exec(lines[0] ?? '')
  if (header === null || !generationPattern.test(header[3]!)) throw linkFailed()
  const [, store, digest, generation] = header
  const records: StableRecord[] = []
  let index = 1
  while (index < lines.length - 1) {
    const host = /^Host (dsh-[a-z0-9][a-z0-9-]{2,62})$/u.exec(lines[index] ?? '')
    if (host === null) throw linkFailed()
    const id = host[1]!.slice(4)
    const hostname = /^  HostName (\S+)$/u.exec(lines[index + 1] ?? '')?.[1]
    const portText = /^  Port ([0-9]{1,5})$/u.exec(lines[index + 2] ?? '')?.[1]
    const account = /^  User (\S+)$/u.exec(lines[index + 3] ?? '')?.[1]
    const port = Number(portText)
    if (hostname === undefined || portText === undefined || account === undefined || !validHostname(hostname) || !Number.isInteger(port) || port < 1 || port > 65535 || !validAccount(account)) throw linkFailed()
    const keyPath = posix.join(root, generation!, `id-${id}`)
    const knownPath = posix.join(root, generation!, `kh-${id}`)
    const expected = [
      `  IdentityFile ${quotePath(keyPath)}`,
      '  IdentityAgent none',
      '  IdentitiesOnly yes',
      `  UserKnownHostsFile ${quotePath(knownPath)}`,
      '  GlobalKnownHostsFile none',
      '  StrictHostKeyChecking yes',
      '  PasswordAuthentication no',
      '  KbdInteractiveAuthentication no',
      '  BatchMode yes',
      '  ForwardAgent no',
      '  ClearAllForwardings yes',
      '  ProxyCommand none',
      '  ControlMaster no',
      '  ControlPath none',
      '  ControlPersist no',
      '  UpdateHostKeys no',
      '  PermitLocalCommand no',
      '',
    ]
    for (let offset = 0; offset < expected.length; offset++) {
      if (lines[index + 4 + offset] !== expected[offset]) throw linkFailed()
    }
    if (records.some(record => record.id >= id)) throw linkFailed()
    records.push({ id, hostname, port, account })
    index += 22
  }
  if (index !== lines.length - 1 || lines[lines.length - 1] !== '') throw linkFailed()
  const ids = new Set<string>()
  for (const record of records) {
    if (ids.has(record.id)) throw linkFailed()
    ids.add(record.id)
  }
  return { store: store!, digest: digest!, generation: generation!, records, text }
}

const includeLine = (stablePath: string): string => `Include ${quotePath(stablePath)}`

function hasLeadingInclude(text: string, include: string): boolean {
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    return line === include
  }
  return false
}

function containsExactInclude(text: string, include: string): boolean {
  return text.split('\n').some(raw => raw.trim() === include)
}

interface Context {
  readonly home: string
  readonly uid: number
  readonly sshDir: string
  readonly root: string
  readonly stablePath: string
  readonly userPath: string
  readonly lockPath: string
  readonly homeStamp: DirStamp
  readonly sshStamp: DirStamp
  readonly rootStamp: DirStamp
  readonly lockStamp: DirStamp
  assertBase(): void
}

type BaseContext = Omit<Context, 'lockPath' | 'lockStamp' | 'assertBase'>

function assertNative(path: string, requireNativeFs: boolean | undefined): void {
  if (requireNativeFs === true && Number(statfsSync(path).type) !== 0xef53) throw linkFailed()
}

function prepareContext(input: { readonly home: string; readonly requireNativeFs?: boolean }, create: boolean): BaseContext {
  if (typeof input.home !== 'string' || !posix.isAbsolute(input.home) || unsafePath(input.home) || realpathSync(input.home) !== input.home) throw linkFailed()
  const uid = process.getuid?.() ?? userInfo().uid
  const homeState = lstatSync(input.home)
  if (!homeState.isDirectory() || homeState.isSymbolicLink() || homeState.uid !== uid || (homeState.mode & 0o022) !== 0) throw linkFailed()
  assertNative(input.home, input.requireNativeFs)
  const sshDir = posix.join(input.home, '.ssh')
  const root = posix.join(sshDir, '.dsh-personal')
  if (create) {
    for (const path of [sshDir, root]) {
      if (missingEnoent(path)) {
        try {
          mkdirSync(path, 0o700)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw linkFailed()
        }
      }
    }
  }
  const sshStamp = assertPrivateDirectory(sshDir, uid, homeState.dev)
  assertNative(sshDir, input.requireNativeFs)
  const rootStamp = assertPrivateDirectory(root, uid, homeState.dev)
  assertNative(root, input.requireNativeFs)
  return {
    home: input.home,
    uid,
    sshDir,
    root,
    stablePath: posix.join(root, 'ssh_config'),
    userPath: posix.join(sshDir, 'config'),
    homeStamp: dirStamp(homeState),
    sshStamp,
    rootStamp,
  }
}

function acquireLock(base: BaseContext): Context {
  const lockPath = posix.join(base.root, 'link.lock')
  try {
    mkdirSync(lockPath, 0o700)
  } catch {
    throw conflict()
  }
  const lockStamp = assertPrivateDirectory(lockPath, base.uid, base.rootStamp.dev)
  const context: Context = {
    ...base,
    lockPath,
    lockStamp,
    assertBase: () => {
      const homeCurrent = lstatSync(base.home)
      if (!homeCurrent.isDirectory() || homeCurrent.isSymbolicLink() || homeCurrent.uid !== base.uid || (homeCurrent.mode & 0o022) !== 0
        || !sameDirStamp(base.homeStamp, dirStamp(homeCurrent))) throw conflict()
      assertSameDirectory(base.sshDir, base.sshStamp, base.uid)
      assertSameDirectory(base.root, base.rootStamp, base.uid)
      assertSameDirectory(lockPath, lockStamp, base.uid)
    },
  }
  context.assertBase()
  return context
}

function releaseLock(context: Context): void {
  try {
    removeOwnedDirectory(context.lockPath, context.lockStamp, context.uid)
  } catch {
    throw linkFailed()
  }
}

function readStable(context: BaseContext): ParsedStable | undefined {
  const file = readPinnedFileIfPresent(context.stablePath, LINK_LIMIT, context.uid)
  if (file === undefined) return undefined
  let text = ''
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)
  } catch {
    file.bytes.fill(0)
    throw linkFailed()
  }
  const parsed = parseStableConfig(text, context.root)
  return { ...parsed, file }
}

function generationEntries(context: BaseContext, generation: string): Map<string, OwnedFile> {
  const path = posix.join(context.root, generation)
  const stamp = assertPrivateDirectory(path, context.uid, context.rootStamp.dev)
  const entries = readdirSync(path).sort()
  const result = new Map<string, OwnedFile>()
  const ids = new Set<string>()
  for (const entry of entries) {
    const match = /^(id|kh)-([a-z0-9][a-z0-9-]{2,62})$/u.exec(entry)
    if (match === null) throw linkFailed()
    ids.add(`${match[2]!}:${match[1]!}`)
    const filePath = posix.join(path, entry)
    const state = lstatSync(filePath)
    assertFileState(state, context.uid)
    result.set(entry, { path: filePath, stamp: fileStamp(state) })
  }
  for (const id of new Set([...ids].map(value => value.split(':')[0]!))) {
    if (!ids.has(`${id}:id`) || !ids.has(`${id}:kh`)) throw linkFailed()
  }
  if (!sameDirStamp(stamp, assertPrivateDirectory(path, context.uid, context.rootStamp.dev))) throw conflict()
  return result
}

function proveGenerationTargets(context: BaseContext, generation: string, targets: readonly ValidTarget[]): void {
  const path = posix.join(context.root, generation)
  const expectedNames = targets.flatMap(target => [`id-${target.id}`, `kh-${target.id}`]).sort()
  const entries = readdirSync(path).sort()
  if (JSON.stringify(entries) !== JSON.stringify(expectedNames)) throw linkFailed()
  for (const target of targets) {
    const key = readPinnedFile(posix.join(path, `id-${target.id}`), KEY_LIMIT, context.uid)
    try {
      if (!key.bytes.equals(target.key)) throw linkFailed()
    } finally {
      key.bytes.fill(0)
    }
    const known = readPinnedFile(posix.join(path, `kh-${target.id}`), KNOWN_HOST_LIMIT + 1, context.uid)
    try {
      if (!known.bytes.equals(Buffer.from(`${target.knownHost}\n`, 'utf8'))) throw linkFailed()
    } finally {
      known.bytes.fill(0)
    }
  }
}

function userText(file: PinnedFile): string {
  let text = ''
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)
  } catch {
    throw linkFailed()
  }
  if (file.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) || text.includes('\0')) throw linkFailed()
  return text
}

function validateReceipt(receipt: WslLinkReceipt): void {
  if (receipt === undefined || !hex64.test(receipt.store) || !hex64.test(receipt.digest)
    || (receipt.backupName !== undefined && !backupPattern.test(receipt.backupName))
    || (receipt.userConfigDigest !== undefined && !hex64.test(receipt.userConfigDigest))
    || (receipt.backupDigest !== undefined && !hex64.test(receipt.backupDigest))) throw conflict()
}

function removeIfOwned(file: OwnedFile | undefined): boolean {
  if (file === undefined) return true
  try {
    if (!missingEnoent(file.path)) removeOwnedFile(file)
    return true
  } catch {
    return false
  }
}

export async function publishWslPersonalLink(
  input: { readonly home: string; readonly requireNativeFs?: boolean },
  store: string,
  targets: readonly WslLinkTarget[],
  guard: () => void,
  verify: (environments: readonly RemoteEnvironment[], configFile: string, knownHostsById: ReadonlyMap<string, string>) => Promise<void>,
  expectedDigest?: string,
): Promise<WslLinkReceipt> {
  let lock: Context | undefined
  let published = false
  let generation: string | undefined
  let generationStamp: DirStamp | undefined
  let candidate: OwnedFile | undefined
  let userTemporary: OwnedFile | undefined
  let userTemporaryPublished = false
  const generationFiles: OwnedFile[] = []
  const sensitive: Buffer[] = []

  const operation = async (): Promise<WslLinkReceipt> => {
    if (!hex64.test(store)) throw linkFailed()
    const valid = validateTargets(targets)
    const digest = projectionDigest(valid)
    if (expectedDigest !== undefined && digest !== expectedDigest) throw conflict()
    const base = prepareContext(input, true)
    lock = acquireLock(base)
    const context = lock
    const runGuard = (): void => {
      try {
        guard()
      } catch {
        throw conflict()
      }
    }
    runGuard()
    context.assertBase()

    const include = includeLine(context.stablePath)
    const initialUser = readPinnedFileIfPresent(context.userPath, LINK_LIMIT, context.uid)
    const initialUserText = initialUser === undefined ? '' : userText(initialUser)
    const alreadyLinked = initialUser !== undefined && hasLeadingInclude(initialUserText, include)
    if (initialUser !== undefined && containsExactInclude(initialUserText, include) && !alreadyLinked) throw linkFailed()
    const initialStable = readStable(context)
    if (initialStable !== undefined && initialStable.store !== store) throw conflict()

    if (initialStable !== undefined && alreadyLinked && initialStable.digest === digest) {
      const expected = renderStableConfig(context.home, context.root, store, digest, initialStable.generation, valid)
      if (initialStable.text !== expected) throw linkFailed()
      proveGenerationTargets(context, initialStable.generation, valid)
      context.assertBase()
      const userNow = readPinnedFile(context.userPath, LINK_LIMIT, context.uid)
      try {
        if (!sameFileStamp(initialUser!.stamp, userNow.stamp) || !userNow.bytes.equals(initialUser!.bytes)) throw conflict()
      } finally {
        userNow.bytes.fill(0)
      }
      const stableNow = readPinnedFile(context.stablePath, LINK_LIMIT, context.uid)
      try {
        if (!sameFileStamp(initialStable.file.stamp, stableNow.stamp) || !stableNow.bytes.equals(initialStable.file.bytes)) throw conflict()
      } finally {
        stableNow.bytes.fill(0)
      }
      return { store, digest, userConfigDigest: sha256(initialUser!.bytes) }
    }

    let oldGeneration: string | undefined
    let oldFiles = new Map<string, OwnedFile>()
    let oldGenerationStamp: DirStamp | undefined
    if (initialStable !== undefined) {
      oldGeneration = initialStable.generation
      oldFiles = generationEntries(context, oldGeneration)
      const expectedOldNames = initialStable.records.flatMap(record => [`id-${record.id}`, `kh-${record.id}`]).sort()
      if (JSON.stringify([...oldFiles.keys()].sort()) !== JSON.stringify(expectedOldNames)) throw linkFailed()
      oldGenerationStamp = assertPrivateDirectory(posix.join(context.root, oldGeneration), context.uid, context.rootStamp.dev)
    }

    generation = `gen-${randomUUID()}`
    const generationPath = posix.join(context.root, generation)
    try {
      mkdirSync(generationPath, 0o700)
    } catch {
      throw linkFailed()
    }
    generationStamp = assertPrivateDirectory(generationPath, context.uid, context.rootStamp.dev)
    const assertGeneration = (): void => {
      if (generationStamp !== undefined) assertSameDirectory(generationPath, generationStamp, context.uid)
    }

    try {
      for (const target of valid) {
        generationFiles.push(createOwnedFile(posix.join(generationPath, `id-${target.id}`), target.key, context.uid))
        generationFiles.push(createOwnedFile(posix.join(generationPath, `kh-${target.id}`), Buffer.from(`${target.knownHost}\n`, 'utf8'), context.uid))
      }
      const candidateText = renderStableConfig(context.home, context.root, store, digest, generation, valid)
      candidate = createOwnedFile(posix.join(context.root, `.ssh_config-${generation}`), Buffer.from(candidateText, 'utf8'), context.uid)

      const knownHostsById = new Map(valid.map(target => [target.id, posix.join(generationPath, `kh-${target.id}`)]))
      try {
        await verify(valid.map(target => target.environment), candidate.path, knownHostsById)
      } catch {
        throw linkFailed()
      }
      runGuard()
      context.assertBase()
      assertGeneration()
      const expectedGenerationNames = valid.flatMap(target => [`id-${target.id}`, `kh-${target.id}`]).sort()
      if (JSON.stringify(readdirSync(generationPath).sort()) !== JSON.stringify(expectedGenerationNames)) throw conflict()
      for (const file of generationFiles) {
        const current = readPinnedFile(file.path, Math.max(file.stamp.size, 1), context.uid)
        try {
          if (!sameFileStamp(file.stamp, current.stamp)) throw conflict()
        } finally {
          current.bytes.fill(0)
        }
      }
      const candidateProof = readPinnedFile(candidate.path, LINK_LIMIT, context.uid)
      try {
        if (!sameFileStamp(candidate.stamp, candidateProof.stamp) || candidateProof.bytes.toString('utf8') !== candidateText) throw conflict()
      } finally {
        candidateProof.bytes.fill(0)
      }

      const userBeforePublish = readPinnedFileIfPresent(context.userPath, LINK_LIMIT, context.uid)
      if (initialUser === undefined ? userBeforePublish !== undefined : userBeforePublish === undefined
        || (initialUser !== undefined && userBeforePublish !== undefined
          && (!sameFileStamp(initialUser.stamp, userBeforePublish.stamp) || !userBeforePublish.bytes.equals(initialUser.bytes)))) {
        userBeforePublish?.bytes.fill(0)
        throw conflict()
      }
      userBeforePublish?.bytes.fill(0)
      const stableBeforePublish = readPinnedFileIfPresent(context.stablePath, LINK_LIMIT, context.uid)
      if (initialStable === undefined ? stableBeforePublish !== undefined : stableBeforePublish === undefined
        || (initialStable !== undefined && stableBeforePublish !== undefined
          && (!sameFileStamp(initialStable.file.stamp, stableBeforePublish.stamp) || !stableBeforePublish.bytes.equals(initialStable.file.bytes)))) {
        stableBeforePublish?.bytes.fill(0)
        throw conflict()
      }
      stableBeforePublish?.bytes.fill(0)

      if (initialStable === undefined) {
        linkSync(candidate.path, context.stablePath)
        published = true
        try {
          unlinkSync(candidate.path)
        } catch {
          throw linkFailed()
        }
      } else {
        renameSync(candidate.path, context.stablePath)
        published = true
      }
      candidate = undefined

      const installedStable = readPinnedFile(context.stablePath, LINK_LIMIT, context.uid)
      try {
        if (installedStable.bytes.toString('utf8') !== candidateText) throw conflict()
      } finally {
        installedStable.bytes.fill(0)
      }

      let installedUserBytes: Buffer
      let backupName: string | undefined
      let backupDigest: string | undefined
      if (!alreadyLinked) {
        const currentUser = readPinnedFileIfPresent(context.userPath, LINK_LIMIT, context.uid)
        if (initialUser === undefined ? currentUser !== undefined : currentUser === undefined
          || (initialUser !== undefined && currentUser !== undefined
            && (!sameFileStamp(initialUser.stamp, currentUser.stamp) || !currentUser.bytes.equals(initialUser.bytes)))) {
          currentUser?.bytes.fill(0)
          throw conflict()
        }
        const original = currentUser?.bytes ?? Buffer.alloc(0)
        sensitive.push(original)
        if (currentUser !== undefined) {
          backupName = `config.dsh-backup-${randomUUID()}`
          const backup = createOwnedFile(posix.join(context.sshDir, backupName), original, context.uid)
          const backupProof = readPinnedFile(backup.path, LINK_LIMIT, context.uid)
          try {
            if (!backupProof.bytes.equals(original)) throw conflict()
            backupDigest = sha256(backupProof.bytes)
          } finally {
            backupProof.bytes.fill(0)
          }
        }
        const updated = Buffer.concat([Buffer.from(`${include}\n`, 'utf8'), original])
        sensitive.push(updated)
        if (updated.length > LINK_LIMIT) throw linkFailed()
        userTemporary = createOwnedFile(posix.join(context.sshDir, `.config-dsh-${randomUUID()}`), updated, context.uid)
        context.assertBase()
        const beforeUserSwap = readPinnedFileIfPresent(context.userPath, LINK_LIMIT, context.uid)
        if (currentUser === undefined ? beforeUserSwap !== undefined : beforeUserSwap === undefined
          || (currentUser !== undefined && beforeUserSwap !== undefined
            && (!sameFileStamp(currentUser.stamp, beforeUserSwap.stamp) || !beforeUserSwap.bytes.equals(currentUser.bytes)))) {
          beforeUserSwap?.bytes.fill(0)
          throw conflict()
        }
        beforeUserSwap?.bytes.fill(0)
        if (currentUser === undefined) {
          linkSync(userTemporary.path, context.userPath)
          userTemporaryPublished = true
          try {
            unlinkSync(userTemporary.path)
          } catch {
            throw linkFailed()
          }
        } else {
          renameSync(userTemporary.path, context.userPath)
          userTemporaryPublished = true
        }
        userTemporary = undefined
        installedUserBytes = updated
      } else {
        const currentUser = readPinnedFile(context.userPath, LINK_LIMIT, context.uid)
        try {
          if (!sameFileStamp(initialUser!.stamp, currentUser.stamp) || !currentUser.bytes.equals(initialUser!.bytes)) throw conflict()
          if (!hasLeadingInclude(userText(currentUser), include)) throw conflict()
        } finally {
          currentUser.bytes.fill(0)
        }
        installedUserBytes = initialUser!.bytes
      }

      const confirmUser = readPinnedFile(context.userPath, LINK_LIMIT, context.uid)
      try {
        if (!confirmUser.bytes.equals(installedUserBytes)) throw conflict()
      } finally {
        confirmUser.bytes.fill(0)
      }
      context.assertBase()

      if (oldGeneration !== undefined && oldGenerationStamp !== undefined) {
        const oldPath = posix.join(context.root, oldGeneration)
        for (const file of [...oldFiles.values()].reverse()) removeOwnedFile(file)
        removeOwnedDirectory(oldPath, oldGenerationStamp, context.uid)
      }

      return {
        store,
        digest,
        ...(backupName === undefined ? {} : { backupName, backupDigest: backupDigest! }),
        userConfigDigest: sha256(installedUserBytes),
      }
    } catch (error) {
      if (!userTemporaryPublished && !removeIfOwned(userTemporary)) {
        throw linkFailed()
      }
      if (!published) {
        let cleanupFailed = false
        if (!removeIfOwned(candidate)) cleanupFailed = true
        for (const file of [...generationFiles].reverse()) {
          if (!removeIfOwned(file)) cleanupFailed = true
        }
        if (generation !== undefined && generationStamp !== undefined) {
          try {
            removeOwnedDirectory(posix.join(context.root, generation!), generationStamp, context.uid)
          } catch {
            cleanupFailed = true
          }
        }
        if (cleanupFailed) throw linkFailed()
      }
      throw error
    }
  }

  let outcome: WslLinkReceipt | undefined
  let operationError: unknown
  let failed = false
  try {
    outcome = await operation()
  } catch (error) {
    operationError = error
    failed = true
  }
  for (const bytes of sensitive) bytes.fill(0)
  let lockError: unknown
  let lockFailed = false
  if (lock !== undefined) {
    try {
      releaseLock(lock)
    } catch (error) {
      lockError = error
      lockFailed = true
    }
  }
  if (failed) fixed(operationError)
  if (lockFailed) fixed(lockError)
  if (outcome !== undefined) return outcome
  throw linkFailed()
}

export function readWslPersonalLinkProof(
  input: { readonly home: string; readonly requireNativeFs?: boolean },
  store: string,
  expectedDigest: string,
  environments: readonly RemoteEnvironment[],
): { readonly stamp: string; readonly generationPath: string } | undefined {
  try {
    if (!hex64.test(store) || !hex64.test(expectedDigest)) return undefined
    const base = prepareContext(input, false)
    const uid = base.uid
    const assertBaseDirectories = (): boolean => {
      const homeCurrent = lstatSync(base.home)
      if (!homeCurrent.isDirectory() || homeCurrent.isSymbolicLink() || homeCurrent.uid !== uid || (homeCurrent.mode & 0o022) !== 0
        || !sameDirStamp(base.homeStamp, dirStamp(homeCurrent))) return false
      assertSameDirectory(base.sshDir, base.sshStamp, uid)
      assertSameDirectory(base.root, base.rootStamp, uid)
      return true
    }
    if (!assertBaseDirectories()) return undefined
    const stable = readStable(base)
    if (stable === undefined || stable.store !== store || stable.digest !== expectedDigest) return undefined
    const generationPath = posix.join(base.root, stable.generation)
    const generationStamp = assertPrivateDirectory(generationPath, uid, base.rootStamp.dev)
    const entries = generationEntries(base, stable.generation)
    const expectedNames = stable.records.flatMap(record => [`id-${record.id}`, `kh-${record.id}`]).sort()
    if (JSON.stringify([...entries.keys()].sort()) !== JSON.stringify(expectedNames)) return undefined
    if (environments.length !== stable.records.length || new Set(environments.map(environment => environment.environmentId)).size !== environments.length) return undefined
    const bound = new Map(environments.map(environment => [environment.environmentId, environment]))
    const records: WslPersonalLinkProjectionRecord[] = []
    for (const row of stable.records) {
      const environment = bound.get(row.id)
      if (environment === undefined || environment.connection.host !== `dsh-${row.id}` || environment.account !== row.account
        || environment.personalIdentity === undefined || environment.personalIdentity.hostname !== row.hostname
        || environment.personalIdentity.port !== row.port || !hex64.test(environment.personalIdentity.credentialDigest)) return undefined
      let key: PinnedFile | undefined
      let known: PinnedFile | undefined
      let canonical: Buffer | undefined
      try {
        key = readPinnedFile(posix.join(generationPath, `id-${row.id}`), KEY_LIMIT, uid)
        if (key.bytes.length === 0 || !sameFileStamp(entries.get(`id-${row.id}`)!.stamp, key.stamp)) return undefined
        known = readPinnedFile(posix.join(generationPath, `kh-${row.id}`), KNOWN_HOST_LIMIT + 1, uid)
        if (!sameFileStamp(entries.get(`kh-${row.id}`)!.stamp, known.stamp)) return undefined
        let text: string
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(known.bytes)
        } catch {
          return undefined
        }
        if (!text.endsWith('\n') || text.slice(0, -1).includes('\n') || text.slice(0, -1).includes('\r')) return undefined
        const knownHost = text.slice(0, -1)
        canonical = Buffer.from(`${knownHost}\n`, 'utf8')
        if (!known.bytes.equals(canonical)) return undefined
        validateKnownHost(environment, knownHost)
        records.push({
          environmentId: row.id,
          hostname: row.hostname,
          port: row.port,
          account: row.account,
          hostKey: environment.hostKey,
          credentialDigest: environment.personalIdentity.credentialDigest,
          keyDigest: sha256(key.bytes),
          knownHostDigest: sha256(knownHost),
        })
      } finally {
        key?.bytes.fill(0)
        known?.bytes.fill(0)
        canonical?.fill(0)
      }
    }
    if (wslPersonalLinkProjectionDigest(records) !== expectedDigest) return undefined
    const stableNow = readPinnedFile(base.stablePath, LINK_LIMIT, uid)
    try {
      if (!sameFileStamp(stable.file.stamp, stableNow.stamp) || !stableNow.bytes.equals(stable.file.bytes)) return undefined
    } finally {
      stableNow.bytes.fill(0)
    }
    assertSameDirectory(generationPath, generationStamp, uid)
    if (!assertBaseDirectories()) return undefined
    const user = readPinnedFileIfPresent(base.userPath, LINK_LIMIT, uid)
    if (user === undefined) return undefined
    try {
      if (!hasLeadingInclude(userText(user), includeLine(base.stablePath))) return undefined
      const stamp = sha256(JSON.stringify([stable.file.stamp, user.stamp, generationStamp, [...entries.values()].map(({ stamp: fileStamp }) => fileStamp), expectedDigest]))
      return { stamp, generationPath }
    } finally {
      user.bytes.fill(0)
    }
  } catch {
    return undefined
  }
}

export function wslPersonalLinkStatus(
  input: { readonly home: string; readonly requireNativeFs?: boolean },
  store: string,
  expectedDigest: string,
  environments: readonly RemoteEnvironment[],
): boolean {
  return readWslPersonalLinkProof(input, store, expectedDigest, environments) !== undefined
}

export function restoreWslPersonalUserConfig(
  input: { readonly home: string; readonly requireNativeFs?: boolean },
  receipt: WslLinkReceipt,
): void {
  let temporary: OwnedFile | undefined
  let temporaryPublished = false
  let lock: Context | undefined

  const operation = (): void => {
    validateReceipt(receipt)
    if (receipt.backupName === undefined || receipt.backupDigest === undefined || receipt.userConfigDigest === undefined) throw conflict()
    const base = prepareContext(input, false)
    lock = acquireLock(base)
    const context = lock
    const uid = context.uid
    const backupPath = posix.join(context.sshDir, receipt.backupName)
    const backup = readPinnedFile(backupPath, LINK_LIMIT, uid)
    try {
      if (sha256(backup.bytes) !== receipt.backupDigest) throw conflict()
      const current = readPinnedFile(context.userPath, LINK_LIMIT, uid)
      try {
        if (sha256(current.bytes) !== receipt.userConfigDigest) throw conflict()
        temporary = createOwnedFile(posix.join(context.sshDir, `.config-dsh-restore-${randomUUID()}`), backup.bytes, uid)
        context.assertBase()
        const stillCurrent = readPinnedFile(context.userPath, LINK_LIMIT, uid)
        try {
          if (!sameFileStamp(current.stamp, stillCurrent.stamp) || !stillCurrent.bytes.equals(current.bytes)) throw conflict()
        } finally {
          stillCurrent.bytes.fill(0)
        }
        const stillBackup = readPinnedFile(backupPath, LINK_LIMIT, uid)
        try {
          if (!sameFileStamp(backup.stamp, stillBackup.stamp) || !stillBackup.bytes.equals(backup.bytes)) throw conflict()
        } finally {
          stillBackup.bytes.fill(0)
        }
        const stable = readStable(context)
        let expectedCurrent: Buffer | undefined
        try {
          if (stable === undefined || stable.store !== receipt.store || stable.digest !== receipt.digest) throw conflict()
          expectedCurrent = Buffer.concat([Buffer.from(`${includeLine(context.stablePath)}\n`, 'utf8'), backup.bytes])
          if (!current.bytes.equals(expectedCurrent)) throw conflict()
        } finally {
          expectedCurrent?.fill(0)
          stable?.file.bytes.fill(0)
        }
        renameSync(temporary.path, context.userPath)
        temporaryPublished = true
        temporary = undefined
      } finally {
        current.bytes.fill(0)
      }
      const restored = readPinnedFile(context.userPath, LINK_LIMIT, uid)
      try {
        if (!restored.bytes.equals(backup.bytes)) throw conflict()
      } finally {
        restored.bytes.fill(0)
      }
      context.assertBase()
    } finally {
      backup.bytes.fill(0)
    }
  }

  let operationError: unknown
  let failed = false
  try {
    operation()
  } catch (error) {
    operationError = error
    failed = true
  }
  if (!temporaryPublished) removeIfOwned(temporary)
  let lockError: unknown
  let lockFailed = false
  if (lock !== undefined) {
    try {
      releaseLock(lock)
    } catch (error) {
      lockError = error
      lockFailed = true
    }
  }
  if (failed) fixed(operationError)
  if (lockFailed) fixed(lockError)
}
