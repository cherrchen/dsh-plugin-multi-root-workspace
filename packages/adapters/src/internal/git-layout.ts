/**
 * Bounded, subprocess-free Git metadata inspection for the S6-5 worktree
 * inventory. Only the checkout's own `.git` pointer, admin/common config,
 * HEAD and index header are read through no-follow bounded descriptors.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/internal/git-layout
 */

import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/** Fixed inactive reason codes emitted by the worktree metadata inspector. */
export type GitInactiveReason =
  | 'git-not-a-checkout'
  | 'git-inaccessible'
  | 'git-unsafe-metadata'
  | 'git-config-malformed'
  | 'git-include'
  | 'git-core-worktree'
  | 'git-worktree-config'
  | 'git-format-version'
  | 'git-object-format'
  | 'git-index-version'
  | 'git-relative-worktree'
  | 'git-submodule-or-bare'
  | 'git-admin-mismatch'
  | 'git-worktree-pointer-invalid'
  | 'git-invalid-head'
  | 'git-unsupported-config'
  | 'git-ancestor-unproven'
  | 'git-resource-budget'

export type GitFileIdentity = Readonly<{
  dev: string
  ino: string
  birthtimeMs?: number
}>

export type GitResolvedCheckout = Readonly<{
  shape: 'main' | 'linked'
  canonical: string
  commonDir: string
  adminDir?: string
  adminId?: string
  gitdirTarget?: string
  configDigest: string
  head: string
  commonHead?: string
  adminHead?: string
  indexDigest?: string
  indexSize?: string
  rootIdentity: GitFileIdentity
  adminIdentity?: GitFileIdentity
  commonIdentity: GitFileIdentity
}>

export type GitLayoutInspection =
  | Readonly<{ active: true; checkout: GitResolvedCheckout }>
  | Readonly<{ active: false; reason: GitInactiveReason; detail: string }>

export class GitMetadataFailure extends Error {
  constructor(readonly reason: GitInactiveReason, message: string) {
    super(message)
    this.name = 'GitMetadataFailure'
  }
}

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const MAX_POINTER_BYTES = 4096
const MAX_CONFIG_BYTES = 1024 * 1024
const MAX_HEAD_BYTES = 4096
const MAX_CONFIG_ENTRIES = 100_000
const MAX_CONFIG_LINE_BYTES = 16_384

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

export function validateGitPath(path: unknown): string {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || hasControlCharacters(path) || !isAbsolute(path)) {
    throw new GitMetadataFailure('git-not-a-checkout', 'the Git checkout path is not an absolute local path')
  }
  return path
}

function mapFsReason(error: unknown, missing: GitInactiveReason = 'git-not-a-checkout'): GitMetadataFailure {
  if (error instanceof GitMetadataFailure) return error
  const code = errorCodeOf(error)
  if (code === 'ENOENT' || code === 'ENOTDIR') return new GitMetadataFailure(missing, 'the Git metadata path is missing')
  if (code === 'EACCES' || code === 'EPERM') return new GitMetadataFailure('git-inaccessible', 'the Git metadata path is not accessible')
  if (code === 'ELOOP') return new GitMetadataFailure('git-unsafe-metadata', 'the Git metadata path contains a symlink loop')
  return new GitMetadataFailure('git-inaccessible', 'the Git metadata path could not be inspected')
}

async function identityOf(path: string, expected: 'directory' | 'file'): Promise<GitFileIdentity> {
  let info: BigIntStats
  try {
    info = await lstat(path, { bigint: true })
  } catch (error) {
    throw mapFsReason(error)
  }
  if (info.isSymbolicLink()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'a Git metadata identity path is a symlink')
  }
  if (expected === 'directory' && !info.isDirectory()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'a Git metadata identity path is not a directory')
  }
  if (expected === 'file' && !info.isFile()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'a Git metadata identity path is not a regular file')
  }
  const birthtimeMs = Number(info.birthtimeNs / 1_000_000n)
  return {
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    ...(birthtimeMs > 0 ? { birthtimeMs } : {}),
  }
}

async function readBoundedRegular(
  path: string,
  maxBytes: number,
  missingReason: GitInactiveReason,
): Promise<{ readonly bytes: Buffer; readonly info: BigIntStats }> {
  let info: BigIntStats
  try {
    info = await lstat(path, { bigint: true })
  } catch (error) {
    throw mapFsReason(error, missingReason)
  }
  if (info.isSymbolicLink()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'a Git metadata file is a symlink')
  }
  if (!info.isFile()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'a Git metadata path is not a regular file')
  }
  if (info.size > BigInt(maxBytes)) {
    throw new GitMetadataFailure('git-resource-budget', 'a Git metadata file exceeds its byte ceiling')
  }
  let handle: FileHandle | undefined
  try {
    handle = await open(path, fsConstants.O_RDONLY | NO_FOLLOW)
    const live = await handle.stat({ bigint: true })
    if (!live.isFile() || live.dev !== info.dev || live.ino !== info.ino) {
      throw new GitMetadataFailure('git-unsafe-metadata', 'a Git metadata file changed while it was opened')
    }
    if (live.size > BigInt(maxBytes)) {
      throw new GitMetadataFailure('git-resource-budget', 'a Git metadata file exceeds its byte ceiling')
    }
    const buffer = Buffer.alloc(Number(live.size))
    let offset = 0
    while (offset < buffer.length) {
      const read = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (read.bytesRead <= 0) {
        throw new GitMetadataFailure('git-unsafe-metadata', 'a Git metadata file ended before its recorded size')
      }
      offset += read.bytesRead
    }
    return { bytes: buffer, info: live }
  } catch (error) {
    throw mapFsReason(error, missingReason)
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

async function readIndexHeader(indexPath: string): Promise<{ readonly digest: string; readonly size: string } | undefined> {
  let info: BigIntStats
  try {
    info = await lstat(indexPath, { bigint: true })
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT' || errorCodeOf(error) === 'ENOTDIR') return undefined
    throw mapFsReason(error)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'the Git index is not a regular file')
  }
  if (info.size < 12n) {
    throw new GitMetadataFailure('git-index-version', 'the Git index is shorter than its header')
  }
  let handle: FileHandle | undefined
  try {
    handle = await open(indexPath, fsConstants.O_RDONLY | NO_FOLLOW)
    const live = await handle.stat({ bigint: true })
    if (!live.isFile() || live.dev !== info.dev || live.ino !== info.ino) {
      throw new GitMetadataFailure('git-unsafe-metadata', 'the Git index changed while it was opened')
    }
    const header = Buffer.alloc(12)
    let offset = 0
    while (offset < header.length) {
      const read = await handle.read(header, offset, header.length - offset, offset)
      if (read.bytesRead <= 0) {
        throw new GitMetadataFailure('git-index-version', 'the Git index header ended early')
      }
      offset += read.bytesRead
    }
    if (header.toString('latin1', 0, 4) !== 'DIRC') {
      throw new GitMetadataFailure('git-index-version', 'the Git index magic is not DIRC')
    }
    const version = header.readUInt32BE(4)
    if (version !== 2 && version !== 3) {
      throw new GitMetadataFailure('git-index-version', 'the Git index version is not 2 or 3')
    }
    return {
      digest: createHash('sha256').update(header).digest('hex'),
      size: live.size.toString(),
    }
  } catch (error) {
    throw mapFsReason(error)
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

interface ConfigEntry {
  readonly section: string
  readonly subsection?: string
  readonly key: string
  readonly value: string | null
}

interface ConfigParseOk { readonly ok: true; readonly entries: readonly ConfigEntry[] }
interface ConfigParseFail { readonly ok: false; readonly detail: string }
type ConfigParseResult = ConfigParseOk | ConfigParseFail

function continues(line: string): boolean {
  let backslashes = 0
  for (let index = line.length - 1; index >= 0 && line[index] === '\\'; index -= 1) backslashes += 1
  return backslashes % 2 === 1
}

function unescapeQuoted(value: string): string | undefined {
  let result = ''
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!
    if (character !== '\\') {
      result += character
      continue
    }
    const next = value[++index]
    if (next === undefined) return undefined
    switch (next) {
      case 'n': result += '\n'; break
      case 't': result += '\t'; break
      case 'b': result += '\b'; break
      case '\\': result += '\\'; break
      case '"': result += '"'; break
      default: return undefined
    }
  }
  return result
}

function parseConfigValue(raw: string): string | null | undefined {
  let index = 0
  while (raw[index] === ' ' || raw[index] === '\t') index += 1
  if (index >= raw.length || raw[index] === '#' || raw[index] === ';') return null
  if (raw[index] !== '=') return undefined
  index += 1
  while (raw[index] === ' ' || raw[index] === '\t') index += 1
  let result = ''
  let quoted = false
  let previousWasSpace = true
  for (; index < raw.length; index += 1) {
    const character = raw[index]!
    if (quoted) {
      if (character === '"') {
        quoted = false
        previousWasSpace = false
        continue
      }
      if (character === '\\') {
        const next = raw[index + 1]
        if (next === undefined) return undefined
        const decoded = unescapeQuoted(character + next)
        if (decoded === undefined) return undefined
        result += decoded
        previousWasSpace = false
        index += 1
        continue
      }
      result += character
      previousWasSpace = character === ' ' || character === '\t'
      continue
    }
    if (character === '"') {
      quoted = true
      previousWasSpace = false
      continue
    }
    if ((character === '#' || character === ';') && previousWasSpace) break
    result += character
    previousWasSpace = character === ' ' || character === '\t'
  }
  if (quoted) return undefined
  return result.trimEnd()
}

function parseGitConfig(text: string): ConfigParseResult {
  if (text.includes('\0')) return { ok: false, detail: 'config contains NUL' }
  const lines: string[] = []
  let pending = ''
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (Buffer.byteLength(line, 'utf8') > MAX_CONFIG_LINE_BYTES) return { ok: false, detail: 'config line exceeds its ceiling' }
    pending = pending === '' ? line : `${pending}\n${line}`
    if (continues(pending)) {
      pending = pending.slice(0, -1)
      continue
    }
    lines.push(pending)
    pending = ''
  }
  if (pending !== '') lines.push(pending)
  const entries: ConfigEntry[] = []
  let section: string | undefined
  let subsection: string | undefined
  for (const [lineNumber, line] of lines.entries()) {
    if (entries.length >= MAX_CONFIG_ENTRIES) return { ok: false, detail: 'config declares too many entries' }
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
    if (trimmed.startsWith('[')) {
      const match = /^\[\s*([A-Za-z0-9][A-Za-z0-9.-]*)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*(?:[#;].*)?$/.exec(trimmed)
      if (match === null) return { ok: false, detail: `line ${lineNumber + 1}: malformed section header` }
      const name = match[1]!.toLowerCase()
      const dot = name.indexOf('.')
      if (match[2] === undefined && dot > 0) {
        section = name.slice(0, dot)
        subsection = name.slice(dot + 1)
      } else {
        section = name
        if (match[2] === undefined) {
          subsection = undefined
        } else {
          const decoded = unescapeQuoted(match[2])
          if (decoded === undefined) return { ok: false, detail: `line ${lineNumber + 1}: malformed subsection` }
          subsection = decoded
        }
      }
      continue
    }
    if (section === undefined) return { ok: false, detail: `line ${lineNumber + 1}: key outside a section` }
    const match = /^([A-Za-z][A-Za-z0-9-]*)\s*([\s\S]*)$/.exec(trimmed)
    if (match === null) return { ok: false, detail: `line ${lineNumber + 1}: malformed key` }
    const value = parseConfigValue(match[2] ?? '')
    if (value === undefined) return { ok: false, detail: `line ${lineNumber + 1}: malformed value` }
    entries.push({
      section,
      ...(subsection === undefined ? {} : { subsection }),
      key: match[1]!.toLowerCase(),
      value,
    })
  }
  return { ok: true, entries }
}

function lastValue(entries: readonly ConfigEntry[], section: string, key: string): string | null | undefined {
  let found: string | null | undefined
  for (const entry of entries) {
    if (entry.section !== section || entry.subsection !== undefined || entry.key !== key) continue
    found = entry.value
  }
  return found
}

function parseBoolean(value: string | null): boolean | undefined {
  if (value === null) return true
  switch (value.trim().toLowerCase()) {
    case 'true': case 'yes': case 'on': case '1': return true
    case 'false': case 'no': case 'off': case '0': case '': return false
    default: return undefined
  }
}

function booleanValue(entries: readonly ConfigEntry[], section: string, key: string, fallback: boolean): boolean | undefined {
  const raw = lastValue(entries, section, key)
  return raw === undefined ? fallback : parseBoolean(raw)
}

function validateConfigBytes(bytes: Buffer): string {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new GitMetadataFailure('git-config-malformed', 'the Git config is not valid UTF-8')
  }
  if (text.includes('\0')) throw new GitMetadataFailure('git-config-malformed', 'the Git config contains NUL')
  const parsed = parseGitConfig(text)
  if (!parsed.ok) throw new GitMetadataFailure('git-config-malformed', 'the Git config is malformed')
  for (const entry of parsed.entries) {
    if (entry.section === 'include' || entry.section === 'includeif') {
      throw new GitMetadataFailure('git-include', 'the Git config uses include/includeIf')
    }
  }
  const versionText = lastValue(parsed.entries, 'core', 'repositoryformatversion')
  const version = versionText === undefined || versionText === null ? 0 : Number(versionText)
  if (!Number.isInteger(version) || version !== 0) {
    throw new GitMetadataFailure('git-format-version', 'the Git repository format version is not 0')
  }
  const objectFormat = (lastValue(parsed.entries, 'extensions', 'objectformat') ?? '').trim().toLowerCase()
  if (objectFormat !== '' && objectFormat !== 'sha1') {
    throw new GitMetadataFailure('git-object-format', 'the Git object format is not sha1')
  }
  const worktreeConfig = booleanValue(parsed.entries, 'extensions', 'worktreeconfig', false)
  if (worktreeConfig === undefined) throw new GitMetadataFailure('git-config-malformed', 'extensions.worktreeConfig is not a boolean')
  if (worktreeConfig) throw new GitMetadataFailure('git-worktree-config', 'extensions.worktreeConfig=true is unsupported')
  const relativeWorktrees = booleanValue(parsed.entries, 'extensions', 'relativeworktrees', false)
  if (relativeWorktrees === undefined) throw new GitMetadataFailure('git-config-malformed', 'extensions.relativeWorktrees is not a boolean')
  if (relativeWorktrees) throw new GitMetadataFailure('git-relative-worktree', 'extensions.relativeWorktrees=true is unsupported')
  const worktree = lastValue(parsed.entries, 'core', 'worktree')
  if (worktree !== undefined && worktree !== null && worktree.trim() !== '') {
    throw new GitMetadataFailure('git-core-worktree', 'core.worktree is set')
  }
  const bare = booleanValue(parsed.entries, 'core', 'bare', false)
  if (bare === undefined) throw new GitMetadataFailure('git-config-malformed', 'core.bare is not a boolean')
  if (bare) throw new GitMetadataFailure('git-submodule-or-bare', 'the common repository is bare')
  const splitIndex = booleanValue(parsed.entries, 'core', 'splitindex', false)
  const sparseCheckout = booleanValue(parsed.entries, 'core', 'sparsecheckout', false)
  const indexSparse = booleanValue(parsed.entries, 'index', 'sparse', false)
  if (splitIndex === undefined || sparseCheckout === undefined || indexSparse === undefined) {
    throw new GitMetadataFailure('git-config-malformed', 'a sparse or split index option is not a boolean')
  }
  if (splitIndex || sparseCheckout || indexSparse) {
    throw new GitMetadataFailure('git-unsupported-config', 'split or sparse indexes are unsupported')
  }
  return createHash('sha256').update(bytes).digest('hex')
}

function validRefname(refname: string): boolean {
  if (!refname.startsWith('refs/')) return false
  if (refname.endsWith('/')) return false
  if (refname.includes('..') || refname.includes('@{') || refname.includes('//')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f~^:?*[\\]/.test(refname)) return false
  for (const component of refname.split('/')) {
    if (component === '' || component.startsWith('.') || component.endsWith('.') || component.endsWith('.lock')) return false
  }
  return true
}

function validateHeadText(bytes: Buffer): string {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new GitMetadataFailure('git-invalid-head', 'HEAD is not valid UTF-8')
  }
  // eslint-disable-next-line no-control-regex
  if (text.includes('\0') || /[\u0001-\u001f\u007f]/.test(text.replace(/\n$/, ''))) {
    throw new GitMetadataFailure('git-invalid-head', 'HEAD contains a control character')
  }
  let value = text
  if (value.endsWith('\n')) value = value.slice(0, -1)
  // eslint-disable-next-line no-control-regex
  if (value === '' || /[\u0000-\u001f\u007f]/.test(value) || value.includes('\n')) {
    throw new GitMetadataFailure('git-invalid-head', 'HEAD is empty, multi-line or malformed')
  }
  if (value.startsWith('ref:')) {
    if (!value.startsWith('ref: ')) throw new GitMetadataFailure('git-invalid-head', 'HEAD ref line is malformed')
    if (!validRefname(value.slice(5))) throw new GitMetadataFailure('git-invalid-head', 'HEAD names an invalid ref')
    return value
  }
  if (!/^[0-9a-fA-F]{40}$/u.test(value)) {
    throw new GitMetadataFailure('git-invalid-head', 'HEAD is not a 40-hex object id')
  }
  return value
}

async function readHead(commonDir: string, adminDir: string | undefined): Promise<{ readonly commonHead: string; readonly adminHead: string }> {
  const commonBytes = await readBoundedRegular(join(commonDir, 'HEAD'), MAX_HEAD_BYTES, 'git-invalid-head')
  const commonHead = validateHeadText(commonBytes.bytes)
  if (adminDir === undefined) return { commonHead, adminHead: commonHead }
  const adminBytes = await readBoundedRegular(join(adminDir, 'HEAD'), MAX_HEAD_BYTES, 'git-invalid-head')
  const adminHead = validateHeadText(adminBytes.bytes)
  return { commonHead, adminHead }
}

function readPointerLine(bytes: Buffer, reason: GitInactiveReason): string {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new GitMetadataFailure(reason, 'a Git pointer file is not valid UTF-8')
  }
  if (text.includes('\0')) throw new GitMetadataFailure(reason, 'a Git pointer file contains NUL')
  const line = text.replace(/(?:\r?\n)+$/u, '')
  if (line === '' || line.includes('\n') || line.includes('\r')) {
    throw new GitMetadataFailure(reason, 'a Git pointer file is not a single line')
  }
  return line
}

async function canonicalDirectory(path: string, reason: GitInactiveReason): Promise<string> {
  let info: BigIntStats
  try {
    info = await lstat(path, { bigint: true })
  } catch (error) {
    throw mapFsReason(error, reason)
  }
  if (info.isSymbolicLink()) throw new GitMetadataFailure('git-unsafe-metadata', 'a Git metadata directory is a symlink')
  if (!info.isDirectory()) throw new GitMetadataFailure(reason, 'a Git metadata directory is not a directory')
  try {
    return await realpath(path)
  } catch (error) {
    throw mapFsReason(error, reason)
  }
}

async function resolveCheckoutAt(root: string, skipAncestorCheck: boolean): Promise<GitResolvedCheckout> {
  const canonicalRoot = await canonicalDirectory(root, 'git-not-a-checkout')
  const rootIdentity = await identityOf(canonicalRoot, 'directory')
  const dotGit = join(canonicalRoot, '.git')
  let dotGitInfo: BigIntStats
  try {
    dotGitInfo = await lstat(dotGit, { bigint: true })
  } catch (error) {
    throw mapFsReason(error, 'git-not-a-checkout')
  }
  if (dotGitInfo.isSymbolicLink()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'the checkout .git entry is a symlink')
  }
  if (!dotGitInfo.isDirectory() && !dotGitInfo.isFile()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'the checkout .git entry is neither a directory nor a file')
  }

  let shape: 'main' | 'linked'
  let commonDir: string
  let adminDir: string | undefined
  let adminId: string | undefined
  let gitdirTarget: string | undefined

  if (dotGitInfo.isDirectory()) {
    shape = 'main'
    commonDir = await canonicalDirectory(dotGit, 'git-unsafe-metadata')
    if (basename(commonDir) !== '.git' || dirname(commonDir) !== canonicalRoot) {
      throw new GitMetadataFailure('git-unsafe-metadata', 'the main .git directory does not belong to this checkout')
    }
  } else {
    shape = 'linked'
    const pointerBytes = await readBoundedRegular(dotGit, MAX_POINTER_BYTES, 'git-worktree-pointer-invalid')
    const line = readPointerLine(pointerBytes.bytes, 'git-worktree-pointer-invalid')
    const prefix = 'gitdir: '
    if (!line.startsWith(prefix)) {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the .git file is not a gitdir pointer')
    }
    const rawTarget = line.slice(prefix.length)
    if (rawTarget === '' || rawTarget.includes('\0') || hasControlCharacters(rawTarget)) {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the .git gitdir pointer is empty or contains control characters')
    }
    if (!isAbsolute(rawTarget) || (process.platform === 'win32' && /^[a-z]:[^\\/]/i.test(rawTarget))) {
      // A relative gitdir pointer is refused, but a submodule's relative
      // pointer to an admin directory without commondir is classified as the
      // submodule/separate-git-dir layout first.
      const relativeTarget = resolve(canonicalRoot, rawTarget)
      try {
        const relativeInfo = await lstat(relativeTarget, { bigint: true })
        if (relativeInfo.isDirectory() && !relativeInfo.isSymbolicLink()) {
          const relativeCommonDir = join(relativeTarget, 'commondir')
          try {
            const commonInfo = await lstat(relativeCommonDir, { bigint: true })
            if (commonInfo.isFile() && !commonInfo.isSymbolicLink()) {
              throw new GitMetadataFailure('git-relative-worktree', 'the .git gitdir pointer is relative')
            }
          } catch (error) {
            if (error instanceof GitMetadataFailure) throw error
            throw new GitMetadataFailure('git-submodule-or-bare', 'a relative gitdir pointer has no admin commondir')
          }
          throw new GitMetadataFailure('git-submodule-or-bare', 'a relative gitdir pointer has no admin commondir')
        }
      } catch (error) {
        if (error instanceof GitMetadataFailure) throw error
      }
      throw new GitMetadataFailure('git-relative-worktree', 'the .git gitdir pointer is relative')
    }
    adminDir = await canonicalDirectory(rawTarget, 'git-worktree-pointer-invalid')
    // Verify the admin pointer really names the path recorded in the .git file.
    const adminReal = await realpath(rawTarget).catch(() => undefined)
    if (adminReal === undefined || adminReal !== adminDir) {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the .git gitdir pointer does not resolve')
    }
    const adminIdentity = await identityOf(adminDir, 'directory')
    adminId = basename(adminDir)
    if (adminId === '' || adminId === '.' || adminId === '..' || adminId.includes('/') || adminId.includes('\\')) {
      throw new GitMetadataFailure('git-admin-mismatch', 'the admin worktree directory name is invalid')
    }
    const commonDirPointerPath = join(adminDir, 'commondir')
    const commonPointer = await readBoundedRegular(commonDirPointerPath, MAX_POINTER_BYTES, 'git-submodule-or-bare')
    const commonRaw = readPointerLine(commonPointer.bytes, 'git-submodule-or-bare')
    if (commonRaw.startsWith('gitdir:')) {
      throw new GitMetadataFailure('git-submodule-or-bare', 'the admin commondir pointer is malformed')
    }
    const commonCandidate = isAbsolute(commonRaw) ? commonRaw : resolve(adminDir, commonRaw)
    commonDir = await canonicalDirectory(commonCandidate, 'git-submodule-or-bare')
    const commonIdentity = await identityOf(commonDir, 'directory')
    const worktreesDirPath = join(commonDir, 'worktrees')
    let worktreesDir: string
    try {
      worktreesDir = await canonicalDirectory(worktreesDirPath, 'git-submodule-or-bare')
    } catch (error) {
      if (error instanceof GitMetadataFailure && error.reason === 'git-submodule-or-bare') {
        throw new GitMetadataFailure('git-admin-mismatch', 'the common git dir has no worktrees directory')
      }
      throw error
    }
    if (dirname(adminDir) !== worktreesDir && dirname(adminDir) !== worktreesDirPath) {
      throw new GitMetadataFailure('git-admin-mismatch', 'the admin git dir is not inside <common>/worktrees')
    }
    const gitdirPointerPath = join(adminDir, 'gitdir')
    const gitdirPointer = await readBoundedRegular(gitdirPointerPath, MAX_POINTER_BYTES, 'git-worktree-pointer-invalid')
    const gitdirRaw = readPointerLine(gitdirPointer.bytes, 'git-worktree-pointer-invalid')
    if (gitdirRaw.includes('\0') || hasControlCharacters(gitdirRaw)) {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the admin gitdir pointer contains control characters')
    }
    if (!isAbsolute(gitdirRaw) && process.platform === 'win32' && /^[a-z]:[^\\/]/i.test(gitdirRaw)) {
      throw new GitMetadataFailure('git-relative-worktree', 'the admin gitdir pointer is drive-relative')
    }
    const backCandidate = isAbsolute(gitdirRaw) ? gitdirRaw : resolve(adminDir, gitdirRaw)
    let backInfo: BigIntStats
    try {
      backInfo = await lstat(backCandidate, { bigint: true })
    } catch (error) {
      throw mapFsReason(error, 'git-worktree-pointer-invalid')
    }
    if (backInfo.isSymbolicLink() || !backInfo.isFile()) {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the admin gitdir back-pointer is not a regular file')
    }
    const backReal = await realpath(backCandidate).catch(() => undefined)
    const expectedBack = join(canonicalRoot, '.git')
    if (backReal === undefined || backReal !== expectedBack) {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the admin gitdir back-pointer does not name this checkout')
    }
    if (basename(backCandidate) !== '.git') {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the admin gitdir back-pointer does not end in .git')
    }
    // Read the worktree .git file again through the back-pointer path to bind
    // its content to this admin and root.
    const backBytes = await readBoundedRegular(backCandidate, MAX_POINTER_BYTES, 'git-worktree-pointer-invalid')
    const backLine = readPointerLine(backBytes.bytes, 'git-worktree-pointer-invalid')
    const backPrefix = 'gitdir: '
    if (!backLine.startsWith(backPrefix)) {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the worktree .git file is not a gitdir pointer')
    }
    const backTargetRaw = backLine.slice(backPrefix.length)
    if (!isAbsolute(backTargetRaw) || backTargetRaw.includes('\0') || hasControlCharacters(backTargetRaw)) {
      throw new GitMetadataFailure('git-relative-worktree', 'the worktree .git pointer is not absolute')
    }
    const backTargetReal = await realpath(backTargetRaw).catch(() => undefined)
    if (backTargetReal === undefined || backTargetReal !== adminDir) {
      throw new GitMetadataFailure('git-worktree-pointer-invalid', 'the worktree .git pointer does not resolve to this admin')
    }
    gitdirTarget = backTargetRaw
    const configBytes = await readBoundedRegular(join(commonDir, 'config'), MAX_CONFIG_BYTES, 'git-config-malformed')
    const configDigest = validateConfigBytes(configBytes.bytes)
    const heads = await readHead(commonDir, adminDir)
    const index = await readIndexHeader(join(adminDir, 'index'))
    if (!skipAncestorCheck) await assertAncestorTrust(canonicalRoot)
    return {
      shape,
      canonical: canonicalRoot,
      commonDir,
      adminDir,
      adminId,
      ...(gitdirTarget === undefined ? {} : { gitdirTarget }),
      configDigest,
      head: heads.adminHead,
      commonHead: heads.commonHead,
      adminHead: heads.adminHead,
      ...(index === undefined ? {} : { indexDigest: index.digest, indexSize: index.size }),
      rootIdentity,
      adminIdentity,
      commonIdentity,
    }
  }

  if (shape === 'main') {
    const commonIdentity = await identityOf(commonDir, 'directory')
    const configBytes = await readBoundedRegular(join(commonDir, 'config'), MAX_CONFIG_BYTES, 'git-config-malformed')
    const configDigest = validateConfigBytes(configBytes.bytes)
    const heads = await readHead(commonDir, undefined)
    const index = await readIndexHeader(join(commonDir, 'index'))
    if (!skipAncestorCheck) await assertAncestorTrust(canonicalRoot)
    return {
      shape,
      canonical: canonicalRoot,
      commonDir,
      configDigest,
      head: heads.commonHead,
      commonHead: heads.commonHead,
      ...(index === undefined ? {} : { indexDigest: index.digest, indexSize: index.size }),
      rootIdentity,
      commonIdentity,
    }
  }
  throw new GitMetadataFailure('git-unsafe-metadata', 'the checkout layout could not be resolved')
}

async function assertAncestorTrust(root: string): Promise<void> {
  let current = dirname(root)
  for (;;) {
    const dotGit = join(current, '.git')
    try {
      const info = await lstat(dotGit, { bigint: true })
      if (info.isSymbolicLink()) {
        throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor .git entry is a symlink')
      }
      if (info.isDirectory()) {
        // A readable ancestor checkout is a negative observation for the
        // fields we can prove without reading an external index.
        if (current === dirname(current)) break
        current = dirname(current)
        continue
      }
      if (info.isFile()) {
        const bytes = await readBoundedRegular(dotGit, MAX_POINTER_BYTES, 'git-ancestor-unproven')
        const line = readPointerLine(bytes.bytes, 'git-ancestor-unproven')
        if (!line.startsWith('gitdir: ')) {
          throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor .git file is not a gitdir pointer')
        }
        const target = line.slice('gitdir: '.length)
        if (!isAbsolute(target)) {
          throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor .git pointer is relative')
        }
        const real = await realpath(target).catch(() => undefined)
        if (real === undefined) {
          throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor .git pointer cannot be resolved')
        }
      } else {
        throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor .git entry has an unsupported type')
      }
    } catch (error) {
      if (error instanceof GitMetadataFailure) {
        if (error.reason === 'git-not-a-checkout' || error.reason === 'git-unsafe-metadata') {
          const code = errorCodeOf(error)
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            // continue to parent
          } else if (error.reason === 'git-unsafe-metadata') {
            throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor .git entry is unsafe')
          } else {
            throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor Git layer cannot be inspected')
          }
        } else if (error.reason !== 'git-ancestor-unproven') {
          throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor Git layer cannot be proven')
        } else {
          throw error
        }
      } else if (errorCodeOf(error) !== 'ENOENT' && errorCodeOf(error) !== 'ENOTDIR') {
        throw new GitMetadataFailure('git-ancestor-unproven', 'an ancestor Git layer cannot be inspected')
      }
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

export async function resolveCheckout(root: string, options: { readonly skipAncestorCheck?: boolean } = {}): Promise<GitResolvedCheckout> {
  const valid = validateGitPath(root)
  return await resolveCheckoutAt(valid, options.skipAncestorCheck ?? false)
}

export async function inspectGitLayout(root: unknown): Promise<GitLayoutInspection> {
  if (typeof root !== 'string') {
    return { active: false, reason: 'git-not-a-checkout', detail: 'the checkout root must be a string path' }
  }
  try {
    validateGitPath(root)
    const checkout = await resolveCheckoutAt(root, false)
    return { active: true, checkout }
  } catch (error) {
    if (error instanceof GitMetadataFailure) {
      return { active: false, reason: error.reason, detail: error.message }
    }
    return { active: false, reason: 'git-inaccessible', detail: 'the Git metadata could not be inspected' }
  }
}

export function checkoutProof(checkout: GitResolvedCheckout): string {
  const payload = JSON.stringify({
    v: 1,
    shape: checkout.shape,
    canonical: checkout.canonical,
    commonDir: checkout.commonDir,
    adminDir: checkout.adminDir ?? null,
    adminId: checkout.adminId ?? null,
    gitdirTarget: checkout.gitdirTarget ?? null,
    configDigest: checkout.configDigest,
    head: checkout.head,
    commonHead: checkout.commonHead ?? null,
    adminHead: checkout.adminHead ?? null,
    indexDigest: checkout.indexDigest ?? null,
    indexSize: checkout.indexSize ?? null,
    root: checkout.rootIdentity,
    admin: checkout.adminIdentity ?? null,
    common: checkout.commonIdentity,
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

export async function listWorktreeAdminNames(commonDir: string): Promise<readonly string[]> {
  const directory = join(commonDir, 'worktrees')
  let info: BigIntStats
  try {
    info = await lstat(directory, { bigint: true })
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw mapFsReason(error)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new GitMetadataFailure('git-unsafe-metadata', 'the common worktrees path is not a real directory')
  }
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error) {
    throw mapFsReason(error)
  }
  if (names.length > 4096) {
    throw new GitMetadataFailure('git-resource-budget', 'the common worktrees directory exceeds its entry ceiling')
  }
  return names.filter(name => name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\')).sort()
}

export type GitAdminCandidate = Readonly<{
  adminDir: string
  root: string
  gitdirTarget: string
}>

/**
 * Resolve one `<common>/worktrees/<name>` admin entry just far enough to derive
 * its worktree root. Every pointer is bounded and no-follow; any broken or
 * cross-repository entry returns undefined so inventory skips it.
 */
export async function resolveWorktreeAdminCandidate(
  commonDir: string,
  adminName: string,
): Promise<GitAdminCandidate | undefined> {
  if (adminName === '' || adminName === '.' || adminName === '..' || adminName.includes('/') || adminName.includes('\\')) return undefined
  const worktreesDir = join(commonDir, 'worktrees')
  let worktreesInfo: BigIntStats
  try {
    worktreesInfo = await lstat(worktreesDir, { bigint: true })
  } catch {
    return undefined
  }
  if (worktreesInfo.isSymbolicLink() || !worktreesInfo.isDirectory()) return undefined
  const adminPath = join(worktreesDir, adminName)
  try {
    const adminInfo = await lstat(adminPath, { bigint: true })
    if (adminInfo.isSymbolicLink() || !adminInfo.isDirectory()) return undefined
    const adminDir = await realpath(adminPath)
    const worktreesReal = await realpath(worktreesDir).catch(() => worktreesDir)
    if (dirname(adminDir) !== worktreesReal) return undefined
    const commonPointer = await readBoundedRegular(join(adminDir, 'commondir'), MAX_POINTER_BYTES, 'git-submodule-or-bare')
    const commonRaw = readPointerLine(commonPointer.bytes, 'git-submodule-or-bare')
    if (commonRaw.startsWith('gitdir:')) return undefined
    const commonCandidate = isAbsolute(commonRaw) ? commonRaw : resolve(adminDir, commonRaw)
    const resolvedCommon = await realpath(commonCandidate)
    if (resolvedCommon !== commonDir) return undefined
    const gitdirPointer = await readBoundedRegular(join(adminDir, 'gitdir'), MAX_POINTER_BYTES, 'git-worktree-pointer-invalid')
    const gitdirRaw = readPointerLine(gitdirPointer.bytes, 'git-worktree-pointer-invalid')
    if (gitdirRaw === '' || gitdirRaw.includes('\0') || hasControlCharacters(gitdirRaw)) return undefined
    if (!isAbsolute(gitdirRaw) || (process.platform === 'win32' && /^[a-z]:[^\\/]/i.test(gitdirRaw))) return undefined
    let backInfo: BigIntStats
    try {
      backInfo = await lstat(gitdirRaw, { bigint: true })
    } catch {
      return undefined
    }
    if (backInfo.isSymbolicLink() || !backInfo.isFile() || basename(gitdirRaw) !== '.git') return undefined
    const root = await realpath(dirname(gitdirRaw)).catch(() => undefined)
    if (root === undefined) return undefined
    const expectedDotGit = join(root, '.git')
    const backReal = await realpath(gitdirRaw).catch(() => undefined)
    if (backReal === undefined || backReal !== expectedDotGit) return undefined
    const worktreePointer = await readBoundedRegular(expectedDotGit, MAX_POINTER_BYTES, 'git-worktree-pointer-invalid')
    const worktreeLine = readPointerLine(worktreePointer.bytes, 'git-worktree-pointer-invalid')
    if (!worktreeLine.startsWith('gitdir: ')) return undefined
    const worktreeTarget = worktreeLine.slice('gitdir: '.length)
    if (!isAbsolute(worktreeTarget) || worktreeTarget.includes('\0') || hasControlCharacters(worktreeTarget)) return undefined
    const worktreeReal = await realpath(worktreeTarget).catch(() => undefined)
    if (worktreeReal === undefined || worktreeReal !== adminDir) return undefined
    return { adminDir, root, gitdirTarget: gitdirRaw }
  } catch {
    return undefined
  }
}
