/**
 * Host-target validation, known_hosts parsing/fingerprinting and bounded
 * `ssh-keyscan` execution for the S6-5 SSH adapter.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/internal/ssh-known-hosts
 */

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { isIP } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'

export type HostKeyCandidate = Readonly<{
  type: string
  fingerprint: string
}>

export type HostKeyTarget = Readonly<{
  host: string
  port: number
  lookup: string
}>

export type ScannedHostKey = HostKeyCandidate

export type SshCommandOutcome = Readonly<{
  stdout: string
  exitCode: number | null
}>

export type SshCommandRunner = (
  command: string,
  args: readonly string[],
  options: { readonly maxOutputBytes: number; readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<Result<SshCommandOutcome>>

const MAX_SCAN_OUTPUT = 64 * 1024
const MAX_KNOWN_HOSTS_BYTES = 256 * 1024
const MAX_LINE_BYTES = 16 * 1024
const MAX_KEY_CANDIDATES = 16
const KEY_TYPE = /^(?:ssh-|ecdsa-|sk-)[A-Za-z0-9@._-]+$/u
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/u
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/u
const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const WRITE_ONLY = fsConstants.O_WRONLY ?? 1
const CREATE_EXCLUSIVE = (fsConstants.O_CREAT ?? 64) | (fsConstants.O_EXCL ?? 128)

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

/** Validate a direct SSH host target against option and metacharacter injection. */
export function validateHostTarget(host: unknown, port: unknown): Result<HostKeyTarget> {
  if (typeof host !== 'string' || host.length === 0 || host.length > 253) {
    return fail('invalid-host', 'the SSH host must be a non-empty bounded string')
  }
  if (host.startsWith('-') || hasControlCharacters(host) || /\s/u.test(host)) {
    return fail('invalid-host', 'the SSH host contains whitespace or option characters')
  }
  if (host.startsWith('[') || host.includes('@') || host.includes('/') || host.includes('\\') || host.includes('"') || host.includes("'") || host.includes('%')) {
    return fail('invalid-host', 'the SSH host contains unsupported metacharacters')
  }
  const ipVersion = isIP(host)
  if (ipVersion === 0) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/u.test(host)) {
      return fail('invalid-host', 'the SSH hostname is not a strict hostname')
    }
    if (host.includes('..')) return fail('invalid-host', 'the SSH hostname contains an empty label')
  } else if (ipVersion === 6) {
    if (!/^[0-9a-fA-F:.]+$/u.test(host)) return fail('invalid-host', 'the IPv6 host contains unsupported characters')
  } else if (!/^[0-9.]+$/u.test(host)) {
    return fail('invalid-host', 'the IPv4 host is malformed')
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return fail('invalid-port', 'the SSH port must be an integer between 1 and 65535')
  }
  const lookup = port === 22 ? host : `[${host}]:${port}`
  return ok({ host, port, lookup })
}

function decodeKeyBlob(payload: string): Buffer | undefined {
  if (!KEY_BLOB.test(payload) || payload.length % 4 === 1) return undefined
  const bytes = Buffer.from(payload, 'base64')
  if (bytes.length < 4) return undefined
  const canonical = bytes.toString('base64')
  if (canonical !== payload) return undefined
  return bytes
}

function fingerprintOf(blob: Buffer): string {
  const digest = createHash('sha256').update(blob).digest('base64').replace(/=+$/u, '')
  return `SHA256:${digest}`
}

function targetPatterns(target: HostKeyTarget): readonly string[] {
  const patterns = new Set<string>([target.host, target.lookup, `[${target.host}]:${target.port}`])
  if (target.port === 22) patterns.add(`[${target.host}]:22`)
  return [...patterns]
}

interface ParsedKeyLine {
  readonly targetMatches: boolean
  readonly type: string
  readonly blob: Buffer
  readonly fingerprint: string
  readonly line: string
}

function parseKeyLine(rawLine: string, target: HostKeyTarget | undefined): Result<ParsedKeyLine> {
  if (Buffer.byteLength(rawLine, 'utf8') > MAX_LINE_BYTES) {
    return fail('invalid-content', 'a known_hosts line exceeds the line ceiling')
  }
  const line = rawLine.trim()
  if (line === '' || line.startsWith('#')) return fail('invalid-content', 'not a key line')
  if (line.startsWith('@')) {
    return fail('invalid-content', 'known_hosts markers are not supported')
  }
  const parts = line.split(/\s+/u)
  if (parts.length !== 3) {
    return fail('invalid-content', 'a known_hosts line must have exactly three fields')
  }
  const [patternsRaw, type, payload] = parts as [string, string, string]
  const patterns = patternsRaw.split(',')
  const wanted = target === undefined ? [] : targetPatterns(target)
  let matches = false
  for (const pattern of patterns) {
    if (pattern === '' || pattern.includes('|') || pattern.includes('*') || pattern.includes('?') || pattern.includes('!')) {
      return fail('invalid-content', 'a known_hosts host pattern is unsupported or malformed')
    }
    if (pattern.startsWith('[')) {
      const match = /^\[([^\]]+)\]:([0-9]{1,5})$/u.exec(pattern)
      if (match === null) return fail('invalid-content', 'a bracketed known_hosts host pattern is malformed')
      const portNumber = Number(match[2])
      if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
        return fail('invalid-content', 'a known_hosts host pattern has an invalid port')
      }
    }
    if (wanted.includes(pattern)) matches = true
  }
  if (!KEY_TYPE.test(type)) return fail('invalid-content', 'the host key type is malformed')
  const blob = decodeKeyBlob(payload)
  if (blob === undefined) return fail('invalid-content', 'the host key blob is malformed')
  const fingerprint = fingerprintOf(blob)
  if (!FINGERPRINT.test(fingerprint)) return fail('invalid-content', 'the host key fingerprint is malformed')
  return ok({ targetMatches: matches, type, blob, fingerprint, line })
}

/**
 * Parse known_hosts/keyscan text and return only type+fingerprint candidates
 * matching the validated target. Malformed lines and >limit results fail with
 * no partial list.
 */
export function parseKnownHostsCandidates(
  text: string,
  host: string,
  port: number,
  limit = MAX_KEY_CANDIDATES,
): Result<readonly HostKeyCandidate[]> {
  if (typeof text !== 'string') return fail('invalid-content', 'the known_hosts text must be a string')
  if (!Number.isInteger(limit) || limit < 1 || limit > 1024) {
    return fail('invalid-input', 'the known_hosts candidate limit is invalid')
  }
  const target = validateHostTarget(host, port)
  if (!target.ok) return target
  const candidates: HostKeyCandidate[] = []
  const seen = new Set<string>()
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const parsed = parseKeyLine(rawLine, target.value)
    if (!parsed.ok) return parsed
    if (!parsed.value.targetMatches) continue
    const key = `${parsed.value.type}\u0000${parsed.value.fingerprint}`
    if (seen.has(key)) continue
    if (candidates.length >= limit) {
      return fail('resource-budget', 'the host presents more candidate keys than allowed')
    }
    seen.add(key)
    candidates.push({ type: parsed.value.type, fingerprint: parsed.value.fingerprint })
  }
  return ok(candidates)
}

/** Parse valid known_hosts lines without a target (used by feature pins). */
export function parseKnownHostsGeneric(text: string, limit = MAX_KEY_CANDIDATES): Result<readonly HostKeyCandidate[]> {
  if (typeof text !== 'string') return fail('invalid-content', 'the known_hosts text must be a string')
  if (!Number.isInteger(limit) || limit < 1 || limit > 1024) {
    return fail('invalid-input', 'the known_hosts candidate limit is invalid')
  }
  const candidates: HostKeyCandidate[] = []
  const seen = new Set<string>()
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const parsed = parseKeyLine(rawLine, undefined)
    if (!parsed.ok) return parsed
    const key = `${parsed.value.type}\u0000${parsed.value.fingerprint}`
    if (seen.has(key)) continue
    if (candidates.length >= limit) return fail('resource-budget', 'the host key pin presents more keys than allowed')
    seen.add(key)
    candidates.push({ type: parsed.value.type, fingerprint: parsed.value.fingerprint })
  }
  return ok(candidates)
}

export type HostKeyFormatInput = Readonly<{
  host: string
  port: number
  type: string
  key: string
}>

export type FormattedHostKey = Readonly<{
  line: string
  type: string
  fingerprint: string
}>

/** Format one validated known_hosts line without exposing private material. */
export function formatHostKey(input: HostKeyFormatInput): Result<FormattedHostKey> {
  const target = validateHostTarget(input.host, input.port)
  if (!target.ok) return target
  if (typeof input.type !== 'string' || !KEY_TYPE.test(input.type)) {
    return fail('invalid-content', 'the host key type is malformed')
  }
  if (typeof input.key !== 'string') return fail('invalid-content', 'the host key blob must be a string')
  const blob = decodeKeyBlob(input.key)
  if (blob === undefined) return fail('invalid-content', 'the host key blob is malformed')
  const fingerprint = fingerprintOf(blob)
  return ok({
    line: `${target.value.lookup} ${input.type} ${input.key}`,
    type: input.type,
    fingerprint,
  })
}

/** Default bounded command runner used by `ssh-keyscan` without a shell. */
export const defaultSshCommandRunner: SshCommandRunner = async (command, args, options) => {
  if (options.signal?.aborted === true) return fail('cancelled', 'the SSH command was cancelled')
  return await new Promise<Result<SshCommandOutcome>>((resolvePromise) => {
    let settled = false
    let stdoutBytes = 0
    const chunks: Buffer[] = []
    const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
    const finish = (result: Result<SshCommandOutcome>): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      options.signal?.removeEventListener('abort', onAbort)
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill()
      } catch {
        // Child already gone.
      }
      resolvePromise(result)
    }
    const onAbort = (): void => finish(fail('cancelled', 'the SSH command was cancelled'))
    const timeout = setTimeout(() => finish(fail('timeout', 'the SSH command timed out')), options.timeoutMs)
    timeout.unref?.()
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > options.maxOutputBytes) {
        finish(fail('resource-budget', 'the SSH command output exceeded its byte ceiling'))
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    // stderr is deliberately drained and discarded: diagnostics never enter
    // errors, projections or logs.
    child.stderr.resume()
    child.on('error', () => finish(fail('connection-failed', 'the SSH command could not be started')))
    child.on('close', (code) => {
      finish(ok({ stdout: Buffer.concat(chunks).toString('utf8'), exitCode: code }))
    })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted === true) onAbort()
  })
}

export type ScanHostKeysOptions = Readonly<{
  host: string
  port: number
  runner?: SshCommandRunner
  sshKeyscanBinary?: string
  timeoutMs?: number
  signal?: AbortSignal
}>

export type ScannedHostKeyRecord = Readonly<{
  candidate: HostKeyCandidate
  line: string
}>

async function scanHostKeyRecordsInternal(options: ScanHostKeysOptions): Promise<Result<readonly ScannedHostKeyRecord[]>> {
  const target = validateHostTarget(options.host, options.port)
  if (!target.ok) return target
  const runner = options.runner ?? defaultSshCommandRunner
  const timeoutMs = options.timeoutMs ?? 10_000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    return fail('invalid-input', 'the host key scan timeout is invalid')
  }
  const args = ['-T', '3', '-p', String(target.value.port), target.value.host]
  let outcome: Result<SshCommandOutcome>
  try {
    outcome = await runner(options.sshKeyscanBinary ?? 'ssh-keyscan', args, {
      maxOutputBytes: MAX_SCAN_OUTPUT,
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch {
    return fail('host-key-scan-failed', 'OpenSSH could not obtain host keys')
  }
  if (!outcome.ok) {
    if (outcome.error.code === 'cancelled' || outcome.error.code === 'timeout') return outcome
    return fail('host-key-scan-failed', 'OpenSSH could not obtain host keys')
  }
  if (outcome.value.exitCode !== 0 && outcome.value.stdout.trim() === '') {
    return fail('host-key-scan-failed', 'OpenSSH could not obtain host keys')
  }
  if (Buffer.byteLength(outcome.value.stdout, 'utf8') > MAX_SCAN_OUTPUT) {
    return fail('resource-budget', 'the host key scan output exceeded its byte ceiling')
  }
  const records: ScannedHostKeyRecord[] = []
  const seen = new Set<string>()
  for (const rawLine of outcome.value.stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const parsed = parseKeyLine(rawLine, target.value)
    if (!parsed.ok) return fail('host-key-scan-failed', 'OpenSSH returned malformed host keys')
    if (!parsed.value.targetMatches) continue
    const key = `${parsed.value.type}\u0000${parsed.value.fingerprint}`
    if (seen.has(key)) continue
    if (records.length >= MAX_KEY_CANDIDATES) {
      return fail('resource-budget', 'the host presents more candidate keys than allowed')
    }
    seen.add(key)
    records.push({
      candidate: { type: parsed.value.type, fingerprint: parsed.value.fingerprint },
      line: `${target.value.lookup} ${parsed.value.type} ${parsed.value.blob.toString('base64')}`,
    })
  }
  if (records.length === 0) return fail('host-key-scan-failed', 'OpenSSH returned no host keys for the target')
  return ok(records)
}

/** Scan one validated host with bounded, shell-free `ssh-keyscan` argv. */
export async function scanHostKeys(options: ScanHostKeysOptions): Promise<Result<readonly HostKeyCandidate[]>> {
  const records = await scanHostKeyRecordsInternal(options)
  if (!records.ok) return records
  return ok(records.value.map(record => record.candidate))
}

/** Host-internal scan variant used only to save a confirmed key without exposing raw lines. */
export async function scanHostKeyRecords(options: ScanHostKeysOptions): Promise<Result<readonly ScannedHostKeyRecord[]>> {
  return await scanHostKeyRecordsInternal(options)
}

export type VerifyKnownHostsOptions = Readonly<{
  file: string
  host: string
  port: number
  expectedFingerprint?: string
}>

/** Verify that the protected known_hosts file resolves exactly one matching key. */
export async function verifyKnownHostsFile(options: VerifyKnownHostsOptions): Promise<Result<HostKeyCandidate>> {
  const target = validateHostTarget(options.host, options.port)
  if (!target.ok) return target
  if (typeof options.file !== 'string' || options.file.length === 0 || !isAbsolute(options.file) || options.file.includes('\0') || hasControlCharacters(options.file)) {
    return fail('invalid-config', 'the known_hosts path must be an absolute local path')
  }
  let text: string
  try {
    const info = await lstat(options.file)
    if (info.isSymbolicLink() || !info.isFile()) {
      return fail('host-identity-unverifiable', 'the known_hosts file is not a regular file')
    }
    if (info.size > MAX_KNOWN_HOSTS_BYTES) {
      return fail('host-identity-unverifiable', 'the known_hosts file exceeds its byte ceiling')
    }
    const handle = await open(options.file, fsConstants.O_RDONLY | NO_FOLLOW)
    try {
      const live = await handle.stat()
      if (!live.isFile() || live.size > MAX_KNOWN_HOSTS_BYTES) {
        return fail('host-identity-unverifiable', 'the known_hosts file changed while reading')
      }
      const buffer = Buffer.alloc(live.size)
      let offset = 0
      while (offset < buffer.length) {
        const read = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (read.bytesRead <= 0) return fail('host-identity-unverifiable', 'the known_hosts file ended early')
        offset += read.bytesRead
      }
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
    } finally {
      await handle.close().catch(() => {})
    }
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return fail('host-identity-unverifiable', 'the known_hosts file is missing')
    if (code === 'EACCES' || code === 'EPERM') return fail('permission-denied', 'the known_hosts file is not accessible')
    return fail('host-identity-unverifiable', 'the known_hosts file could not be read')
  }
  const parsed = parseKnownHostsCandidates(text, target.value.host, target.value.port, MAX_KEY_CANDIDATES)
  if (!parsed.ok) return fail('host-identity-unverifiable', 'the known_hosts file is malformed')
  if (parsed.value.length !== 1) {
    return fail('host-identity-unverifiable', 'the known_hosts file must resolve exactly one key for the target')
  }
  const pinned = parsed.value[0]!
  if (options.expectedFingerprint !== undefined) {
    if (typeof options.expectedFingerprint !== 'string' || !FINGERPRINT.test(options.expectedFingerprint)) {
      return fail('invalid-input', 'the expected host key fingerprint is malformed')
    }
    if (pinned.fingerprint !== options.expectedFingerprint) {
      return fail('host-key-mismatch', 'the saved host key does not match the expected fingerprint')
    }
  }
  return ok(pinned)
}

export type SaveKnownHostsOptions = Readonly<{
  file: string
  host: string
  port: number
  type?: string
  key?: string
  line?: string
  expectedFingerprint?: string
}>

/** Atomically save exactly one confirmed host key line in a private known_hosts file. */
export async function saveKnownHosts(options: SaveKnownHostsOptions): Promise<Result<FormattedHostKey>> {
  const target = validateHostTarget(options.host, options.port)
  if (!target.ok) return target
  if (typeof options.file !== 'string' || options.file.length === 0 || !isAbsolute(options.file) || options.file.includes('\0') || hasControlCharacters(options.file)) {
    return fail('invalid-config', 'the known_hosts path must be an absolute local path')
  }
  let formatted: Result<FormattedHostKey>
  if (options.line !== undefined) {
    if (typeof options.line !== 'string' || options.line.includes('\n') || options.line.includes('\r')) {
      return fail('invalid-content', 'the host key line must be a single line')
    }
    const parsed = parseKeyLine(options.line, target.value)
    if (!parsed.ok) return parsed
    if (!parsed.value.targetMatches) return fail('invalid-content', 'the host key line does not match the target')
    formatted = ok({
      line: `${target.value.lookup} ${parsed.value.type} ${parsed.value.blob.toString('base64')}`,
      type: parsed.value.type,
      fingerprint: parsed.value.fingerprint,
    })
  } else {
    if (options.type === undefined || options.key === undefined) {
      return fail('invalid-content', 'saving a known host requires a line or type+key')
    }
    formatted = formatHostKey({ host: target.value.host, port: target.value.port, type: options.type, key: options.key })
  }
  if (!formatted.ok) return formatted
  if (options.expectedFingerprint !== undefined && formatted.value.fingerprint !== options.expectedFingerprint) {
    return fail('host-key-mismatch', 'the host key does not match the expected fingerprint')
  }
  const directory = dirname(options.file)
  try {
    const existingDir = await lstat(directory)
    if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
      return fail('store-path-unsafe', 'the known_hosts directory is not a real directory')
    }
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') return fail('store-path-unsafe', 'the known_hosts directory could not be inspected')
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
    } catch {
      return fail('store-path-unsafe', 'the known_hosts directory could not be created')
    }
  }
  let kept: string[] = []
  try {
    const existing = await lstat(options.file)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return fail('store-path-unsafe', 'the known_hosts file is not a regular file')
    }
    if (existing.size > MAX_KNOWN_HOSTS_BYTES) return fail('resource-budget', 'the known_hosts file exceeds its byte ceiling')
    const handle = await open(options.file, fsConstants.O_RDONLY | NO_FOLLOW)
    try {
      const buffer = Buffer.alloc(existing.size)
      let offset = 0
      while (offset < buffer.length) {
        const read = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (read.bytesRead <= 0) break
        offset += read.bytesRead
      }
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset))
      const markerPrefix = `${target.value.lookup} `
      const bracketMarker = `[${target.value.host}]:${target.value.port} `
      kept = text.split(/\r?\n/u).filter(line => {
        const trimmed = line.trim()
        if (trimmed === '' || trimmed.startsWith('#')) return false
        if (trimmed.startsWith(markerPrefix) || trimmed.startsWith(bracketMarker) || trimmed.startsWith(`${target.value.host} `)) return false
        return true
      })
    } finally {
      await handle.close().catch(() => {})
    }
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return fail('io-error', 'the known_hosts file could not be read')
  }
  const content = `${[...kept, formatted.value.line].join('\n')}\n`
  const temp = join(directory, `.${randomBytes(8).toString('hex')}.known_hosts.tmp`)
  let handle = undefined as Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temp, WRITE_ONLY | CREATE_EXCLUSIVE | NO_FOLLOW, 0o600)
    const bytes = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < bytes.length) {
      const written = await handle.write(bytes, offset, bytes.length - offset, offset)
      if (written.bytesWritten <= 0) return fail('io-error', 'the known_hosts write made no progress')
      offset += written.bytesWritten
    }
    if (process.platform !== 'win32') await handle.chmod(0o600)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temp, options.file)
    return ok(formatted.value)
  } catch {
    if (handle !== undefined) await handle.close().catch(() => {})
    await unlink(temp).catch(() => {})
    return fail('io-error', 'the known_hosts file could not be saved')
  }
}

