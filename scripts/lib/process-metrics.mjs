/**
 * Process-tree resource measurement.
 *
 * A build or test run is a tree (pnpm → node → tsc/esbuild/workers), so a single
 * process's RSS is not the pipeline's memory peak. This module samples the
 * whole tree while a child runs, keeps the peak SUM across the tree and the
 * peak of any one process, and reports wall-clock time and leftover processes.
 *
 * Measurement is available on POSIX (`ps -axo pid=,ppid=,rss=`, RSS in KiB) and
 * Windows (`Get-CimInstance Win32_Process`, WorkingSetSize in bytes). The
 * sampling interval is a tradeoff: 250 ms on POSIX catches most peaks without
 * distorting wall-clock time; Windows uses 500 ms because each sample starts a
 * PowerShell process. A peak can therefore be missed by up to one interval;
 * reports MUST state that limitation instead of treating the number as exact.
 *
 * @module scripts/lib/process-metrics
 */

import { execFile, spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { superviseTermination } from './process-supervisor.mjs'
import { resolveResourcePolicy } from './resource-policy.mjs'
import { nodeOptionsWith } from './node-options.mjs'

const IS_WINDOWS = process.platform === 'win32'
const POSIX_SAMPLE_MS = 250
const WINDOWS_SAMPLE_MS = 500

/**
 * Parse POSIX `ps -axo pid=,ppid=,stat=,rss=` output.
 * @param text - raw stdout.
 * @returns rows of `{ pid, ppid, rssBytes }`; RSS is converted from KiB.
 */
export function parsePosixProcessTable(text) {
  const rows = []
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s*$/u.exec(line)
    if (match === null) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), state: match[3], rssBytes: Number(match[4]) * 1024 })
  }
  return rows
}

/**
 * Parse the PowerShell table (`pid ppid workingset`).
 * @param text - raw stdout.
 * @returns rows of `{ pid, ppid, rssBytes }`.
 */
export function parseWindowsProcessTable(text) {
  const rows = []
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line)
    if (match === null) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssBytes: Number(match[3]) })
  }
  return rows
}

/**
 * Every pid in the subtree rooted at `rootPid`.
 * @param rows - a process table.
 * @param rootPid - the root.
 * @returns the root plus every transitive descendant that still appears.
 */
export function descendantPids(rows, rootPid) {
  const children = new Map()
  for (const row of rows) {
    const list = children.get(row.ppid) ?? []
    list.push(row.pid)
    children.set(row.ppid, list)
  }
  const found = new Set()
  const queue = [rootPid]
  while (queue.length > 0) {
    const pid = queue.pop()
    if (found.has(pid)) continue
    found.add(pid)
    for (const child of children.get(pid) ?? []) queue.push(child)
  }
  return found
}

/**
 * Peak RSS of one tree sample.
 * @param rows - a process table.
 * @param rootPid - tree root.
 * @returns `{ pids, treeRssBytes, processRssBytes }`.
 */
export function summarizeProcessTable(rows, rootPid) {
  const pids = descendantPids(rows, rootPid)
  let treeRssBytes = 0
  let processRssBytes = 0
  for (const row of rows) {
    if (!pids.has(row.pid)) continue
    treeRssBytes += row.rssBytes
    processRssBytes = Math.max(processRssBytes, row.rssBytes)
  }
  return { pids: [...pids], treeRssBytes, processRssBytes }
}

function readPosixTable() {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-axo', 'pid=,ppid=,stat=,rss='], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(parsePosixProcessTable(stdout))
    })
  })
}

function readWindowsTable() {
  const command = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }'
  const encoded = Buffer.from(command, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        if (error) reject(error)
        else resolve(parseWindowsProcessTable(stdout))
      })
  })
}

/**
 * Read the current process table.
 * @returns rows of `{ pid, ppid, rssBytes }`.
 */
export function readProcessTable() {
  return IS_WINDOWS ? readWindowsTable() : readPosixTable()
}

function isAlive(pid, state) {
  if (state?.startsWith('Z')) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Kill one process (best effort); never throws.
 * @param pid - target pid.
 * @param signal - POSIX signal.
 */
export function killProcess(pid, signal = 'SIGTERM') {
  try {
    process.kill(pid, signal)
  } catch {
    // Already gone or not ours.
  }
}

/**
 * Run a child while sampling its process tree.
 *
 * `stdio` defaults to `inherit`, so the caller's log is unchanged. The child is
 * detached on POSIX solely to own a process group; `cleanup` (the policy
 * default) kills processes this run observed that outlived their parent.
 *
 * @param command - executable.
 * @param args - argv.
 * @param options - `{ cwd, env, stdio, intervalMs, cleanup, shell }`.
 * @returns measurement `{ exitCode, signal, wallMs, peakTreeRssBytes, peakProcessRssBytes, samples, cleanedProcesses, command }`.
 */
export async function runMeasured(command, args, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdio = 'inherit',
    intervalMs = IS_WINDOWS ? WINDOWS_SAMPLE_MS : POSIX_SAMPLE_MS,
    cleanup = true,
    graceMs = resolveResourcePolicy().cleanupGraceMs,
    shell = IS_WINDOWS && /\.cmd$/iu.test(command),
  } = options
  if (env.DSH_RESOURCE_MEASUREMENT_ACTIVE === '1') {
    const child = spawn(command, args, { cwd, env, stdio, detached: !IS_WINDOWS, windowsHide: true, shell })
    const [code, signal] = await once(child, 'close')
    return { exitCode: code ?? 1, signal, wallMs: 0, peakTreeRssBytes: null, peakProcessRssBytes: null, samples: 0, cleanedProcesses: [], observedProcesses: 0, residualProcesses: 0, sampleIntervalMs: intervalMs, nested: true, internalMetrics: { available: false, reason: 'outer measurement owns sampling' } }
  }
  const started = performance.now()
  const metricsRoot = mkdtempSync(join(tmpdir(), 'dsh-resource-'))
  const hook = fileURLToPath(new URL('./resource-metrics-hook.cjs', import.meta.url))
  const nodeOptions = [env.NODE_OPTIONS, `--require=${hook}`].filter(Boolean).join(' ')
  const trackingFile = join(metricsRoot, 'children')
  const trackingHook = fileURLToPath(new URL('./process-tracking-hook.cjs', import.meta.url))
  const child = spawn(command, args, {
    cwd,
    env: { ...env, DSH_RESOURCE_MEASUREMENT_ACTIVE: '1', NODE_OPTIONS: nodeOptionsWith({ NODE_OPTIONS: nodeOptions }, trackingHook), DSH_RESOURCE_METRICS_DIR: metricsRoot, DSH_PROCESS_TRACKING_FILE: trackingFile },
    stdio,
    detached: !IS_WINDOWS,
    windowsHide: true,
    shell,
  })
  if (child.pid === undefined) throw new Error(`[process-metrics] failed to spawn ${command}`)

  const observed = new Map()
  const descendants = new Map()
  const recordTracked = () => {
    try {
      for (const line of readFileSync(trackingFile, 'utf8').split('\n')) {
        const pid = Number(line.trim().split(/\s+/u)[0])
        if (Number.isInteger(pid) && pid > 0) observed.set(pid, (observed.get(pid) ?? 0) + 1)
      }
    } catch (error) { if (error?.code !== 'ENOENT') throw error }
  }
  let peakTreeRssBytes = 0
  let peakProcessRssBytes = 0
  let peakAtMs = 0
  let samples = 0
  let busy = false

  const sample = async () => {
    if (busy) return
    busy = true
    try {
      const rows = await readProcessTable()
      recordTracked()
      const summary = summarizeProcessTable(rows, child.pid)
      if (summary.pids.length === 0) return
      samples += 1
      if (summary.treeRssBytes > peakTreeRssBytes) peakAtMs = Math.round(performance.now() - started)
      peakTreeRssBytes = Math.max(peakTreeRssBytes, summary.treeRssBytes)
      peakProcessRssBytes = Math.max(peakProcessRssBytes, summary.processRssBytes)
      for (const pid of summary.pids) {
        if (pid !== child.pid) observed.set(pid, (observed.get(pid) ?? 0) + 1)
      }
      if (cleanup) for (const row of rows) if (summary.pids.has(row.pid)) descendants.set(row.pid, row)
    } catch {
      // A transient ps/PowerShell failure must not fail the measured command.
    } finally {
      busy = false
    }
  }

  await sample()
  const timer = setInterval(sample, intervalMs)

  const result = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  }).finally(() => clearInterval(timer))
  await sample()

  const cleanedProcesses = []
  let residualProcesses = 0
  if (cleanup && child.pid !== undefined) {
    recordTracked()
    const termination = await superviseTermination(child.pid, { graceMs, descendants: [...descendants.values()] })
    const residualCandidates = [...observed.keys()].filter(pid => isAlive(pid))
    const residualDeadline = Date.now() + graceMs
    while (residualCandidates.length > 0 && Date.now() < residualDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
      for (const pid of residualCandidates) if (!isAlive(pid)) cleanedProcesses.push(pid)
      residualCandidates.splice(0, residualCandidates.length, ...residualCandidates.filter(pid => isAlive(pid)))
    }
    for (const pid of residualCandidates) killProcess(pid, 'SIGKILL')
    // Residuals are measured after termination, not inferred from signals sent.
    try {
      const rows = await readProcessTable()
      const candidates = new Set([child.pid, ...observed.keys(), ...termination.survivors])
      for (const row of rows) if (descendants.has(row.ppid)) candidates.add(row.pid)
      residualProcesses = rows.filter(row => candidates.has(row.pid) && isAlive(row.pid, row.state)).length
    } catch {
      // An unavailable process table cannot justify a zero-residual claim.
      residualProcesses = observed.size + 1
    }
    if (!termination.ok && residualProcesses === 0) residualProcesses = termination.survivors.length || 1
  }

  const internal = readdirSync(metricsRoot).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(metricsRoot, name), 'utf8')))
  rmSync(metricsRoot, { recursive: true, force: true })
  const peak = field => internal.length === 0 ? null : Math.max(...internal.map(item => item[field]))
  return {
    command: [command, ...args].join(' '),
    exitCode: result.code ?? (result.signal === null ? 0 : 1),
    signal: result.signal,
    wallMs: Math.round(performance.now() - started),
    peakTreeRssBytes,
    peakProcessRssBytes,
    peakAtMs,
    samples,
    cleanedProcesses,
    observedProcesses: observed.size + 1,
    internalMetrics: {
      processes: internal.length,
      heapUsedBytes: peak('heapUsedBytes'),
      heapTotalBytes: peak('heapTotalBytes'),
      externalBytes: peak('externalBytes'),
      arrayBufferBytes: peak('arrayBufferBytes'),
      cpuMs: internal.reduce((sum, item) => sum + (item.cpuMs ?? 0), 0),
    },
    residualProcesses,
    sampleIntervalMs: intervalMs,
  }
}

/**
 * Format a byte count for reports.
 * @param bytes - value.
 * @returns e.g. `123.4 MiB`.
 */
export function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
