// Disposable CI inventory only. Never start a guest, server, connection or product.
import { spawnSync } from 'node:child_process'
import { appendFileSync, lstatSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { win32 } from 'node:path'
import { resolveResourcePolicy } from '../../lib/resource-policy.mjs'

function requireIdentity(ok) {
  if (!ok) throw new Error('Invalid remote inventory identity')
}

function decode(bytes) {
  // Some inbox WSL clients ignore WSL_UTF8 and emit UTF-16LE with or without BOM.
  const wide = (bytes[0] === 255 && bytes[1] === 254) || bytes.includes(0)
  const text = new TextDecoder(wide ? 'utf-16le' : 'utf-8', { fatal: true }).decode(bytes)
  if (text.includes('\0')) throw new Error('Invalid probe output')
  return text.replace(/\r+\n/gu, '\n').trimEnd()
}

function sshVersion(text) {
  const version = /^(OpenSSH_for_Windows_\d{1,3}\.\d{1,3}(?:p\d{1,3})?)(?:, (?:LibreSSL|OpenSSL) \d{1,3}\.\d{1,3}\.\d{1,3}[a-z]?)?$/u.exec(text)
  return version && { version: version[1] }
}

// Only fixed System32 ssh.exe -V controls see this extra local environment.
function windowsVersionEnvironment(env) {
  const ProgramData = env.ProgramData ?? env.PROGRAMDATA
  const SystemDrive = env.SystemDrive ?? env.SYSTEMDRIVE
  const windir = env.windir ?? env.WINDIR
  const { USERPROFILE, USERNAME } = env
  if (typeof SystemDrive !== 'string' || SystemDrive.toLowerCase() !== env.SystemRoot.slice(0, 2).toLowerCase() ||
    typeof windir !== 'string' || windir.toLowerCase() !== env.SystemRoot.toLowerCase() ||
    typeof ProgramData !== 'string' || ProgramData.toLowerCase() !== SystemDrive.toLowerCase() + '\\programdata' ||
    typeof USERPROFILE !== 'string' || !/^[A-Z]:\\[^/:\r\n]+$/iu.test(USERPROFILE) ||
    typeof USERNAME !== 'string' || !/^[a-z0-9._-]{1,64}$/iu.test(USERNAME)) return null
  return { ProgramData, SystemDrive, windir, USERPROFILE, USERNAME }
}

function wslVersions(text) {
  const [first, second, ...components] = text.split('\n')
  const version = /^WSL version:[ \t]*(\d{1,5}(?:\.\d{1,6}){2,4}(?:-\d{1,5})?)$/u.exec(first)?.[1]
  const kernel = /^Kernel version:[ \t]*(\d{1,5}(?:\.\d{1,6}){2,4}(?:-\d{1,5})?)$/u.exec(second)?.[1]
  if (!version || !kernel) return null
  // Optional components have distinct formats and occur at most once in order.
  const formats = [
    /^WSLg version:[ \t]*\d+(?:\.\d+){2,3}$/u,
    /^MSRDC version:[ \t]*\d+(?:\.\d+){2,3}$/u,
    /^Direct3D version:[ \t]*\d+(?:\.\d+){2,3}(?:-\d+)?$/u,
    /^DXCore version:[ \t]*\d+(?:\.\d+){3}(?:-\d{6}-\d{4}\.[a-z0-9]+(?:-[a-z0-9]+)*)?$/u,
    /^Windows version:[ \t]*\d+(?:\.\d+){3}$/u,
  ]
  let last = -1
  for (const line of components) {
    const index = formats.findIndex(format => format.test(line))
    if (index <= last) return null
    last = index
  }
  return { version, kernel }
}

function wslStatus(text) {
  const match = /^(?:Default Distribution: [^\r\n]+\n)?Default Version:[ \t]*([12])[ \t]*$/iu.exec(text)
  return match && { defaultVersion: Number(match[1]) }
}

function distributionCounts(text) {
  // Count registrations only. Their names, users, eligibility and contents stay private.
  if (text === 'Windows Subsystem for Linux has no installed distributions.') return { v1: 0, v2: 0 }
  const [header, ...rows] = text.split('\n')
  if (!/^\s*NAME\s+STATE\s+VERSION\s*$/iu.test(header) || rows.length === 0) return null
  const seen = new Set()
  let v2 = 0
  for (const line of rows) {
    if (!/^(?:\* |  )/u.test(line)) return null
    const columns = line.slice(2).trimEnd().split(/[ \t]{2,}/u)
    const [name, state, version] = columns
    if (columns.length !== 3 || !name || !state || !/^[12]$/u.test(version) || seen.has(name)) return null
    seen.add(name)
    if (version === '2') v2++
  }
  return { v1: rows.length - v2, v2 }
}

function inventoryFile(file, stat) {
  try { return stat(file).isFile() ? 'present' : 'not-file' }
  catch (error) { return error.code === 'ENOENT' ? 'absent' : 'read-failed' }
}

export function inspectRemoteRunner(env, host, { execute = spawnSync, stat = lstatSync, stage = () => {} } = {}) {
  const { platform, arch, node, osBuild } = host
  const { GITHUB_SHA: sha, GITHUB_RUN_ID: runId, GITHUB_JOB: job, ImageOS: image, ImageVersion: imageVersion } = env
  requireIdentity(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'push' &&
    env.GITHUB_REF === 'refs/heads/develop' && env.GITHUB_REPOSITORY === 'cherrchen/dsh-plugin-multi-root-workspace' &&
    env.S0_ENVIRONMENT === 'github-hosted' && env.S0_LABEL === 'windows-2025' && job === 'remote' &&
    env.RUNNER_OS === 'Windows' && env.RUNNER_ARCH === 'X64' && platform === 'win32' && arch === 'x64' &&
    node === '24.22.3' && /^10\.0\.\d+$/u.test(osBuild) && /^win25(?:-vs\d{4})?$/u.test(image) &&
    /^\d{8}\.\d+\.\d+$/u.test(imageVersion) && /^[a-f0-9]{40}$/u.test(sha) &&
    /^[1-9]\d*$/u.test(runId) && /^[1-9]\d*$/u.test(env.GITHUB_RUN_ATTEMPT) &&
    Number.isSafeInteger(Number(env.GITHUB_RUN_ATTEMPT)) && /^[A-Z]:\\Windows$/iu.test(env.SystemRoot) &&
    /^[A-Z]:\\Program Files$/iu.test(env.ProgramFiles) && /^[A-Z]:\\/iu.test(env.RUNNER_TEMP))

  const policy = resolveResourcePolicy(env)
  requireIdentity(policy.processCleanup)
  // Short synchronous queries, closed stdin, no shell, no inherited Actions secrets.
  const options = {
    shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.min(15_000, policy.timeoutMs), maxBuffer: Math.min(64 * 1024, policy.maxFileReadBytes, policy.maxLogBytes),
    env: { SystemRoot: env.SystemRoot, Path: env.Path ?? env.PATH, TEMP: env.TEMP, TMP: env.TMP, WSL_UTF8: '1' },
  }
  stage('git')
  const git = execute('git', ['rev-parse', 'HEAD', 'HEAD^{tree}'], options)
  requireIdentity(!git.error && git.status === 0 && !git.signal)
  const revisions = decode(git.stdout).split('\n')
  const tree = revisions[1]
  requireIdentity(revisions.length === 2 && revisions[0] === sha && /^[a-f0-9]{40}$/u.test(tree))

  stage('probe')
  const bin = win32.join(env.SystemRoot, 'System32')
  const paths = {
    ssh: win32.join(bin, 'OpenSSH', 'ssh.exe'),
    keygen: win32.join(bin, 'OpenSSH', 'ssh-keygen.exe'),
    keyscan: win32.join(bin, 'OpenSSH', 'ssh-keyscan.exe'),
    wsl: win32.join(bin, 'wsl.exe'),
    qemu: win32.join(env.ProgramFiles, 'qemu', 'qemu-system-x86_64.exe'),
    qemuImage: win32.join(env.ProgramFiles, 'qemu', 'qemu-img.exe'),
  }
  const files = Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, inventoryFile(path, stat)]))
  let complete = !Object.values(files).includes('read-failed')

  function observe(key, args, parser, settings = options) {
    if (files[key] !== 'present') return { state: 'NOT_RUN', reason: files[key], exit: null }
    let result
    try { result = execute(paths[key], args, settings) }
    catch { result = { error: {} } }
    if (result.error || result.signal || !Number.isInteger(result.status)) {
      complete = false
      const reason = result.error?.code === 'ETIMEDOUT' ? 'timeout'
        : result.error?.code === 'ENOBUFS' ? 'oversize' : 'execution-failed'
      return { state: 'ERROR', reason, exit: null }
    }
    if (result.status !== 0) {
      let reason = 'tool-exit'
      try {
        if (key === 'wsl' && args[0] === '--list' && [result.stdout, result.stderr].some(bytes =>
          decode(bytes).startsWith('Windows Subsystem for Linux has no installed distributions.'))) {
          reason = 'no-registered-distributions'
        }
      } catch { /* The nonzero exit is conclusive even if its diagnostic is unreadable. */ }
      return { state: 'FAILED', reason, exit: result.status }
    }
    try {
      // ssh -V normally writes to stderr. Do not accept a second diagnostic stream.
      const sshStderr = key === 'ssh' && result.stderr.length !== 0
      if ((sshStderr ? result.stdout : result.stderr).length !== 0) {
        complete = false
        return { state: 'ERROR', reason: 'diagnostic-output', exit: 0 }
      }
      const value = parser(decode(sshStderr ? result.stderr : result.stdout))
      if (value) return { state: 'OBSERVED', exit: 0, ...value }
    } catch { /* Never forward undecodable bytes or tool output. */ }
    complete = false
    return { state: 'ERROR', reason: 'unknown-output', exit: 0 }
  }
  const queryVersion = settings => observe('ssh', ['-V'], sshVersion, settings)
  const openSSH = queryVersion(options)
  let openSSHControls
  // Keep the original observation. Complete a two-factor comparison only for the observed 255.
  if (openSSH.state === 'FAILED' && openSSH.exit === 255) {
    const pipeOptions = { ...options, stdio: ['pipe', 'pipe', 'pipe'], input: Buffer.alloc(0) }
    const pipe = queryVersion(pipeOptions)
    const extra = windowsVersionEnvironment(env)
    const compare = base => extra
      ? queryVersion({ ...base, env: { ...base.env, ...extra } })
      : { state: 'NOT_RUN', reason: 'missing-environment', exit: null }
    const windows = compare(options)
    const windowsPipe = compare(pipeOptions)
    const observed = [pipe, windows, windowsPipe].filter(row => row.state === 'OBSERVED')
    const conflict = new Set(observed.map(row => row.version)).size > 1
    if (conflict || !extra) complete = false
    const versions = conflict ? 'different' : observed.length === 3 ? 'same' : 'insufficient'
    openSSHControls = { pipe, windows, windowsPipe, versions }
  }

  const probes = {
    openSSH,
    wslVersion: observe('wsl', ['--version'], wslVersions),
    wslStatus: observe('wsl', ['--status'], wslStatus),
    wslList: observe('wsl', ['--list', '--verbose'], distributionCounts),
  }
  return {
    schema: 1, kind: 'remote-inventory', certification: false,
    sha, tree, runId, attempt: Number(env.GITHUB_RUN_ATTEMPT), job, lane: 'remote-windows',
    runner: env.S0_LABEL, image, imageVersion, platform, arch, node, osBuild,
    complete, files, probes, ...(openSSHControls ? { openSSHControls } : {}),
    execution: { openssh: 'NOT_RUN', wslBridge: 'NOT_RUN', guest: 'NOT_RUN', broker: 'NOT_RUN' },
  }
}

export function saveInventory(directory, report, write = writeFileSync) {
  write(win32.join(directory, 's0-windows.json'), JSON.stringify(report), { flag: 'wx' })
}

export function runInventoryStep(env, host, io = {}) {
  let failure = 'identity'
  try {
    const report = inspectRemoteRunner(env, host, { ...io, stage: code => { failure = code } })
    failure = 'output'
    const relative = win32.relative(env.RUNNER_TEMP, env.GITHUB_OUTPUT)
    if (!win32.isAbsolute(env.GITHUB_OUTPUT) || !relative || win32.isAbsolute(relative) ||
      relative.startsWith('..') || relative.toLowerCase() === 's0-windows.json') return failure

    failure = 'write'
    saveInventory(env.RUNNER_TEMP, report, io.write)
    // An incomplete observation is useful, but only this invocation's file may be uploaded.
    failure = 'output'
    const append = io.append ?? appendFileSync
    append(env.GITHUB_OUTPUT, 'collected=true\n')
    return report.complete ? null : 'probe'
  } catch {
    return failure
  }
}

if (import.meta.main) {
  const failure = runInventoryStep(process.env, {
    platform: process.platform, arch: process.arch, node: process.versions.node, osBuild: release(),
  })
  if (failure) {
    console.error('remote-inventory-' + failure)
    process.exitCode = 1
  }
}
