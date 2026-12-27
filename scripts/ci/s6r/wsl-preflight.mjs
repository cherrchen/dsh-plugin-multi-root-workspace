// Development-only WSL2 prerequisites. No installation, startup or availability verdict.
import { spawnSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { win32 } from 'node:path'
import { resolveResourcePolicy } from '../../lib/resource-policy.mjs'

// Run in the job's own security context. Only the fixed fields below leave PowerShell.
const readSystem = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-S3Source([string] $source, [string[]] $values, [bool] $failed) {
  $state = if ($failed) { 'read-error' } else { 'ok' }
  $fields = @('s3', $source) + $values + $state
  [Console]::Out.WriteLine(($fields -join '|'))
  [Console]::Out.Flush()
}

function Write-S3Feature([string] $source, [string] $name) {
  $value = 'unknown'
  $failed = $true
  try {
    $instance = New-CimInstance -ClientOnly -ClassName Win32_OptionalFeature -Key Name -Property @{ Name = $name } -Namespace 'root/CIMV2'
    $rows = @(Get-CimInstance -InputObject $instance -OperationTimeoutSec 3)
    if ($rows.Count -eq 1 -and $rows[0].Name -ceq $name) {
      switch ($rows[0].InstallState) {
        1 { $value = 'enabled'; $failed = $false }
        2 { $value = 'disabled'; $failed = $false }
        3 { $value = 'absent'; $failed = $false }
        4 { $failed = $false }
      }
    }
  } catch { $value = 'unknown'; $failed = $true }
  Write-S3Source $source @($value) $failed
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

$count = 'unknown'
$default = 'unknown'
$key = $null
$failed = $false
try {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Lxss', $false)
  if ($null -ne $key) {
    $ids = @($key.GetSubKeyNames() | Where-Object { $_ -match '^\{[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\}$' })
    $id = $key.GetValue('DefaultDistribution', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $count = [string]$ids.Count
    if ($null -eq $id) { $default = 'absent' }
    elseif ($ids -contains $id) { $default = 'present' }
  }
} catch {
  $failed = $true
  $count = 'unknown'
  $default = 'unknown'
} finally { if ($null -ne $key) { $key.Dispose() } }
Write-S3Source 'registry' @($count, $default) $failed

function Write-S4Stage([string] $line) {
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

Write-S4Stage 's4|cim|import-start'
Write-S4Stage 's5|cim|manifest'
try {
  if ($PSVersionTable.PSVersion.Major -ne 7 -or $PSHOME -ne [IO.Path]::Combine($env:ProgramFiles, 'PowerShell\7')) {
    throw 'host'
  }
  $PSModuleAutoLoadingPreference = 'None'
  $env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
  $manifest = [IO.Path]::Combine($env:PSModulePath, 'CimCmdlets\CimCmdlets.psd1')
  if (-not [IO.File]::Exists($manifest)) { throw 'manifest' }
  $required = @('Get-CimInstance', 'New-CimInstance')
  Write-S4Stage 's5|cim|import'
  Import-Module -Name $manifest -Cmdlet $required -Scope Local -ErrorAction Stop
  Write-S4Stage 's5|cim|command'
  foreach ($cmd in $required) {
    $loaded = @(Get-Command -ListImported -Name $cmd -CommandType Cmdlet -Module CimCmdlets -ErrorAction Stop)
    if ($loaded.Count -ne 1 -or $loaded[0].Name -cne $cmd) { throw 'command' }
  }
} catch {
  Write-S4Stage 's4|cim|import-failed'
  return
}
Write-S4Stage 's4|cim|import-ready'

Write-S4Stage 's5|query|machine'
try {
  $machine = @(Get-CimInstance -ClassName Win32_ComputerSystem -Property HypervisorPresent -OperationTimeoutSec 3)
  $hypervisor = Get-S2Flag $machine 'HypervisorPresent'
  Write-S3Source 'machine' @($hypervisor) $false
} catch { Write-S3Source 'machine' @('unknown') $true }

Write-S4Stage 's5|query|processor'
try {
  $processors = @(Get-CimInstance -ClassName Win32_Processor -Property VirtualizationFirmwareEnabled,VMMonitorModeExtensions,SecondLevelAddressTranslationExtensions -OperationTimeoutSec 3)
  $flags = @(
    Get-S2Flag $processors 'VirtualizationFirmwareEnabled'
    Get-S2Flag $processors 'VMMonitorModeExtensions'
    Get-S2Flag $processors 'SecondLevelAddressTranslationExtensions'
  )
  Write-S3Source 'processor' $flags $false
} catch { Write-S3Source 'processor' @('unknown', 'unknown', 'unknown') $true }

Write-S4Stage 's5|query|virtualMachinePlatform'
Write-S3Feature 'virtualMachinePlatform' 'VirtualMachinePlatform'
Write-S4Stage 's5|query|subsystem'
Write-S3Feature 'subsystem' 'Microsoft-Windows-Subsystem-Linux'`

const flags = ['yes', 'no', 'unknown']
const features = ['enabled', 'disabled', 'absent', 'unknown']
const sourceFields = {
  registry: { registryCount: null, defaultEntry: ['present', 'absent', 'unknown'] },
  machine: { hypervisorPresent: flags },
  processor: { firmware: flags, vmMonitor: flags, slat: flags },
  virtualMachinePlatform: { virtualMachinePlatform: features },
  subsystem: { subsystem: features },
}

// On timeout only a strictly ordered, newline-terminated prefix can supply facts.
// A valid truncated next line can be ignored but must never be used as evidence.
function sourceFacts(text, partial) {
  const rows = text.split('\n')
  const tail = rows.pop()
  const keys = Object.keys(sourceFields)
  if (!rows.length || (!partial && (tail || rows.length !== keys.length))) return null
  if (tail) rows.push(tail)
  if (rows.length > keys.length) return null

  const facts = {}
  const sources = Object.fromEntries(keys.map(key => [key, 'UNRECORDED']))
  for (const [index, row] of rows.entries()) {
    const source = keys[index]
    const fields = sourceFields[source]
    const truncated = tail && index === rows.length - 1
    // CR can only precede the LF of an otherwise complete, valid row.
    const waitingForLF = truncated && row.endsWith('\r')
    const fragment = truncated && !waitingForLF
    const parts = (waitingForLF ? row.slice(0, -1) : row).split('|')
    // Even a prefix of read-error is impossible when any field has a known value.
    const allUnknown = parts.slice(2, -1).every(part => part === 'unknown')
    const expected = [['s3'], [source], ...Object.values(fields), allUnknown ? ['ok', 'read-error'] : ['ok']]
    if (parts.length > expected.length || (!fragment && parts.length !== expected.length)) return null
    for (const [i, part] of parts.entries()) {
      const choices = expected[i]
      if (choices === null) {
        if (!/^(?:unknown|0|[1-9]\d{0,5})$/u.test(part)) return null
      } else if (fragment && i === parts.length - 1) {
        if (!choices.some(value => value.startsWith(part))) return null
      } else if (!choices.includes(part)) return null
    }
    if (truncated) continue
    const failed = parts.at(-1) === 'read-error'
    sources[source] = failed ? 'ERROR' : 'OBSERVED'
    for (const [i, field] of Object.keys(fields).entries()) {
      const value = parts[i + 2]
      facts[field] = field === 'registryCount' && value !== 'unknown' ? Number(value) : value
    }
  }
  if (partial) return { ...facts, sources }
  if (Object.values(sources).includes('ERROR')) return { ...facts, sources, state: 'ERROR', reason: 'read-failed' }
  return facts
}

const importStart = 's4|cim|import-start'
const importReady = 's4|cim|import-ready'
const importFailed = 's4|cim|import-failed'

const cimPoints = ['manifest', 'import', 'command']
const loadMarkers = [...cimPoints.map(point => 's5|cim|' + point), importReady]
const queryPoints = Object.keys(sourceFields).slice(1)

// Only complete markers locate a pending operation. Observations still require
// the corresponding source line, validated independently of the marker stream.
function systemFacts(text, partial = false) {
  const [registry, ...rows] = text.split('\n')
  if (!rows.length) return null
  const tail = rows.pop()
  const sources = [registry]
  const matchesCut = marker => marker.startsWith(tail) || tail === marker + '\r'
  function incomplete(position, fragment = '') {
    const facts = sourceFacts([...sources, fragment].join('\n'), true)
    return facts && { ...facts, ...position }
  }

  if (!rows.length) return partial && matchesCut(importStart) ? incomplete({}) : null
  if (rows.shift() !== importStart) return null
  for (const [i, marker] of loadMarkers.entries()) {
    const cimPoint = cimPoints[i - 1]
    if (!rows.length) {
      if (!partial || !(matchesCut(marker) || (cimPoint && matchesCut(importFailed)))) return null
      return incomplete({ cimStage: 'import-start', ...(cimPoint ? { cimPoint } : {}) })
    }
    const row = rows.shift()
    if (row === importFailed && cimPoint && !rows.length && !tail) {
      return incomplete({ cimStage: 'import-failed', cimPoint,
        ...(partial ? {} : { state: 'ERROR', reason: 'module-load' }) })
    }
    if (row !== marker) return null
  }

  for (const queryPoint of queryPoints) {
    const marker = 's5|query|' + queryPoint
    const position = sources.length === 1 ? { cimStage: 'import-ready' } : {}
    if (!rows.length) return partial && matchesCut(marker) ? incomplete(position) : null
    if (rows.shift() !== marker) return null
    if (!rows.length) return partial ? incomplete({ ...position, queryPoint }, tail) : null
    sources.push(rows.shift())
  }
  if (rows.length || tail) return null
  return sourceFacts([...sources, ''].join('\n'), partial)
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

function decode(bytes, format = 'trim') {
  const wide = (bytes[0] === 255 && bytes[1] === 254) || bytes.includes(0)
  const decoder = new TextDecoder(wide ? 'utf-16le' : 'utf-8', { fatal: true })
  const split = wide && format === 'timeout' && bytes.length % 2 === 1
  const text = decoder.decode(split ? bytes.subarray(0, -1) : bytes)
  if (text.includes('\0')) throw new Error('Invalid output')
  if (format === 'trim') return text.replace(/\r+\n/gu, '\n').trimEnd()
  const normalized = text.replace(/\r\n/gu, '\n')
  if (!split) return normalized
  // System records are ASCII. The low byte constrains the next character,
  // but half an LF cannot terminate a record or turn it into evidence.
  const next = String.fromCharCode(bytes.at(-1))
  if (next === '\n') return normalized.endsWith('\r') ? normalized : normalized + '\r'
  return normalized + next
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
  const drive = win32.parse(env.SystemRoot).root
  const programFiles = win32.join(drive, 'Program Files')
  const ps = win32.join(programFiles, 'PowerShell', '7')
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
      const failure = { state: 'ERROR', reason, exit: null }
      if (reason === 'timeout' && parser === systemFacts && result.stderr?.length === 0 &&
        result.stdout?.length <= settings.maxBuffer) {
        try { return { ...failure, ...systemFacts(decode(result.stdout, 'timeout'), true) } }
        catch { /* Keep the timeout without trusting an invalid prefix. */ }
      }
      return failure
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
      const value = parser(decode(result.stdout, parser === systemFacts ? 'records' : 'trim'))
      if (value) return { state: 'OBSERVED', exit, ...value }
    } catch { /* Unknown data cannot become an observation. */ }
    return { state: 'ERROR', reason: 'unknown-output', exit }
  }

  const wsl = win32.join(bin, 'wsl.exe')
  const probes = {
    system: observe(win32.join(ps, 'pwsh.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', readSystem],
      systemFacts, {
        ...options,
        env: {
          SystemRoot: env.SystemRoot, windir: env.SystemRoot, TEMP: env.TEMP, TMP: env.TMP,
          SystemDrive: drive.slice(0, 2), ProgramFiles: programFiles, Path: [bin, win32.join(bin, 'wbem'), ps].join(';'),
          PSModulePath: win32.join(ps, 'Modules'), PSModuleAnalysisCachePath: 'NUL',
          POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off',
        },
      }),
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
