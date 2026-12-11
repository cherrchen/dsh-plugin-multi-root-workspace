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

const IS_WINDOWS = process.platform === 'win32'
const POSIX_SAMPLE_MS = 250
const WINDOWS_SAMPLE_MS = 500

/**
 * Parse POSIX `ps -axo pid=,ppid=,rss=` output.
 * @param text - raw stdout.
 * @returns rows of `{ pid, ppid, rssBytes }`; RSS is converted from KiB.
 */
export function parsePosixProcessTable(text) {
  const rows = []
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line)
    if (match === null) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssBytes: Number(match[3]) * 1024 })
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
    execFile('ps', ['-axo', 'pid=,ppid=,rss='], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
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

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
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
    shell = IS_WINDOWS && /\.cmd$/iu.test(command),
  } = options
  const started = performance.now()
  const child = spawn(command, args, {
    cwd,
    env,
    stdio,
    detached: !IS_WINDOWS,
    windowsHide: true,
    shell,
  })
  if (child.pid === undefined) throw new Error(`[process-metrics] failed to spawn ${command}`)

  const observed = new Map()
  let peakTreeRssBytes = 0
  let peakProcessRssBytes = 0
  let samples = 0
  let busy = false

  const sample = async () => {
    if (busy) return
    busy = true
    try {
      const rows = await readProcessTable()
      const summary = summarizeProcessTable(rows, child.pid)
      if (summary.pids.length === 0) return
      samples += 1
      peakTreeRssBytes = Math.max(peakTreeRssBytes, summary.treeRssBytes)
      peakProcessRssBytes = Math.max(peakProcessRssBytes, summary.processRssBytes)
      for (const pid of summary.pids) {
        if (pid !== child.pid) observed.set(pid, (observed.get(pid) ?? 0) + 1)
      }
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
  if (cleanup) {
    // Only processes observed as descendants are candidates. A pid can have
    // been reused by an unrelated process between samples; the window is a
    // few hundred milliseconds, so cleanup stays conservative: SIGTERM, then a
    // single SIGKILL after a short grace period.
    const survivors = [...observed.keys()].filter(pid => isAlive(pid))
    for (const pid of survivors) killProcess(pid, 'SIGTERM')
    if (survivors.length > 0) {
      await new Promise(resolve => setTimeout(resolve, 250))
      for (const pid of survivors) {
        if (!isAlive(pid)) continue
        killProcess(pid, 'SIGKILL')
        cleanedProcesses.push(pid)
      }
    }
  }

  return {
    command: [command, ...args].join(' '),
    exitCode: result.code ?? (result.signal === null ? 0 : 1),
    signal: result.signal,
    wallMs: Math.round(performance.now() - started),
    peakTreeRssBytes,
    peakProcessRssBytes,
    samples,
    cleanedProcesses,
    observedProcesses: observed.size + 1,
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
