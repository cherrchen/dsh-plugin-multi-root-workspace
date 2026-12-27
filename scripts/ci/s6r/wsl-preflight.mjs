// Development-only WSL2 prerequisites. No installation, startup or availability verdict.
import { spawnSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { win32 } from 'node:path'
import { resolveResourcePolicy } from '../../lib/resource-policy.mjs'

// Run in the job's own security context. Only the fixed fields below leave PowerShell.
const readSystem = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$readFailed = $false
function Get-S2Feature([string] $name) {
  try {
    $rows = @(Get-CimInstance -ClassName Win32_OptionalFeature -Property InstallState -Filter "Name='$name'" -OperationTimeoutSec 3)
    if ($rows.Count -eq 1) {
      switch ($rows[0].InstallState) {
        1 { return 'enabled' }
        2 { return 'disabled' }
        3 { return 'absent' }
      }
    }
  } catch { $script:readFailed = $true }
  return 'unknown'
}
function Get-S2Flag([object[]] $rows, [string] $field) {
  if ($rows.Count -eq 0) { return 'unknown' }
  $value = $rows[0].$field
  foreach ($row in $rows) {
    if ($row.$field -isnot [bool] -or $row.$field -ne $value) { return 'unknown' }
  }
  if ($value) { return 'yes' }
  return 'no'
}
$processors = @()
$machine = @()
try {
  $processors = @(Get-CimInstance -ClassName Win32_Processor -Property VirtualizationFirmwareEnabled,VMMonitorModeExtensions,SecondLevelAddressTranslationExtensions -OperationTimeoutSec 3)
} catch { $readFailed = $true }
try {
  $machine = @(Get-CimInstance -ClassName Win32_ComputerSystem -Property HypervisorPresent -OperationTimeoutSec 3)
} catch { $readFailed = $true }
$count = 'unknown'
$default = 'unknown'
$key = $null
try {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Lxss', $false)
  if ($null -ne $key) {
    $ids = @($key.GetSubKeyNames() | Where-Object { $_ -match '^\{[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\}$' })
    $id = $key.GetValue('DefaultDistribution', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $count = [string]$ids.Count
    if ($null -eq $id) { $default = 'absent' }
    elseif ($ids -contains $id) { $default = 'present' }
  }
} catch { $readFailed = $true }
finally { if ($null -ne $key) { $key.Dispose() } }
$fields = @(
  'v1'
  Get-S2Feature 'VirtualMachinePlatform'
  Get-S2Feature 'Microsoft-Windows-Subsystem-Linux'
  Get-S2Flag $machine 'HypervisorPresent'
  Get-S2Flag $processors 'VirtualizationFirmwareEnabled'
  Get-S2Flag $processors 'VMMonitorModeExtensions'
  Get-S2Flag $processors 'SecondLevelAddressTranslationExtensions'
  $count
  $default
  if ($readFailed) { 'read-error' } else { 'ok' }
)
[Console]::Out.WriteLine(($fields -join '|'))`

function systemFacts(text) {
  const parts = text.split('|')
  const [schema, virtualMachinePlatform, subsystem, hypervisorPresent, firmware, vmMonitor, slat,
    count, defaultEntry, result] = parts
  if (parts.length !== 10 || schema !== 'v1' ||
    ![virtualMachinePlatform, subsystem].every(v => ['enabled', 'disabled', 'absent', 'unknown'].includes(v)) ||
    ![hypervisorPresent, firmware, vmMonitor, slat].every(v => ['yes', 'no', 'unknown'].includes(v)) ||
    !/^(?:unknown|0|[1-9]\d{0,5})$/u.test(count) || !['absent', 'present', 'unknown'].includes(defaultEntry) ||
    !['ok', 'read-error'].includes(result)) return null
  return {
    ...(result === 'read-error' ? { state: 'ERROR', reason: 'read-failed' } : {}),
    virtualMachinePlatform, subsystem, hypervisorPresent, firmware, vmMonitor, slat,
    registryCount: count === 'unknown' ? count : Number(count), defaultEntry,
  }
}

function defaultVersion(text) {
  const match = /^(Default Distribution: [^\r\n]+\n)?Default Version:[ \t]*([12])$/u.exec(text)
  return match && { defaultReported: Boolean(match[1]), defaultVersion: Number(match[2]) }
}

const emptyMessage = 'Windows Subsystem for Linux has no installed distributions.'
function listCount(text) {
  if (text === emptyMessage) return { count: 0 }
  const [header, ...rows] = text.split('\n')
  if (!/^[ \t]*NAME[ \t]+STATE[ \t]+VERSION[ \t]*$/u.test(header) || !rows.length) return null
  const names = new Set()
  for (const row of rows) {
    if (!/^(?:\* |  )/u.test(row)) return null
    const columns = row.slice(2).trimEnd().split(/[ \t]{2,}/u)
    const [name, state, version] = columns
    if (columns.length !== 3 || !name || !state || !/^[12]$/u.test(version) || names.has(name)) return null
    names.add(name)
  }
  return { count: names.size }
}

function decode(bytes) {
  const wide = (bytes[0] === 255 && bytes[1] === 254) || bytes.includes(0)
  const text = new TextDecoder(wide ? 'utf-16le' : 'utf-8', { fatal: true }).decode(bytes)
  if (text.includes('\0')) throw new Error('Invalid output')
  return text.replace(/\r+\n/gu, '\n').trimEnd()
}

function compareRegistrations({ system, status, list }) {
  // A nonzero exit alone never implies zero registered distributions.
  const count = list.state === 'OBSERVED' ? list.count : list.reason === 'no-registrations-message' ? 0 : null
  const knownCount = Number.isInteger(system.registryCount)
  const knownEntry = ['present', 'absent'].includes(system.defaultEntry)
  const hasEntry = system.defaultEntry === 'present'
  const knownStatus = status.state === 'OBSERVED'

  // Partial reads can expose contradictions, never establish a registration result.
  if (knownCount && count !== null && count !== system.registryCount) return 'conflict'
  if (knownEntry && knownStatus && hasEntry !== status.defaultReported) return 'conflict'
  if ((hasEntry || (knownStatus && status.defaultReported)) && (system.registryCount === 0 || count === 0)) return 'conflict'
  if (system.state !== 'OBSERVED' || !knownCount || !knownEntry || !knownStatus || count === null) return 'unknown'
  return count === 0 ? 'empty' : 'nonempty'
}

const localPath = value => typeof value === 'string' && /^[a-z]:[\\/]/iu.test(value)
const samePath = (a, b) => localPath(a) && localPath(b) && win32.relative(a, b) === ''

export function inspectWslPrerequisites(env, host, execute = spawnSync) {
  const { platform, arch, node, osBuild, cwd } = host
  const { GITHUB_SHA: sha, GITHUB_RUN_ID: runId, GITHUB_JOB: job, ImageOS: image, ImageVersion: imageVersion } = env
  const attempt = Number(env.GITHUB_RUN_ATTEMPT)
  const policy = resolveResourcePolicy(env)
  if (!(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/develop' &&
    env.GITHUB_REPOSITORY === 'cherrchen/dsh-plugin-multi-root-workspace' && samePath(env.GITHUB_WORKSPACE, cwd) &&
    env.S2_ENVIRONMENT === 'github-hosted' && env.S2_LABEL === 'windows-2025' && job === 'wsl' &&
    env.RUNNER_OS === 'Windows' && env.RUNNER_ARCH === 'X64' && platform === 'win32' && arch === 'x64' &&
    node === '24.22.3' && /^10\.0\.\d+$/u.test(osBuild) && /^win25(?:-vs\d{4})?$/u.test(image) &&
    /^\d{8}\.\d+\.\d+$/u.test(imageVersion) && /^[a-f0-9]{40}$/u.test(sha) && /^[1-9]\d*$/u.test(runId) &&
    /^[1-9]\d*$/u.test(env.GITHUB_RUN_ATTEMPT) && Number.isSafeInteger(attempt) && policy.processCleanup &&
    /^[A-Z]:\\Windows$/iu.test(env.SystemRoot) && localPath(env.RUNNER_TEMP))) throw new Error('identity')

  const bin = win32.join(env.SystemRoot, 'System32')
  const ps = win32.join(bin, 'WindowsPowerShell', 'v1.0')
  const options = {
    cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.min(20_000, policy.timeoutMs), maxBuffer: Math.min(64 * 1024, policy.maxFileReadBytes, policy.maxLogBytes),
    env: { SystemRoot: env.SystemRoot, Path: env.Path ?? env.PATH, TEMP: env.TEMP, TMP: env.TMP, WSL_UTF8: '1' },
  }
  let tree
  try {
    const git = execute('git', ['rev-parse', '--show-toplevel', 'HEAD', 'HEAD^{tree}'], options)
    const parts = decode(git.stdout).split('\n')
    if (!git.error && !git.signal && git.status === 0 && parts.length === 3 && samePath(parts[0], cwd) &&
      parts[1] === sha && /^[a-f0-9]{40}$/u.test(parts[2])) tree = parts[2]
  } catch { /* No Git output is logged. */ }
  if (!tree) throw new Error('git')

  function observe(command, args, parser, settings = options) {
    let result
    try { result = execute(command, args, settings) }
    catch { result = { error: {} } }
    if (result.error?.code === 'ENOENT') return { state: 'NOT_RUN', reason: 'absent', exit: null }
    if (result.error || result.signal || !Number.isInteger(result.status)) {
      const reason = result.error?.code === 'ETIMEDOUT' ? 'timeout'
        : result.error?.code === 'ENOBUFS' ? 'oversize' : 'execution-failed'
      return { state: 'ERROR', reason, exit: null }
    }
    const exit = result.status
    if (exit !== 0) {
      let reason = 'tool-exit'
      try {
        const streams = [result.stdout, result.stderr].filter(bytes => bytes.length !== 0)
        if (parser === listCount && streams.length === 1 && decode(streams[0]).split('\n')[0] === emptyMessage) {
          reason = 'no-registrations-message'
        }
      } catch { /* The command still failed. */ }
      return { state: 'FAILED', reason, exit }
    }
    try {
      if (result.stderr.length !== 0) return { state: 'ERROR', reason: 'diagnostic-output', exit }
      const value = parser(decode(result.stdout))
      if (value) return { state: 'OBSERVED', exit, ...value }
    } catch { /* Unknown data cannot become an observation. */ }
    return { state: 'ERROR', reason: 'unknown-output', exit }
  }

  const wsl = win32.join(bin, 'wsl.exe')
  const probes = {
    system: observe(win32.join(ps, 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', readSystem],
      systemFacts, { ...options, env: { ...options.env, windir: env.SystemRoot, PSModulePath: win32.join(ps, 'Modules') } }),
    status: observe(wsl, ['--status'], defaultVersion),
    list: observe(wsl, ['--list', '--all', '--verbose'], listCount),
  }
  const registration = compareRegistrations(probes)
  const complete = registration !== 'conflict' && Object.values(probes).every(row => row.state !== 'ERROR')
  return {
    schema: 1, kind: 'wsl-prerequisites', certification: false,
    sha, tree, runId, attempt, job, runner: env.S2_LABEL, image, imageVersion, platform, arch, node, osBuild,
    complete, probes, registration, execution: { installation: 'NOT_RUN', boot: 'NOT_RUN', cleanup: 'NOT_RUN' },
  }
}

export function runWslStep(env, host, { execute, write = writeFileSync, append = appendFileSync } = {}) {
  let report
  try { report = inspectWslPrerequisites(env, host, execute) }
  catch (error) { return error.message === 'git' ? 'git' : 'identity' }
  let phase = 'output'
  try {
    const relative = win32.relative(env.RUNNER_TEMP, env.GITHUB_OUTPUT)
    if (!localPath(env.GITHUB_OUTPUT) || !relative || win32.isAbsolute(relative) ||
      relative.startsWith('..') || relative.toLowerCase() === 's2-windows.json') return phase
    phase = 'write'
    write(win32.join(env.RUNNER_TEMP, 's2-windows.json'), JSON.stringify(report), { flag: 'wx' })
    phase = 'output'
    append(env.GITHUB_OUTPUT, 'collected=true\n')
    return report.complete ? null : 'probe'
  } catch { return phase }
}

if (import.meta.main) {
  const failure = runWslStep(process.env, {
    platform: process.platform, arch: process.arch, node: process.versions.node, osBuild: release(), cwd: process.cwd(),
  })
  if (failure) {
    console.error('wsl-inventory-' + failure)
    process.exitCode = 1
  }
}
