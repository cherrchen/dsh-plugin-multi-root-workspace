/**
 * Owned POSIX process-group teardown and Windows process-tree teardown.
 * @module scripts/lib/process-supervisor
 */

import { execFile } from 'node:child_process'
import { resolveResourcePolicy } from './resource-policy.mjs'

const WINDOWS = process.platform === 'win32'

function exec(file, args, timeout = 10_000) {
  return new Promise((resolveResult, reject) => {
    execFile(file, args, { windowsHide: true, timeout }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${file} exited ${error.code ?? error.message}: ${stderr || stdout}`.trim()))
      else resolveResult(stdout)
    })
  })
}

/** Zombies have already exited; signal 0 alone incorrectly counts them as live. */
export function processSurvivor(pid, state) {
  if (!Number.isInteger(pid) || pid <= 0 || state?.startsWith('Z')) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

function processRows(text, windows = false) {
  return text.split(/\r?\n/u).map(line => line.trim().split(/\s+/u)).filter(columns => columns.length === 4 || (windows && columns.length === 3)).map(columns => ({
    pid: Number(columns[0]), ppid: Number(columns[1]),
    pgid: windows ? 0 : Number(columns[2]),
    rssBytes: windows ? Number(columns[2]) : 0,
    createdAtMs: windows && columns.length >= 4 ? Number(columns[3]) : 0,
    state: windows ? '' : columns[3],
  })).filter(row => Number.isInteger(row.pid) && row.pid > 0 && Number.isInteger(row.ppid) && Number.isInteger(row.pgid) && (windows ? Number.isFinite(row.rssBytes) && Number.isFinite(row.createdAtMs) : row.state.length > 0))
}

/**
 * Return descendants currently owned by this supervisor, never an unrelated pid.
 *
 * Windows exposes no process-group id, and a dead parent's PID can be reused by
 * an unrelated process while older children keep the same ParentProcessId. The
 * optional `notBeforeMs` bound filters rows created before this owner started;
 * rows whose creation time cannot be read stay eligible so cleanup fails safe.
 */
export async function ownedDescendants(rootPid, { notBeforeMs = 0 } = {}) {
  if (WINDOWS) {
    const query = `$ErrorActionPreference='Stop'; $root=${rootPid}; $all=Get-CimInstance Win32_Process; $ids=@($root); $changed=$true; while($changed){$changed=$false; foreach($p in $all){if($ids -contains $p.ParentProcessId -and $ids -notcontains $p.ProcessId){$ids+=$p.ProcessId; $changed=$true}}}; $all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object { $created=0; if ($_.CreationDate -ne $null) { $created=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize) $created" }`
    const encoded = Buffer.from(query, 'utf16le').toString('base64')
    let output
    try {
      output = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded])
    } catch {
      // A host whose PowerShell cannot evaluate CreationDate keeps the original
      // query rather than failing every later cleanup.
      const legacy = `$root=${rootPid}; $all=Get-CimInstance Win32_Process; $ids=@($root); $changed=$true; while($changed){$changed=$false; foreach($p in $all){if($ids -contains $p.ParentProcessId -and $ids -notcontains $p.ProcessId){$ids+=$p.ProcessId; $changed=$true}}}; $all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }`
      const legacyEncoded = Buffer.from(legacy, 'utf16le').toString('base64')
      output = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', legacyEncoded])
    }
    const rows = processRows(output, true)
    if (notBeforeMs <= 0) return rows
    const lowerBound = notBeforeMs - 1000
    return rows.filter(row => row.pid === rootPid || row.createdAtMs === 0 || row.createdAtMs >= lowerBound)
  }
  const { stdout } = await new Promise((resolveResult, reject) => execFile('ps', ['-axo', 'pid=,ppid=,pgid=,stat='], { maxBuffer: 8 * 1024 * 1024 }, (error, output) => error ? reject(error) : resolveResult({ stdout: output })))
  const rows = processRows(stdout)
  const children = new Map()
  for (const row of rows) {
    const list = children.get(row.ppid) ?? []
    list.push(row)
    children.set(row.ppid, list)
  }
  const result = []
  const queue = [rootPid]
  const seen = new Set()
  while (queue.length) {
    const pid = queue.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    const row = rows.find(item => item.pid === pid)
    if (row) result.push(row)
    for (const child of children.get(pid) ?? []) queue.push(child.pid)
  }
  return result
}

/**
 * Terminate only the owned tree. POSIX signals the owned process group and any
 * descendants observed before the root exited. Windows records descendants and
 * uses a checked `taskkill /t /f` fallback.
 *
 * @param rootPid - owned root process id (process-group id on POSIX).
 * @param options - `{ graceMs, platform, descendants, notBeforeMs }`.
 * @returns `{ ok, survivors, reason? }`; zombies are not survivors.
 */
export async function superviseTermination(rootPid, { graceMs = resolveResourcePolicy().cleanupGraceMs, platform = process.platform, descendants = [], notBeforeMs = 0 } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return { ok: false, reason: 'invalid-pid', survivors: [] }
  if (!Number.isFinite(graceMs) || graceMs < 0) return { ok: false, reason: 'invalid-grace', survivors: [] }
  if (platform !== 'win32') {
    const failures = []
    let readFailed = false
    const tracked = new Map(descendants.filter(row => Number.isInteger(row.pid) && row.pid > 0).map(row => [row.pid, row]))
    const refresh = rows => {
      const children = new Map()
      for (const row of rows ?? []) {
        const list = children.get(row.ppid) ?? []
        list.push(row)
        children.set(row.ppid, list)
      }
      const queue = [rootPid]
      const seen = new Set()
      while (queue.length > 0) {
        const pid = queue.pop()
        if (seen.has(pid)) continue
        seen.add(pid)
        for (const row of children.get(pid) ?? []) {
          tracked.set(row.pid, row)
          queue.push(row.pid)
        }
      }
    }
    const read = async () => {
      try {
        const { stdout } = await new Promise((resolveResult, reject) => execFile('ps', ['-axo', 'pid=,ppid=,pgid=,stat='], { maxBuffer: 8 * 1024 * 1024 }, (error, output) => error ? reject(error) : resolveResult({ stdout: output })))
        const rows = processRows(stdout)
        refresh(rows)
        return rows
      } catch (error) { readFailed = true; failures.push(error); return null }
    }
    let rows = await read()
    if (rows === null) return { ok: false, reason: failures[0].message, survivors: [] }
    for (const row of rows) if (row.ppid === rootPid) tracked.set(row.pid, row)
    const liveRows = () => new Map((rows ?? []).map(row => [row.pid, row]))
     const signal = (target, value) => {
      try { process.kill(target, value) } catch { /* Recheck actual survivors below. */ }
    }
    const groupLive = () => {
      const members = (rows ?? []).filter(row => row.pgid === rootPid && processSurvivor(row.pid, row.state))
      if (members.length > 0) return true
      const observedGroup = (rows ?? []).some(row => row.pgid === rootPid)
      if (observedGroup) return false
      try { process.kill(-rootPid, 0); return true } catch (error) {
        if (error?.code === 'ESRCH') return false
        if (error?.code === 'EPERM') return true
        failures.push(error)
        return true
      }
    }
    const live = () => [...new Set([...(rows ?? []).filter(row => row.pgid === rootPid).map(row => row.pid), ...tracked.keys()])].filter(pid => processSurvivor(pid, liveRows().get(pid)?.state))
     let survivors = live()
     if (survivors.length === 0 && !groupLive()) {
       // A root that already exited may have left a detached child behind. The
       // owned process group is still valid, but a zombie group cannot contain
       // a live child; discover any remaining members before returning.
       const fresh = await read()
       if (fresh !== null) rows = fresh
       survivors = live()
       if (survivors.length === 0 && !groupLive()) return { ok: true, survivors: [] }
     }
    signal(-rootPid, 'SIGTERM')
    for (const pid of tracked.keys()) signal(pid, 'SIGTERM')
    const deadline = Date.now() + graceMs
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
      const fresh = await read()
      if (fresh !== null) rows = fresh
      survivors = live()
      if (survivors.length === 0 && !groupLive()) break
    }
    // Escaped descendants no longer belong to the root's process group.
    for (const pid of survivors) signal(pid, 'SIGTERM')
    const killDeadline = Date.now() + graceMs
    while (survivors.length > 0 && Date.now() < killDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
      const fresh = await read()
      if (fresh !== null) rows = fresh
      survivors = live()
    }
    if (survivors.length > 0 || groupLive()) {
      signal(-rootPid, 'SIGKILL')
      for (const pid of survivors) signal(pid, 'SIGKILL')
    }
    const finalDeadline = Date.now() + graceMs
    while (true) {
      const fresh = await read()
      if (fresh !== null) rows = fresh
      survivors = live()
      if (Date.now() >= finalDeadline || (survivors.length === 0 && !groupLive())) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const reason = failures[0]?.message
    return { ok: survivors.length === 0 && !groupLive() && !readFailed, survivors, ...(reason ? { reason } : {}) }
  }
  const observed = new Map()
  for (const row of descendants) {
    if (!Number.isInteger(row?.pid) || row.pid <= 0) continue
    if (notBeforeMs > 0 && Number.isFinite(row.createdAtMs) && row.createdAtMs > 0 && row.createdAtMs < notBeforeMs - 1000) continue
    observed.set(row.pid, row)
  }
  for (const row of await ownedDescendants(rootPid, { notBeforeMs })) observed.set(row.pid, row)
  const owned = [...observed.values()]
  if (owned.length === 0) return { ok: true, survivors: [] }
  // A Windows Job Object is only available for shell commands. For direct
  // children, kill the owned tree from the root while it is live and then any
  // remaining owned pid directly: taskkill on an already-exited root fails
  // even when its descendants are still alive and addressable by their own PID.
  const targetSet = new Set(owned.map(row => row.pid))
  const targets = [
    ...(targetSet.has(rootPid) ? [rootPid] : []),
    ...[...targetSet].filter(pid => pid !== rootPid),
  ]
  for (const pid of targets) {
    if (!processSurvivor(pid)) continue
    try {
      await exec('taskkill.exe', ['/pid', String(pid), '/t', '/f'])
    } catch {
      // The pid may exit between the check and taskkill; survivors decide below.
    }
  }
  const survivors = []
  const deadline = Date.now() + graceMs
  do {
    survivors.length = 0
    for (const pid of targets) if (processSurvivor(pid)) survivors.push(pid)
    if (survivors.length === 0) break
    await new Promise(resolve => setTimeout(resolve, 50))
  } while (Date.now() < deadline)
  return { ok: survivors.length === 0, survivors }
}
