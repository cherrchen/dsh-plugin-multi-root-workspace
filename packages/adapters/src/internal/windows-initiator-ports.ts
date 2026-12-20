/**
 * Windows initiator OS/deployment ports for the S6-5 remote feature.
 *
 * B (fixed System32 OpenSSH + exact Host Helper artifact) and C (pinned WSL2
 * Bridge deployment held by a trusted guest runtime) are verified through
 * real filesystem hashes and real `wsl.exe` runtime probes. Deployment proofs
 * bind the selected distribution/user, generation tree digest, Node and SSH
 * digests, and phase; records persist through a caller-supplied durable CAS
 * store. Missing artifacts, partial probes or mismatched pins fail closed.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/internal/windows-initiator-ports
 */

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Budget, Hash, Id, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { validateHostTarget } from './ssh-known-hosts.ts'
import { bindGuest, check, launchGuest, scanGuest, type GuestChannel, type GuestEndpoint } from './wsl-channel.ts'
import { guestHelper } from './wsl-helper.ts'
import { guestFiles } from './wsl-files.ts'
import type { BoundSftpSession } from './ssh-sftp.ts'
import type { TrustedSshHelperSession } from './ssh-helper.ts'
import { loadHostSshPackage } from './host-ssh-package.ts'

export type WindowsInitiatorSelectionSpec =
  | Readonly<{ kind: 'windows-openssh' }>
  | Readonly<{ kind: 'wsl-bridge'; distribution: string; user?: string }>

export type WindowsInitiatorProbeSpec = Readonly<{
  windowsOpenssh: boolean
  wsl: boolean
  trusted: readonly WindowsInitiatorSelectionSpec[]
}>

export type WindowsInitiatorDeploymentSpec = Readonly<{
  selectionId: Id
  deploymentId: Id
  pins: readonly string[]
  treeDigest: Hash
  evidenceDigest: Hash
}>

export type WindowsInitiatorProofSpec = Readonly<{
  selectionId: Id
  proofDigest: Hash
  proven: true
  deploymentId?: Id
  evidenceDigest?: Hash
  treeDigest?: Hash
  phase?: 'prepare' | 'confirm'
}>

export type WindowsInitiatorDeploymentRecord = Readonly<{
  selectionId: Id
  selection: WindowsInitiatorSelectionSpec
  deploymentId: Id
  pins: readonly string[]
  treeDigest: Hash
  evidenceDigest: Hash
  proofDigest: Hash
  recordedAtMonoMs: number
}>

export type WindowsInitiatorDeploymentJournal = Readonly<{
  version: number
  records: readonly WindowsInitiatorDeploymentRecord[]
}>

export type WindowsInitiatorDeploymentStore = Readonly<{
  load(): Promise<Result<WindowsInitiatorDeploymentJournal>>
  compareAndSwap(
    expectedVersion: number,
    records: readonly WindowsInitiatorDeploymentRecord[],
  ): Promise<Result<WindowsInitiatorDeploymentJournal>>
}>

export type WindowsInitiatorRuntimeFacts = Readonly<{
  distribution: string
  user: string
  arch: 'x64' | 'arm64'
  uid: number
  home: string
  node: string
  nodeVersion: string
  nodeSha256: Hash
  ssh: string
  sshVersion: string
  sshSha256: Hash
}>

export type GuestConnection = Readonly<{ session: BoundSftpSession; helper?: TrustedSshHelperSession }>
export type WindowsInitiatorPortsSpec = Readonly<{
  openGuest(record: WindowsInitiatorDeploymentRecord, endpoint: GuestEndpoint, budget: Budget): Promise<Result<GuestConnection>>
  scanGuest(record: WindowsInitiatorDeploymentRecord, host: string, port: number, budget: Budget): Promise<Result<string>>
  probe(request: Readonly<{ platform: string; arch?: string }>): Promise<Result<WindowsInitiatorProbeSpec>>
  deploy(request: Readonly<{ selectionId: Id; selection: WindowsInitiatorSelectionSpec; version: number }>): Promise<Result<WindowsInitiatorDeploymentSpec>>
  prove(request: Readonly<{
    selectionId: Id
    selection: WindowsInitiatorSelectionSpec
    deployment: WindowsInitiatorDeploymentSpec
    phase: 'prepare' | 'confirm'
  }>): Promise<Result<WindowsInitiatorProofSpec>>
  record(request: Readonly<{
    selectionId: Id
    selection: WindowsInitiatorSelectionSpec
    deployment: WindowsInitiatorDeploymentSpec
    proof: WindowsInitiatorProofSpec
  }>): Promise<Result<Readonly<{ recorded: true }>>>
}>

type TrustedWslRow = Readonly<{
  node?: string
  ssh?: string
  npmCli?: string
  user?: string
  bridge?: Readonly<{ id: string; treeSha256: string }>
}>

export type WindowsInitiatorPortsOptions = Readonly<{
  platform?: string
  systemRoot?: string
  /** Explicit Host-pinned Helper artifact; absent -> resolve the Host package. */
  helper?: Readonly<{ path: string; sha256: Hash; protocol?: 3 }>
  hostAnchor?: string
  expectedRelease?: string
  supportedReleases?: readonly string[]
  /** Additional verifier assertion; never bypasses the real runtime probe. */
  verifyWslDeployment?: (distribution: string) => Promise<Result<Readonly<{
    distribution: string; version: 2; id: string; treeSha256: Hash; nodeSha256: Hash; sshSha256: Hash
  }>>>
  deploymentStore?: WindowsInitiatorDeploymentStore
  runtimeRoot?: string
  wslRuntimePaths?: Readonly<Record<string, TrustedWslRow>>
  now?: () => number
  timeoutMs?: number
  runCommand?: (
    file: string,
    args: readonly string[],
    timeoutMs: number,
    input?: string,
  ) => Promise<Result<Readonly<{ stdout: string; stderr: string; exitCode: number | null }>>>
}>

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024
const MAX_COMMAND_OUTPUT = 1024 * 1024
const DEFAULT_WSL_NODE = '/usr/bin/node'
const DEFAULT_WSL_SSH = '/usr/bin/ssh'
const DEFAULT_WSL_NPM_CLI = '/usr/share/nodejs/npm/bin/npm-cli.js'
const WSL_SYSTEM_DISTRIBUTION = /^(?:docker-desktop(?:-data)?|rancher-desktop(?:-data)?|podman-machine(?:-.*)?)$/iu
const DISTRIBUTION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/** Only Host configuration and a checked journal record may supply these fields. */
export function effectiveGuestRuntime(row?: TrustedWslRow, saved?: Readonly<Record<string, string>>) {
  if (row !== undefined && (!row || typeof row !== 'object' || Array.isArray(row)
    || (row.node !== undefined && !linuxPath(row.node)) || (row.ssh !== undefined && !linuxPath(row.ssh)))) {
    throw new Error('invalid trusted guest paths')
  }
  const node = row?.node ?? (saved?.node ? decodeURIComponent(saved.node) : DEFAULT_WSL_NODE)
  const ssh = row?.ssh ?? (saved?.ssh ? decodeURIComponent(saved.ssh) : DEFAULT_WSL_SSH)
  const bridge = row?.bridge !== undefined ? row.bridge : saved && { id: saved.generation, treeSha256: saved.tree }
  if (!linuxPath(node) || !linuxPath(ssh) || (bridge !== undefined && (!bridge
    || Object.keys(bridge).sort().join(' ') !== 'id treeSha256'
    || typeof bridge.id !== 'string' || !/^[0-9a-f]{32}$/u.test(bridge.id)
    || typeof bridge.treeSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(bridge.treeSha256)))) {
    throw new Error('invalid trusted guest runtime')
  }
  return { node, ssh, bridge }
}

function guestDeploymentId(selectionId: Id, treeDigest: Hash): Id {
  return ('wsl-' + sha256Text(selectionId + '|' + treeDigest).slice(0, 32)) as Id
}

function sha256Text(value: string): Hash {
  return createHash('sha256').update(value).digest('hex') as Hash
}

function sha256Json(value: unknown): Hash {
  return sha256Text(JSON.stringify(value))
}

function controlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function linuxPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false
  if (!value.startsWith('/') || value.includes('\\') || value.includes('\0') || controlCharacter(value)) return false
  if (value === '/') return true
  return value.split('/').slice(1).every(part => part !== '' && part !== '.' && part !== '..')
}

function isDistribution(value: string): boolean {
  return DISTRIBUTION_NAME.test(value) && !WSL_SYSTEM_DISTRIBUTION.test(value)
}

function fixedClock(): number {
  return Date.now()
}

function hashInstalledFile(path: string): Result<Hash> {
  let fd: number | undefined
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > MAX_ARTIFACT_BYTES) {
      return fail('proof-failed', 'an installed Windows initiator artifact is missing or out of bounds')
    }
    fd = openSync(path, fsConstants.O_RDONLY | NO_FOLLOW)
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      return fail('proof-failed', 'an installed Windows initiator artifact changed while it was opened')
    }
    const hasher = createHash('sha256')
    const buffer = Buffer.alloc(256 * 1024)
    let offset = 0
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, offset)
      if (read <= 0) break
      hasher.update(buffer.subarray(0, read))
      offset += read
    }
    const live = lstatSync(path)
    if (live.isSymbolicLink() || !live.isFile() || live.dev !== info.dev || live.ino !== info.ino || live.size !== info.size) {
      return fail('proof-failed', 'an installed Windows initiator artifact changed while it was read')
    }
    return ok(hasher.digest('hex') as Hash)
  } catch {
    return fail('proof-failed', 'an installed Windows initiator artifact could not be read')
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
  }
}

function runFile(
  file: string,
  args: readonly string[],
  timeoutMs: number,
  input?: string,
): Promise<Result<Readonly<{ stdout: string; stderr: string; exitCode: number | null }>>> {
  return new Promise(resolvePromise => {
    let settled = false
    const finish = (result: Result<Readonly<{ stdout: string; stderr: string; exitCode: number | null }>>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, [...args], { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true })
    } catch {
      resolvePromise(fail('connection-failed', 'the Windows initiator command could not start'))
      return
    }
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already exited */ }
      finish(fail('connection-failed', 'the Windows initiator command timed out'))
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_COMMAND_OUTPUT) {
        try { child.kill() } catch { /* already exited */ }
        finish(fail('connection-failed', 'the Windows initiator command output exceeded its limit'))
        return
      }
      stdout.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes <= MAX_COMMAND_OUTPUT) stderr.push(chunk)
    })
    child.once('error', () => finish(fail('connection-failed', 'the Windows initiator command could not start')))
    child.once('close', code => {
      finish(ok({
        stdout: Buffer.concat(stdout).toString(args[0] === '--list' && stdout.some(chunk => chunk.includes(0)) ? 'utf16le' : 'utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        exitCode: code,
      }))
    })
    try {
      child.stdin?.on('error', () => { /* exit reports the command failure */ })
      child.stdin?.end(input ?? undefined)
    } catch {
      finish(fail('connection-failed', 'the Windows initiator command input could not be written'))
    }
  })
}

function validSystemRoot(value: string): boolean {
  if (value.length === 0 || value.length > 260 || value.includes('\0') || controlCharacter(value)) return false
  if (!/^[A-Za-z]:[\\/]/u.test(value)) return false
  const rest = value.slice(3).split(/[\\/]/u)
  return rest.every(part => part !== '.' && part !== '..')
}

function pluginRuntimeRoot(): string | undefined {
  const candidates: string[] = []
  try {
    const require = createRequire(import.meta.url)
    candidates.push(dirname(require.resolve('@dsh-electron/dsh-plugin-multi-root-workspace/package.json')))
  } catch { /* literal workspace package is not installed under node_modules */ }
  try {
    candidates.push(resolve(dirname(fileURLToPath(import.meta.url)), '../../../..'))
  } catch { /* fall through */ }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'runtime', 'wsl-bridge', 'bootstrap.cjs'))) return candidate
  }
  return undefined
}

const WSL_RUNTIME_SCRIPT = [
  "const { realpathSync, statfsSync, openSync, readSync, fstatSync, closeSync } = require('node:fs')",
  "const { createHash } = require('node:crypto')",
  "const { userInfo, release } = require('node:os')",
  "const { spawnSync } = require('node:child_process')",
  "const hash = (file) => { const st = statSync(file); if (!st.isFile() || st.size > 512*1024*1024) process.exit(2); const fd = openSync(file, 'r'); const h = createHash('sha256'); const buf = Buffer.alloc(256*1024); try { for (;;) { const n = readSync(fd, buf, 0, buf.length, null); if (n <= 0) break; h.update(buf.subarray(0, n)) } } finally { closeSync(fd) } return h.digest('hex') }",
  "const { statSync } = require('node:fs')",
  "const node = realpathSync(process.execPath), ssh = realpathSync(process.argv[1]), user = userInfo(), home = realpathSync(user.homedir)",
  "if (![node, ssh, home].every(path => statfsSync(path).type === 0xef53)) process.exit(2)",
  "const sshVersion = (() => { const r = spawnSync(ssh, ['-V'], { encoding: 'utf8', timeout: 3000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'] }); if (r.status !== 0) process.exit(2); return (r.stderr || r.stdout).trim() })()",
  "process.stdout.write(JSON.stringify({ platform: process.platform, arch: process.arch, distro: process.env.WSL_DISTRO_NAME, uid: user.uid, user: user.username, home, node, nodeVersion: process.version, nodeSha256: hash(node), ssh, sshVersion, sshSha256: hash(ssh), kernel: release() }))",
].join('; ')

// Mirrors the installer's strict tree digest over an immutable generation.
const WSL_TREE_HASH_SOURCE = [
  "const fs = require('node:fs')",
  "const path = require('node:path')",
  "const { createHash } = require('node:crypto')",
  "const root = process.argv[1]",
  "const inside = (r, c) => { const rel = path.relative(r, c); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) }",
  "const hashFile = (file, st) => { const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); const h = createHash('sha256'); const b = Buffer.alloc(Math.min(1024*1024, Math.max(1, st.size))); try { let off = 0; while (off < st.size) { const n = fs.readSync(fd, b, 0, Math.min(b.length, st.size - off), off); if (n <= 0) throw new Error('short'); h.update(b.subarray(0, n)); off += n } } finally { fs.closeSync(fd) } return h.digest('hex') }",
  "const records = []",
  "const visit = (absolute, relative) => { const st = fs.lstatSync(absolute); const mode = st.mode & 0o7777; if (st.isDirectory()) { records.push({ p: relative, t: 'd', m: mode }); for (const name of fs.readdirSync(absolute).sort()) visit(path.join(absolute, name), relative === '' ? name : relative + '/' + name); return } if (st.isFile()) { if (st.nlink !== 1) throw new Error('link'); records.push({ p: relative, t: 'f', m: mode, s: st.size, h: hashFile(absolute, st) }); return } if (st.isSymbolicLink()) { const target = fs.readlinkSync(absolute); if (path.isAbsolute(target) || target.includes(String.fromCharCode(0))) throw new Error('link'); const lexical = path.normalize(path.join(path.dirname(absolute), target)); if (!inside(root, lexical)) throw new Error('escape'); records.push({ p: relative, t: 'l', m: mode, target }); return } throw new Error('type') }",
  "visit(root, '')",
  "records.sort((a, b) => a.p < b.p ? -1 : a.p > b.p ? 1 : 0)",
  "const h = createHash('sha256'); for (const record of records) h.update(JSON.stringify(record)).update(String.fromCharCode(10)); process.stdout.write(JSON.stringify({ treeSha256: h.digest('hex') }))",
].join('; ')

function linuxFactsOf(stdout: string): Result<WindowsInitiatorRuntimeFacts> {
  let parsed: unknown
  try { parsed = JSON.parse(stdout.trim()) } catch { parsed = undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return fail('proof-failed', 'the WSL runtime probe returned an unreadable answer')
  }
  const value = parsed as Record<string, unknown>
  const hash = (entry: unknown): entry is Hash => typeof entry === 'string' && /^[0-9a-f]{64}$/u.test(entry)
  if (value.platform !== 'linux'
    || (value.arch !== 'x64' && value.arch !== 'arm64')
    || typeof value.distro !== 'string' || typeof value.user !== 'string' || value.user.length === 0
    || typeof value.uid !== 'number' || !Number.isInteger(value.uid) || value.uid < 0
    || !linuxPath(value.home) || !linuxPath(value.node) || !linuxPath(value.ssh)
    || typeof value.nodeVersion !== 'string' || !/^v[0-9]+\.[0-9]+\.[0-9]+$/u.test(value.nodeVersion)
    || !hash(value.nodeSha256) || !hash(value.sshSha256)
    || typeof value.sshVersion !== 'string' || !/^OpenSSH_[0-9][^\r\n]{0,255}$/u.test(value.sshVersion)
    || typeof value.kernel !== 'string' || value.kernel.length > 256) {
    return fail('proof-failed', 'the WSL runtime facts are invalid')
  }
  const supportsNode = (() => {
    const match = /^v([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/u.exec(value.nodeVersion)
    if (match === null) return false
    const major = Number(match[1])
    const minor = Number(match[2])
    const patch = Number(match[3])
    return (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
      || major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
  })()
  if (!supportsNode) return fail('proof-failed', 'the selected WSL runtime Node version is unsupported')
  if (!/-microsoft-standard-WSL2$/iu.test(value.kernel)) {
    return fail('proof-failed', 'the selected WSL distribution does not provide a WSL2 kernel')
  }
  return ok({
    distribution: value.distro,
    user: value.user,
    arch: value.arch,
    uid: value.uid,
    home: value.home,
    node: value.node,
    nodeVersion: value.nodeVersion,
    nodeSha256: value.nodeSha256,
    ssh: value.ssh,
    sshVersion: value.sshVersion,
    sshSha256: value.sshSha256,
  })
}

function pinsOfSelection(selection: WindowsInitiatorSelectionSpec, pins: readonly string[]): Result<Readonly<Record<string, string>>> {
  if (pins.length === 0 || pins.length > 64) return fail('proof-failed', 'the deployment pins are missing')
  const map: Record<string, string> = {}
  for (const pin of pins) {
    const separator = pin.indexOf('=')
    if (separator <= 0 || separator === pin.length - 1 || /\s/u.test(pin) || pin.length > 512) {
      return fail('proof-failed', 'a deployment pin is malformed')
    }
    const key = pin.slice(0, separator)
    if (Object.hasOwn(map, key)) return fail('proof-failed', 'the deployment pins contain a duplicate key')
    map[key] = pin.slice(separator + 1)
  }
  if (selection.kind === 'windows-openssh') {
    if (map['kind'] !== 'windows-openssh' || map['helper-protocol'] !== '3') {
      return fail('proof-failed', 'the Windows OpenSSH deployment pins do not match the selection')
    }
  } else {
    if (map['kind'] !== 'wsl-bridge' || map['distribution'] !== selection.distribution) {
      return fail('proof-failed', 'the WSL Bridge deployment pins do not match the selection')
    }
    if (selection.user !== undefined && map['user'] !== selection.user) {
      return fail('proof-failed', 'the WSL Bridge deployment identity does not match the selection')
    }
  }
  return ok(map)
}

function expectedDeploymentEvidence(input: Readonly<{
  selectionId: Id
  selection: WindowsInitiatorSelectionSpec
  deploymentId: Id
  pins: readonly string[]
  treeDigest: Hash
}>): Hash {
  return sha256Json({
    selectionId: input.selectionId,
    selection: input.selection.kind === 'wsl-bridge'
      ? { kind: input.selection.kind, distribution: input.selection.distribution, user: input.selection.user ?? null }
      : { kind: input.selection.kind },
    deploymentId: input.deploymentId,
    pins: [...input.pins],
    treeDigest: input.treeDigest,
  })
}

function expectedProofDigest(input: Readonly<{
  selectionId: Id
  selection: WindowsInitiatorSelectionSpec
  deploymentId: Id
  evidenceDigest: Hash
  treeDigest: Hash
  pins: readonly string[]
  phase: 'prepare' | 'confirm'
}>): Hash {
  return sha256Json({
    selectionId: input.selectionId,
    selection: input.selection.kind === 'wsl-bridge'
      ? { kind: input.selection.kind, distribution: input.selection.distribution, user: input.selection.user ?? null }
      : { kind: input.selection.kind },
    deploymentId: input.deploymentId,
    evidenceDigest: input.evidenceDigest,
    treeDigest: input.treeDigest,
    pins: [...input.pins],
    phase: input.phase,
  })
}

function validateDeploymentSpec(
  selectionId: Id,
  selection: WindowsInitiatorSelectionSpec,
  deployment: WindowsInitiatorDeploymentSpec,
): Result<WindowsInitiatorDeploymentSpec & Readonly<{ treeDigest: Hash; evidenceDigest: Hash }>> {
  if (deployment.selectionId !== selectionId) return fail('proof-failed', 'the deployment belongs to another selection')
  if (typeof deployment.deploymentId !== 'string' || deployment.deploymentId.length === 0 || deployment.deploymentId.length > 128) {
    return fail('proof-failed', 'the deployment identifier is malformed')
  }
  if (!Array.isArray(deployment.pins) || deployment.pins.length === 0 || deployment.pins.length > 64) {
    return fail('proof-failed', 'the deployment pins are missing')
  }
  const pins: string[] = []
  for (const pin of deployment.pins) {
    if (typeof pin !== 'string' || pin.length === 0 || pin.length > 512 || /\s/u.test(pin)) {
      return fail('proof-failed', 'a deployment pin is malformed')
    }
    pins.push(pin)
  }
  const parsed = pinsOfSelection(selection, pins)
  if (!parsed.ok) return parsed
  const treeDigest = sha256Text(pins.join('|')) as Hash
  if (deployment.treeDigest !== treeDigest) return fail('proof-failed', 'the deployment tree digest does not match the pins')
  const evidenceDigest = expectedDeploymentEvidence({ selectionId, selection, deploymentId: deployment.deploymentId as Id, pins, treeDigest })
  if (deployment.evidenceDigest !== evidenceDigest) return fail('proof-failed', 'the deployment evidence digest does not match')
  return ok({ ...deployment, selectionId, pins, treeDigest, evidenceDigest })
}

/** Create the production Windows probe/deploy/prove/record ports. */
export function createWindowsInitiatorPorts(options: WindowsInitiatorPortsOptions = {}): WindowsInitiatorPortsSpec {
  const timeoutMs = options.timeoutMs ?? 10_000
  const runner = options.runCommand ?? runFile
  const now = options.now ?? fixedClock
  const platformOf = (requested?: string): string => requested ?? options.platform ?? process.platform
  const systemRootResult = (): Result<string> => {
    const value = options.systemRoot ?? process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
    if (!validSystemRoot(value)) return fail('windows-initiator-unavailable', 'the Windows SystemRoot is invalid')
    return ok(value)
  }
  const system32 = (root: string): string => win32.join(root, 'System32')
  const wslExe = (): Result<string> => {
    const root = systemRootResult()
    if (!root.ok) return root
    return ok(win32.join(system32(root.value), 'wsl.exe'))
  }
  const openSshPaths = (): Result<readonly string[]> => {
    const root = systemRootResult()
    if (!root.ok) return root
    const base = win32.join(system32(root.value), 'OpenSSH')
    return ok([
      win32.join(base, 'ssh.exe'),
      win32.join(base, 'ssh-keygen.exe'),
      win32.join(base, 'ssh-keyscan.exe'),
    ])
  }

  const resolveHostArtifact = async (): Promise<Result<Readonly<{ helperPath: string; sha256: Hash }>>> => {
    if (options.helper !== undefined) {
      if (options.helper.protocol !== undefined && options.helper.protocol !== 3) {
        return fail('proof-failed', 'the Windows Helper protocol is not 3')
      }
      const hashed = hashInstalledFile(options.helper.path)
      if (!hashed.ok) return hashed
      if (hashed.value !== options.helper.sha256) return fail('proof-failed', 'the Windows Helper artifact changed')
      return ok({ helperPath: options.helper.path, sha256: hashed.value })
    }
    const resolved = await loadHostSshPackage({
      ...(options.hostAnchor === undefined ? {} : { hostAnchor: options.hostAnchor }),
      ...(options.expectedRelease === undefined ? {} : { expectedRelease: options.expectedRelease }),
      ...(options.supportedReleases === undefined ? {} : { supportedReleases: options.supportedReleases }),
    })
    if (!resolved.ok) return fail('proof-failed', 'the Host SSH Helper artifact is unavailable')
    if (resolved.value.protocol.SSH_PROTOCOL_VERSION !== 3) return fail('proof-failed', 'the Host SSH Helper protocol is not 3')
    return ok({ helperPath: resolved.value.helperPath, sha256: resolved.value.helperSha256 })
  }

  const measureWindowsOpenSsh = async (): Promise<Result<readonly string[]>> => {
    const root = systemRootResult()
    if (!root.ok) return fail('proof-failed', 'the Windows SystemRoot is invalid')
    const files = openSshPaths()
    if (!files.ok) return fail('proof-failed', 'the System32 OpenSSH command set is unavailable')
    const artifact = await resolveHostArtifact()
    if (!artifact.ok) return fail('proof-failed', 'the Host Helper artifact is unavailable')
    const pins: string[] = ['kind=windows-openssh', `helper=${artifact.value.sha256}`, 'helper-protocol=3']
    for (const file of files.value) {
      const digest = hashInstalledFile(file)
      if (!digest.ok) return fail('proof-failed', 'the fixed System32 OpenSSH command set is unavailable')
      pins.push(`openssh:${win32.basename(file).replace(/\.exe$/iu, '')}=${digest.value}`)
    }
    return ok(pins)
  }

  const enumerateDistributions = async (): Promise<Result<readonly string[]>> => {
    const executable = wslExe()
    if (!executable.ok) return executable
    if (!existsSync(executable.value) || !lstatSync(executable.value).isFile()) {
      return fail('windows-initiator-unavailable', 'wsl.exe is unavailable on this Windows host')
    }
    const listed = await runner(executable.value, ['--list', '--quiet'], timeoutMs)
    if (!listed.ok) return fail('windows-initiator-unavailable', 'the WSL distribution list could not be read')
    if (listed.value.exitCode !== 0) return fail('windows-initiator-unavailable', 'the WSL distribution list failed')
    const seen = new Set<string>()
    const names: string[] = []
    for (const raw of listed.value.stdout.replace(/\0/g, '').split(/\r?\n/u)) {
      const name = raw.trim()
      if (name === '' || seen.has(name)) continue
      if (!isDistribution(name)) continue
      seen.add(name)
      names.push(name)
    }
    return ok(names)
  }

  const probeFacts = async (distro: string, saved: Readonly<Record<string, string>> | undefined, phase: 'select' | 'verify'): Promise<Result<WindowsInitiatorRuntimeFacts>> => {
    if (!isDistribution(distro)) return fail('invalid-selection', 'the WSL distribution name is invalid')
    if (platformOf() !== 'win32') return fail('windows-initiator-unavailable', 'the WSL runtime probe requires a native Windows host')
    const executable = wslExe()
    if (!executable.ok) return fail('windows-initiator-unavailable', 'wsl.exe is unavailable')
    if (!existsSync(executable.value) || !lstatSync(executable.value).isFile()) {
      return fail('windows-initiator-unavailable', 'wsl.exe is unavailable')
    }
    const configured = options.wslRuntimePaths?.[distro]
    let runtime
    try { runtime = effectiveGuestRuntime(configured, saved) }
    catch { return fail('proof-failed', 'the trusted WSL runtime paths are invalid') }
    if (phase === 'verify' && saved && (runtime.bridge?.id !== saved.generation || runtime.bridge?.treeSha256 !== saved.tree)) {
      return fail('proof-failed', 'the configured Bridge differs from the confirmed deployment')
    }
    const { node, ssh } = runtime
    const installed = await enumerateDistributions()
    if (!installed.ok) return fail('windows-initiator-unavailable', 'the WSL distribution list could not be read')
    if (!installed.value.includes(distro)) return fail('windows-initiator-unavailable', 'the selected WSL distribution is unavailable')
    const result = await runner(executable.value, [
      '--distribution', distro,
      '--exec', '/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH',
      node, '-e', WSL_RUNTIME_SCRIPT, '--', ssh,
    ], Math.max(timeoutMs, 20_000))
    if (!result.ok) return fail('proof-failed', 'the selected WSL distribution could not run the runtime probe')
    if (result.value.exitCode !== 0) return fail('proof-failed', 'the WSL runtime probe process failed')
    const facts = linuxFactsOf(result.value.stdout)
    if (!facts.ok) return facts
    if (facts.value.distribution !== distro) return fail('proof-failed', 'the probed WSL distribution differs from the selection')
    if (configured?.user !== undefined && facts.value.user !== configured.user) {
      return fail('proof-failed', 'the WSL runtime identity differs from the trusted configuration')
    }
    return facts
  }

  const treeDigestOf = async (facts: WindowsInitiatorRuntimeFacts, generationId: string): Promise<Result<Hash>> => {
    if (!/^[0-9a-f]{32}$/u.test(generationId)) return fail('proof-failed', 'the Bridge generation identifier is invalid')
    const executable = wslExe()
    if (!executable.ok) return fail('windows-initiator-unavailable', 'wsl.exe is unavailable')
    const root = posix.join(facts.home, '.dsh-wsl-bridge', generationId)
    const result = await runner(executable.value, [
      '--distribution', facts.distribution,
      '--exec', '/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH',
      facts.node, '-e', WSL_TREE_HASH_SOURCE, '--', root,
    ], Math.max(timeoutMs, 30_000))
    if (!result.ok || result.value.exitCode !== 0) return fail('proof-failed', 'the installed WSL Bridge tree could not be verified')
    let parsed: unknown
    try { parsed = JSON.parse(result.value.stdout.trim()) } catch { parsed = undefined }
    if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { treeSha256?: unknown }).treeSha256 !== 'string'
      || !/^[0-9a-f]{64}$/u.test((parsed as { treeSha256: string }).treeSha256)) {
      return fail('proof-failed', 'the WSL Bridge tree verifier returned invalid evidence')
    }
    return ok((parsed as { treeSha256: string }).treeSha256 as Hash)
  }

  const runtimeRoot = (): Result<string> => {
    const root = options.runtimeRoot ?? pluginRuntimeRoot()
    if (root === undefined || !isAbsolute(root)) return fail('windows-initiator-unavailable', 'the packaged WSL Bridge runtime is unavailable')
    for (const part of ['runtime/wsl-bridge/bootstrap.cjs', 'runtime/wsl-bridge/package.json', 'runtime/wsl-bridge/package-lock.json', 'lib/wsl-bridge.js']) {
      if (!existsSync(join(root, part))) return fail('windows-initiator-unavailable', 'the packaged WSL Bridge runtime file is unavailable')
    }
    return ok(root)
  }

  const installBridgeGeneration = async (
    facts: WindowsInitiatorRuntimeFacts,
    distribution: string,
    npmCli: string,
  ): Promise<Result<Readonly<{ id: string; treeSha256: Hash }>>> => {
    const root = runtimeRoot()
    if (!root.ok) return fail('windows-initiator-unavailable', 'the packaged WSL Bridge runtime is unavailable')
    const executable = wslExe()
    if (!executable.ok) return fail('windows-initiator-unavailable', 'wsl.exe is unavailable')
    let bootstrapSource: string
    let packageJson: string
    let lockfile: string
    let entry: string
    try {
      bootstrapSource = readFileSync(join(root.value, 'runtime', 'wsl-bridge', 'bootstrap.cjs'), 'utf8')
      packageJson = readFileSync(join(root.value, 'runtime', 'wsl-bridge', 'package.json'), 'utf8')
      lockfile = readFileSync(join(root.value, 'runtime', 'wsl-bridge', 'package-lock.json'), 'utf8')
      entry = readFileSync(join(root.value, 'lib', 'wsl-bridge.js'), 'utf8')
    } catch {
      return fail('windows-initiator-unavailable', 'the packaged WSL Bridge runtime could not be read')
    }
    const id = randomBytes(16).toString('hex')
    const payload = {
      id,
      distribution: facts.distribution,
      user: facts.user,
      arch: facts.arch,
      uid: facts.uid,
      home: facts.home,
      node: facts.node,
      version: facts.nodeVersion,
      ssh: facts.ssh,
      npmCli,
    }
    const envelope = JSON.stringify({ entry, packageJson, lockfile })
    if (Buffer.byteLength(envelope, 'utf8') > 8 * 1024 * 1024) {
      return fail('windows-initiator-unavailable', 'the packaged WSL Bridge runtime is too large')
    }
    const installed = await runner(executable.value, [
      '--distribution', distribution,
      '--exec', '/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH',
      facts.node, '-e', bootstrapSource, '--', 'install', JSON.stringify(payload),
    ], Math.max(timeoutMs, 5 * 60_000), envelope)
    if (!installed.ok) return fail('deployment-failed', 'the WSL Bridge installation failed')
    if (installed.value.exitCode !== 0) return fail('deployment-failed', 'the WSL Bridge installation failed')
    let receipt: unknown
    try { receipt = JSON.parse(installed.value.stdout.trim()) } catch { receipt = undefined }
    if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) {
      return fail('deployment-failed', 'the WSL Bridge installer receipt is malformed')
    }
    const parsed = receipt as Record<string, unknown>
    if (parsed.id !== id || typeof parsed.treeSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(parsed.treeSha256)) {
      return fail('deployment-failed', 'the WSL Bridge installer receipt does not match the requested generation')
    }
    return ok({ id, treeSha256: parsed.treeSha256 as Hash })
  }

  const deployWsl = async (
    selectionId: Id,
    selection: Extract<WindowsInitiatorSelectionSpec, { kind: 'wsl-bridge' }>,
  ): Promise<Result<WindowsInitiatorDeploymentSpec>> => {
    if (!isDistribution(selection.distribution)) return fail('invalid-selection', 'the WSL distribution name is invalid')
    const journal = await options.deploymentStore?.load()
    if (journal && !journal.ok) return fail('deployment-failed', 'the deployment journal is unavailable')
    const previous = journal?.value.records.findLast(entry => entry.selection.kind === 'wsl-bridge'
      && entry.selection.distribution === selection.distribution)
    let saved: Readonly<Record<string, string>> | undefined
    if (previous) {
      const checked = validateDeploymentSpec(previous.selectionId, previous.selection, previous)
      const parsed = pinsOfSelection(previous.selection, previous.pins)
      if (!checked.ok || !parsed.ok || expectedProofDigest({ ...previous, phase: 'confirm' }) !== previous.proofDigest) {
        return fail('proof-failed', 'the previous guest record is invalid')
      }
      saved = parsed.value
    }
    const configured = options.wslRuntimePaths?.[selection.distribution]
    let runtime
    try { runtime = effectiveGuestRuntime(configured, saved) }
    catch { return fail('proof-failed', 'the selected guest runtime is invalid') }
    const facts = await probeFacts(selection.distribution, saved, 'select')
    if (!facts.ok) return fail('deployment-failed', facts.error.code === 'invalid-selection' ? 'invalid-selection' : 'deployment-failed')
    if (selection.user !== undefined && selection.user !== facts.value.user) {
      return fail('deployment-failed', 'the selected WSL user does not match the probed identity')
    }
    const npmCli = configured?.npmCli ?? DEFAULT_WSL_NPM_CLI
    if (!linuxPath(npmCli)) return fail('deployment-failed', 'the trusted WSL npm CLI path is invalid')
    const installed = runtime.bridge
      ? ok(runtime.bridge)
      : await installBridgeGeneration(facts.value, selection.distribution, npmCli)
    if (!installed.ok) return fail('deployment-failed', 'the WSL Bridge installation failed')
    const pins = [
      'kind=wsl-bridge',
      `distribution=${selection.distribution}`,
      `user=${facts.value.user}`,
      `generation=${installed.value.id}`,
      `tree=${installed.value.treeSha256}`,
      `node=${encodeURIComponent(facts.value.node)}`,
      `ssh=${encodeURIComponent(facts.value.ssh)}`,
      `node-sha256=${facts.value.nodeSha256}`,
      `ssh-sha256=${facts.value.sshSha256}`,
      `node-version=${facts.value.nodeVersion}`,
      `ssh-version=${encodeURIComponent(facts.value.sshVersion)}`,
      `runtime=${sha256Json(facts.value)}`,
    ]
    const treeDigest = sha256Text(pins.join('|')) as Hash
    const deploymentId = guestDeploymentId(selectionId, treeDigest)
    const evidenceDigest = expectedDeploymentEvidence({ selectionId, selection, deploymentId, pins, treeDigest })
    if (options.verifyWslDeployment !== undefined) {
      const extra = await options.verifyWslDeployment(selection.distribution).catch(() => fail('proof-failed', 'the external WSL verification failed'))
      if (!extra.ok) return fail('proof-failed', 'the WSL Bridge deployment could not be verified')
      const value = extra.value
      if (value.distribution !== selection.distribution || value.version !== 2 || value.id !== installed.value.id
        || value.treeSha256 !== installed.value.treeSha256 || value.nodeSha256 !== facts.value.nodeSha256
        || value.sshSha256 !== facts.value.sshSha256) {
        return fail('proof-failed', 'the external WSL verification differs from the live evidence')
      }
    }
    return ok({ selectionId, deploymentId, pins, treeDigest, evidenceDigest })
  }

  const connect = async (
    facts: WindowsInitiatorRuntimeFacts, generation: string, tree: string, budget: Budget, endpoint?: GuestEndpoint,
  ) => {
    const root = runtimeRoot()
    const exe = wslExe()
    check(root.ok && exe.ok && platformOf() === 'win32')
    const bootstrap = readFileSync(join(root.value, 'runtime', 'wsl-bridge', 'bootstrap.cjs'), 'utf8')
    const payload = {
      id: generation, treeSha256: tree, distribution: facts.distribution, user: facts.user,
      arch: facts.arch, uid: facts.uid, home: facts.home, node: facts.node, version: facts.nodeVersion, ssh: facts.ssh,
    }
    const channel = await launchGuest(exe.value, [
      '--distribution', facts.distribution, '--exec', '/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH',
      facts.node, '-e', bootstrap, '--', 'launch', JSON.stringify(payload),
    ], options, budget)
    try {
      const digest = await bindGuest(channel, { distribution: facts.distribution, user: facts.user }, budget, endpoint)
      return { channel, digest }
    } catch (error) { channel.close(); throw error }
  }

  const openRecorded = async (record: WindowsInitiatorDeploymentRecord, budget: Budget, endpoint?: GuestEndpoint) => {
    const { selectionId, selection } = record
    check(selection.kind === 'wsl-bridge' && options.deploymentStore)
    const journal = await options.deploymentStore.load()
    check(journal.ok && journal.value.records.some(saved => saved.selectionId === selectionId && saved.proofDigest === record.proofDigest))
    const checked = validateDeploymentSpec(selectionId, selection, record)
    check(checked.ok && expectedProofDigest({ ...record, phase: 'confirm' }) === record.proofDigest)
    const pins = pinsOfSelection(selection, checked.value.pins)
    check(pins.ok)
    const facts = await probeFacts(selection.distribution, pins.value, 'verify')
    check(facts.ok && pins.value.runtime === sha256Json(facts.value))
    const { generation, tree } = pins.value
    check(generation && tree && /^[0-9a-f]{32}$/u.test(generation) && /^[0-9a-f]{64}$/u.test(tree)
      && record.deploymentId === guestDeploymentId(selectionId, record.treeDigest) && pins.value.user === facts.value.user)
    // The bootstrap checks the private tree and all runtime facts in the actual launch process.
    return connect(facts.value, generation, tree, budget, endpoint)
  }

  const proveInternal = async (
    selectionId: Id,
    selection: WindowsInitiatorSelectionSpec,
    deployment: WindowsInitiatorDeploymentSpec,
    phase: 'prepare' | 'confirm',
  ): Promise<Result<WindowsInitiatorProofSpec>> => {
    const checked = validateDeploymentSpec(selectionId, selection, deployment)
    if (!checked.ok) return checked
    const pins = checked.value.pins
    let expectedKindPins: readonly string[]
    if (selection.kind === 'windows-openssh') {
      const measured = await measureWindowsOpenSsh()
      if (!measured.ok) return fail('proof-failed', 'the Windows OpenSSH artifacts could not be verified')
      expectedKindPins = measured.value
      const expectedDeploymentId = `win-${sha256Text(`${selectionId}|${checked.value.treeDigest}`).slice(0, 32)}` as Id
      if (checked.value.deploymentId !== expectedDeploymentId) {
        return fail('proof-failed', 'the deployment identifier does not match the measured artifacts')
      }
    } else {
      if (!isDistribution(selection.distribution)) return fail('invalid-selection', 'the WSL distribution name is invalid')
      const parsed = pinsOfSelection(selection, pins)
      if (!parsed.ok) return parsed
      const generation = parsed.value['generation']
      const tree = parsed.value['tree']
      if (generation === undefined || tree === undefined || !/^[0-9a-f]{32}$/u.test(generation) || !/^[0-9a-f]{64}$/u.test(tree)) {
        return fail('proof-failed', 'the WSL Bridge pins are incomplete')
      }
      const facts = await probeFacts(selection.distribution, parsed.value, 'verify')
      if (!facts.ok) return fail('proof-failed', 'the WSL runtime could not be verified')
      if (selection.user !== undefined && selection.user !== facts.value.user) {
        return fail('proof-failed', 'the WSL runtime identity does not match the selection')
      }
      if (parsed.value['user'] !== facts.value.user
        || parsed.value['node-sha256'] !== facts.value.nodeSha256
        || parsed.value['ssh-sha256'] !== facts.value.sshSha256
        || parsed.value['node-version'] !== facts.value.nodeVersion
        || parsed.value['ssh-version'] !== encodeURIComponent(facts.value.sshVersion)
        || parsed.value['runtime'] !== sha256Json(facts.value)
        || checked.value.deploymentId !== guestDeploymentId(selectionId, checked.value.treeDigest)) {
        return fail('proof-failed', 'the installed WSL runtime facts differ from the deployment')
      }
      const liveTree = await treeDigestOf(facts.value, generation)
      if (!liveTree.ok || liveTree.value !== tree) {
        return fail('proof-failed', 'the installed WSL Bridge tree differs from the recorded deployment')
      }
      try {
        const budget = { signal: AbortSignal.timeout(30000), deadlineMonoMs: performance.now() + 30000 }
        const { channel } = await connect(facts.value, generation, tree, budget)
        channel.close()
      } catch { return fail('proof-failed', 'the installed Bridge did not acknowledge its manifest') }
      expectedKindPins = []
      if (options.verifyWslDeployment !== undefined) {
        const extra = await options.verifyWslDeployment(selection.distribution).catch(() => fail('proof-failed', 'the external WSL verification failed'))
        if (!extra.ok || extra.value.distribution !== selection.distribution || extra.value.version !== 2
          || extra.value.id !== generation || extra.value.treeSha256 !== tree
          || extra.value.nodeSha256 !== facts.value.nodeSha256 || extra.value.sshSha256 !== facts.value.sshSha256) {
          return fail('proof-failed', 'the external WSL verification differs from the live evidence')
        }
      }
    }
    if (expectedKindPins.length > 0 && (expectedKindPins.length !== pins.length
      || expectedKindPins.some((pin, index) => pin !== pins[index]))) {
      return fail('proof-failed', 'the installed Windows initiator artifacts changed')
    }
    const proofDigest = expectedProofDigest({
      selectionId,
      selection,
      deploymentId: checked.value.deploymentId,
      evidenceDigest: checked.value.evidenceDigest,
      treeDigest: checked.value.treeDigest,
      pins,
      phase,
    })
    return ok({
      selectionId,
      proofDigest,
      proven: true,
      deploymentId: checked.value.deploymentId,
      evidenceDigest: checked.value.evidenceDigest,
      treeDigest: checked.value.treeDigest,
      phase,
    })
  }

  return {
    async openGuest(record, endpoint, budget) {
      let channel: GuestChannel | undefined
      try {
        const binding = await openRecorded(record, budget, endpoint)
        channel = binding.channel
        const session = await guestFiles(channel, endpoint, binding.digest, budget)
        const helper = endpoint.helper ? await guestHelper(channel, endpoint, binding.digest, budget) : undefined
        return ok({ session, ...(helper ? { helper } : {}) })
      } catch {
        channel?.close()
        return fail('endpoint-withheld', 'the guest transport could not be verified')
      }
    },
    async scanGuest(record, host, port, budget) {
      let channel: GuestChannel | undefined
      try {
        check(validateHostTarget(host, port).ok)
        channel = (await openRecorded(record, budget)).channel
        return ok(await scanGuest(channel, host, port, budget))
      } catch { return fail('host-key-scan-failed', 'the verified guest scan failed') }
      finally { channel?.close() }
    },
    async probe(request) {
      if (platformOf(request.platform) !== 'win32') {
        return ok({ windowsOpenssh: false, wsl: false, trusted: [] })
      }
      const root = systemRootResult()
      if (!root.ok) return root
      const files = openSshPaths()
      const opensshFiles = files.ok && files.value.every(path => existsSync(path) && lstatSync(path).isFile())
      const artifact = await resolveHostArtifact()
      const helperReady = artifact.ok && existsSync(artifact.value.helperPath)
      const windowsOpenssh = opensshFiles && helperReady
      const installed = await enumerateDistributions()
      const distros = installed.ok ? installed.value : []
      const trusted: WindowsInitiatorSelectionSpec[] = []
      if (windowsOpenssh) trusted.push({ kind: 'windows-openssh' })
      for (const distribution of distros) trusted.push({ kind: 'wsl-bridge', distribution })
      return ok({ windowsOpenssh, wsl: distros.length > 0, trusted })
    },
    async deploy(request) {
      if (platformOf() !== 'win32') return fail('windows-initiator-unavailable', 'the Windows initiator is unavailable on this platform')
      if (typeof request.selectionId !== 'string' || request.selectionId.length === 0) {
        return fail('invalid-selection', 'the selection id is required')
      }
      if (!Number.isInteger(request.version) || request.version < 0) {
        return fail('invalid-selection', 'the selection version is invalid')
      }
      if (request.selection.kind === 'windows-openssh') {
        const measured = await measureWindowsOpenSsh()
        if (!measured.ok) return fail('deployment-failed', 'the Windows OpenSSH deployment could not be prepared')
        const pins = measured.value
        const treeDigest = sha256Text(pins.join('|')) as Hash
        const deploymentId = `win-${sha256Text(`${request.selectionId}|${treeDigest}`).slice(0, 32)}` as Id
        const evidenceDigest = expectedDeploymentEvidence({ selectionId: request.selectionId, selection: request.selection, deploymentId, pins, treeDigest })
        return ok({ selectionId: request.selectionId, deploymentId, pins, treeDigest, evidenceDigest })
      }
      const deployed = await deployWsl(request.selectionId, request.selection)
      return deployed.ok ? deployed : fail('deployment-failed', 'the WSL Bridge deployment could not be prepared')
    },
    async prove(request) {
      if (platformOf() !== 'win32') return fail('windows-initiator-unavailable', 'the Windows initiator is unavailable on this platform')
      if (request.deployment.selectionId !== request.selectionId) return fail('proof-failed', 'the deployment belongs to another selection')
      return await proveInternal(request.selectionId, request.selection, request.deployment, request.phase)
    },
    async record(request) {
      if (platformOf() !== 'win32') return fail('windows-initiator-unavailable', 'the Windows initiator is unavailable on this platform')
      const store = options.deploymentStore
      if (store === undefined) return fail('deployment-failed', 'no protected Windows initiator deployment store is configured')
      const checked = validateDeploymentSpec(request.selectionId, request.selection, request.deployment)
      if (!checked.ok) return checked
      const proof = request.proof
      if (proof.selectionId !== request.selectionId || proof.proven !== true
        || typeof proof.proofDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(proof.proofDigest)
        || proof.deploymentId !== checked.value.deploymentId
        || proof.evidenceDigest !== checked.value.evidenceDigest
        || proof.treeDigest !== checked.value.treeDigest
        || proof.phase !== 'confirm') {
        return fail('proof-failed', 'the initiator proof does not match the deployment')
      }
      const expectedDigest = expectedProofDigest({
        selectionId: request.selectionId,
        selection: request.selection,
        deploymentId: checked.value.deploymentId,
        evidenceDigest: checked.value.evidenceDigest,
        treeDigest: checked.value.treeDigest,
        pins: checked.value.pins,
        phase: 'confirm',
      })
      if (proof.proofDigest !== expectedDigest) return fail('proof-failed', 'the initiator proof digest is invalid')
      const live = await proveInternal(request.selectionId, request.selection, checked.value, 'confirm')
      if (!live.ok || live.value.proofDigest !== proof.proofDigest) {
        return fail('proof-failed', 'the initiator proof no longer matches live artifacts')
      }
      const loaded = await store.load()
      if (!loaded.ok) return fail('deployment-failed', 'the deployment record store could not be read')
      const existing = loaded.value.records.find(item => item.deploymentId === checked.value.deploymentId)
      if (existing !== undefined) {
        if (existing.selectionId === request.selectionId && existing.proofDigest === proof.proofDigest
          && existing.treeDigest === checked.value.treeDigest) {
          return ok({ recorded: true as const })
        }
        return fail('deployment-failed', 'the deployment record conflicts with an existing generation')
      }
      const record: WindowsInitiatorDeploymentRecord = {
        selectionId: request.selectionId,
        selection: request.selection,
        deploymentId: checked.value.deploymentId,
        pins: [...checked.value.pins],
        treeDigest: checked.value.treeDigest,
        evidenceDigest: checked.value.evidenceDigest,
        proofDigest: proof.proofDigest,
        recordedAtMonoMs: now(),
      }
      const records = [...loaded.value.records, record].slice(-256)
      const saved = await store.compareAndSwap(loaded.value.version, records)
      if (!saved.ok) return fail('deployment-failed', 'the deployment record could not be persisted')
      return ok({ recorded: true as const })
    },
  }
}
