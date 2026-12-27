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

import { execFile } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { runCommand } from './spawn-child.mjs'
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
 *   The optional internal onSample observer receives a frozen copy of this
 *   sample's tree PIDs only. It never contributes cleanup or measurement data.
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
  const timeoutMs = options.timeoutMs ?? resolveResourcePolicy().timeoutMs
  if (env.DSH_RESOURCE_MEASUREMENT_ACTIVE === '1') {
    const { code, signal } = await runCommand(command, args, { cwd, env, stdio, shell, cleanup, graceMs, timeoutMs })
    return { exitCode: code, signal, wallMs: 0, peakTreeRssBytes: null, peakProcessRssBytes: null, samples: 0, cleanedProcesses: [], observedProcesses: 0, residualProcesses: null, sampleIntervalMs: intervalMs, nested: true, internalMetrics: { available: false, reason: 'outer measurement owns sampling' } }
  }
  const started = performance.now()
  const metricsRoot = mkdtempSync(join(tmpdir(), 'dsh-resource-'))
  const hook = fileURLToPath(new URL('./resource-metrics-hook.cjs', import.meta.url))
  const observed = new Set()
  const cleanedProcesses = []
  const failures = []
  let peakTreeRssBytes = 0
  let peakProcessRssBytes = 0
  let peakAtMs = 0
  let samples = 0
  let residualProcesses = null
  let timer, sampling, result, internal
  // A sample is never authority to signal a PID. The same Supervisor verifies
  // cleanup for normal exits, cancellation, timeouts and Windows Jobs.
  const onSpawn = child => {
    if (child.pid === undefined) return
    observed.add(child.pid)
    const sample = () => {
      if (sampling !== undefined) return
      sampling = readProcessTable().then(rows => {
        if (!rows.some(row => row.pid === child.pid)) return
        const summary = summarizeProcessTable(rows, child.pid)
        samples += 1
        if (summary.treeRssBytes > peakTreeRssBytes) peakAtMs = Math.round(performance.now() - started)
        peakTreeRssBytes = Math.max(peakTreeRssBytes, summary.treeRssBytes)
        peakProcessRssBytes = Math.max(peakProcessRssBytes, summary.processRssBytes)
        for (const pid of summary.pids) observed.add(pid)
        if (options.onSample && failures.length === 0) {
          // Keep observer failures distinct from a missed table read. Finish
          // supervising the command and drain the sample before surfacing them.
          return Promise.resolve()
            .then(() => options.onSample(Object.freeze([...summary.pids])))
            .catch(error => { failures.push(error) })
        }
      }).catch(() => {
        // A missing sample cannot count as a measured peak.
      }).finally(() => { sampling = undefined })
    }
    sample()
    timer = setInterval(sample, intervalMs)
  }
  try {
    result = await runCommand(command, args, {
      cwd, stdio, shell, cleanup, graceMs, timeoutMs, onSpawn,
      env: { ...env, DSH_RESOURCE_MEASUREMENT_ACTIVE: '1', NODE_OPTIONS: nodeOptionsWith(env, hook), DSH_RESOURCE_METRICS_DIR: metricsRoot },
      onCleanup: report => {
        for (const pid of report.observed) observed.add(pid)
        cleanedProcesses.push(...report.cleaned)
        residualProcesses = report.residual
      },
    })
    if (IS_WINDOWS && result.cleanupVerified) residualProcesses = 0
    internal = readdirSync(metricsRoot).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(metricsRoot, name), 'utf8')))
  } catch (error) {
    failures.push(error)
  } finally {
    clearInterval(timer)
    await sampling
    rmSync(metricsRoot, { recursive: true, force: true })
  }
  if (failures.length > 1) throw new AggregateError(failures, 'Measurement and sample observer failed')
  if (failures.length === 1) throw failures[0]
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
    observedProcesses: observed.size,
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
