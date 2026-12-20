/**
 * Windows initiator OS ports for the S6-5 remote feature.
 *
 * This adapter owns only OS observation and trusted host artifacts: it probes
 * the fixed System32 OpenSSH executables and WSL distributions, hashes the
 * observed installed files, and proves the same artifacts before a switch is
 * recorded. Selection, persistence and approval state remain feature/host
 * responsibilities; client supplied pins are never accepted here.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { win32 } from 'node:path'
import type { Hash, Id, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'

export type WindowsInitiatorSelectionSpec =
  | Readonly<{ kind: 'windows-openssh' }>
  | Readonly<{ kind: 'wsl-bridge'; distribution: string }>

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
}>

export type WindowsInitiatorPortsSpec = Readonly<{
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

export type WindowsInitiatorPortsOptions = Readonly<{
  platform?: string
  systemRoot?: string
  // Host-only inputs, never populated from a panel selection.
  helper?: Readonly<{ path: string; sha256: Hash }>
  verifyWslDeployment?: (distribution: string) => Promise<Result<Readonly<{
    distribution: string; version: 2; id: string; treeSha256: Hash; nodeSha256: Hash; sshSha256: Hash
  }>>>
  timeoutMs?: number
  runCommand?: (file: string, args: readonly string[], timeoutMs: number) => Promise<Result<Readonly<{ stdout: string; stderr: string; exitCode: number | null }>>>
}>

function sha256(text: string | Uint8Array): Hash {
  return createHash('sha256').update(text).digest('hex') as Hash
}

function normalizeWslOutput(raw: string): string[] {
  const clean = raw.replace(/\0/g, '')
  const seen = new Set<string>()
  const result: string[] = []
  for (const line of clean.split(/\r?\n/u)) {
    const name = line.trim()
    if (name === '' || name === '*' || seen.has(name)) continue
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(name)) continue
    seen.add(name)
    result.push(name)
  }
  return result
}

function runFile(file: string, args: readonly string[], timeoutMs: number): Promise<Result<Readonly<{ stdout: string; stderr: string; exitCode: number | null }>>> {
  return new Promise(resolve => {
    try {
      execFile(file, [...args], {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        shell: false,
      }, (error, stdout, stderr) => {
        if (error !== null) {
          const code = typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : typeof (error as { code?: unknown }).code === 'string'
              ? null
              : null
          if (code === null) {
            resolve(fail('connection-failed', 'the Windows initiator probe command failed'))
            return
          }
          resolve(ok({ stdout: String(stdout), stderr: String(stderr), exitCode: code }))
          return
        }
        resolve(ok({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 }))
      })
    } catch {
      resolve(fail('connection-failed', 'the Windows initiator probe could not start'))
    }
  })
}

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0

function existsFile(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

function hashInstalledFile(path: string): Result<string> {
  let fd: number | undefined
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink() || !info.isFile()) {
      return fail('host-identity-unverifiable', 'an OpenSSH artifact is missing or not a regular file')
    }
    fd = openSync(path, fsConstants.O_RDONLY | NO_FOLLOW)
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
      return fail('host-identity-unverifiable', 'an OpenSSH artifact changed while it was opened')
    }
    const chunks: Uint8Array[] = []
    const buffer = Buffer.alloc(64 * 1024)
    let total = 0
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (read <= 0) break
      total += read
      if (total > 64 * 1024 * 1024) {
        return fail('host-identity-unverifiable', 'an OpenSSH artifact exceeds its byte ceiling')
      }
      chunks.push(Buffer.from(buffer.subarray(0, read)))
    }
    const live = lstatSync(path)
    if (live.isSymbolicLink() || !live.isFile() || live.dev !== info.dev || live.ino !== info.ino) {
      return fail('host-identity-unverifiable', 'an OpenSSH artifact changed while it was read')
    }
    return ok(sha256(Buffer.concat(chunks)))
  } catch {
    return fail('host-identity-unverifiable', 'an OpenSSH artifact could not be read')
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
  }
}

/** Create the real Windows probe/deploy/prove/record ports. */
export function createWindowsInitiatorPorts(options: WindowsInitiatorPortsOptions = {}): WindowsInitiatorPortsSpec {
  const timeoutMs = options.timeoutMs ?? 10_000
  const runner = options.runCommand ?? runFile
  const platformOf = (requested?: string): string => requested ?? options.platform ?? process.platform
  const systemRoot = (): string => {
    if (options.systemRoot !== undefined) return options.systemRoot
    const env = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
    return env
  }
  const system32 = (): string => win32.join(systemRoot(), 'System32')
  const wslExe = (): string => win32.join(system32(), 'wsl.exe')
  const openSshPaths = (): readonly string[] => [
    win32.join(system32(), 'OpenSSH', 'ssh.exe'),
    win32.join(system32(), 'OpenSSH', 'ssh-keygen.exe'),
    win32.join(system32(), 'OpenSSH', 'ssh-keyscan.exe'),
  ]

  const listWsl = async (): Promise<Result<readonly string[]>> => {
    const exe = wslExe()
    if (!existsFile(exe)) return ok([])
    const listed = await runner(exe, ['-l', '-q'], timeoutMs)
    if (!listed.ok || listed.value.exitCode !== 0) return ok([])
    return ok(normalizeWslOutput(listed.value.stdout))
  }

  const probe = async (request: Readonly<{ platform: string; arch?: string }>): Promise<Result<WindowsInitiatorProbeSpec>> => {
    if (platformOf(request.platform) !== 'win32') {
      return ok({ windowsOpenssh: false, wsl: false, trusted: [] })
    }
    const openssh = options.helper !== undefined && existsFile(options.helper.path) && openSshPaths().every(existsFile)
    const distributions = options.verifyWslDeployment ? await listWsl() : ok([])
    const distros = distributions.ok ? distributions.value : []
    const wsl = distros.length > 0
    const trusted: WindowsInitiatorSelectionSpec[] = [
      ...(openssh ? [{ kind: 'windows-openssh' as const }] : []),
      ...distros.map(distribution => ({ kind: 'wsl-bridge' as const, distribution })),
    ]
    return ok({ windowsOpenssh: openssh, wsl, trusted })
  }

  const measure = async (selection: WindowsInitiatorSelectionSpec): Promise<Result<readonly string[]>> => {
    if (selection.kind === 'windows-openssh') {
      const helper = options.helper
      if (!helper || !win32.isAbsolute(helper.path)) return fail('proof-failed', 'a pinned Windows helper is required')
      const installed = hashInstalledFile(helper.path)
      if (!installed.ok || installed.value !== helper.sha256) return fail('proof-failed', 'the Windows helper has changed')
      const pins: string[] = ['helper:' + installed.value]
      for (const path of openSshPaths()) {
        const digest = hashInstalledFile(path)
        if (!digest.ok) return digest
        pins.push(`openssh:${digest.value}`)
      }
      return ok(pins)
    }
    if (platformOf() !== 'win32') return fail('windows-initiator-unavailable', 'the WSL bridge requires Windows')
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(selection.distribution)) {
      return fail('invalid-selection', 'the WSL distribution name is invalid')
    }
    const distributions = await listWsl()
    if (!distributions.ok) return distributions
    if (!distributions.value.includes(selection.distribution)) {
      return fail('windows-initiator-unavailable', 'the selected WSL bridge distribution is unavailable')
    }
    if (!options.verifyWslDeployment) return fail('proof-failed', 'a protected WSL deployment verifier is required')
    try {
      const verified = await options.verifyWslDeployment(selection.distribution)
      if (!verified.ok) return fail('proof-failed', 'the WSL bridge deployment could not be verified')
      const facts = verified.value
      if (facts.distribution !== selection.distribution || facts.version !== 2 || !/^[a-f0-9]{32}$/u.test(facts.id)
        || ![facts.treeSha256, facts.nodeSha256, facts.sshSha256].every(hash => /^[a-f0-9]{64}$/u.test(hash))) {
        return fail('proof-failed', 'the WSL deployment evidence is invalid')
      }
      return ok([`wsl-bridge:${facts.distribution}:${facts.id}:${facts.treeSha256}`, 'node:' + facts.nodeSha256, 'ssh:' + facts.sshSha256])
    } catch {
      return fail('proof-failed', 'the WSL bridge deployment could not be verified')
    }
  }

  return {
    probe,
    async deploy(request) {
      if (platformOf() !== 'win32') return fail('windows-initiator-unavailable', 'the Windows initiator is unavailable on this platform')
      if (typeof request.selectionId !== 'string' || request.selectionId.length === 0) {
        return fail('invalid-selection', 'the selection id is required')
      }
      const measured = await measure(request.selection)
      if (!measured.ok) return measured
      const pins = [...measured.value]
      const deploymentId = `win-deploy-${sha256(`${request.selectionId}:${pins.join('|')}`).slice(0, 24)}` as Id
      const treeDigest = sha256(pins.join('|')) as Hash
      const evidenceDigest = sha256(`${request.selectionId}:${deploymentId}:${treeDigest}`) as Hash
      return ok({ selectionId: request.selectionId, deploymentId, pins, treeDigest, evidenceDigest })
    },
    async prove(request) {
      if (platformOf() !== 'win32') return fail('windows-initiator-unavailable', 'the Windows initiator is unavailable on this platform')
      if (request.deployment.selectionId !== request.selectionId) return fail('proof-failed', 'the deployment belongs to another selection')
      const measured = await measure(request.selection)
      if (!measured.ok) return fail('proof-failed', measured.error.message)
      const pins = measured.value
      if (pins.length !== request.deployment.pins.length
        || pins.some((pin, index) => pin !== request.deployment.pins[index])
        || sha256(pins.join('|')) !== request.deployment.treeDigest) {
        return fail('proof-failed', 'the installed initiator artifacts changed')
      }
      const proofDigest = sha256(`${request.selectionId}:${request.phase}:${request.deployment.treeDigest}`)
      return ok({ selectionId: request.selectionId, proofDigest, proven: true })
    },
    async record(request) {
      if (request.proof.selectionId !== request.selectionId || request.proof.proven !== true) {
        return fail('proof-failed', 'the initiator proof does not match the selection')
      }
      if (request.deployment.selectionId !== request.selectionId) return fail('deployment-failed', 'the deployment belongs to another selection')
      return ok({ recorded: true })
    },
  }
}
