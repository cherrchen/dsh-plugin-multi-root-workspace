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

function elapsedSeconds(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(text)
  if (match === null) return undefined
  const values = [match[1] ?? '0', match[2] ?? '0', match[3], match[4]].map(Number)
  if (!values.every(Number.isFinite)) return undefined
  return values[0] * 86400 + values[1] * 3600 + values[2] * 60 + values[3]
}

function processRows(text, windows = false) {
  const now = Date.now()
  return text.split(/\r?\n/u).map(line => line.trim().split(/\s+/u))
    .filter(columns => windows ? (columns.length === 4 || columns.length === 3) : columns.length === 5)
    .map(columns => {
      const elapsed = windows ? undefined : elapsedSeconds(columns[4])
      const createdAtMs = windows && columns.length >= 4 ? Number(columns[3]) : 0
      return {
        pid: Number(columns[0]), ppid: Number(columns[1]),
        pgid: windows ? 0 : Number(columns[2]),
        rssBytes: windows ? Number(columns[2]) : 0,
        createdAtMs,
        startedAtMs: windows ? createdAtMs : elapsed === undefined ? 0 : now - elapsed * 1000,
        state: windows ? '' : columns[3],
      }
    }).filter(row => Number.isInteger(row.pid) && row.pid > 0
      && Number.isInteger(row.ppid) && Number.isInteger(row.pgid)
      && (windows ? Number.isFinite(row.rssBytes) && Number.isFinite(row.createdAtMs) : row.state.length > 0))
}

async function readPosixRows() {
  const { promise, resolve, reject } = Promise.withResolvers()
  execFile(
    'ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime='], { maxBuffer: 8 * 1024 * 1024 },
    (error, output) => error ? reject(error) : resolve(output),
  )
  return processRows(await promise)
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
    return rows.filter(row => row.createdAtMs === 0 || row.createdAtMs >= lowerBound)
  }
  const rows = await readPosixRows()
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
 * descendants observed before the root exited. Windows kills the live root tree
 * with `taskkill /t /f` only when the start-time snapshot still contains the
 * root; an already-exited root's ambiguous WMI rows are left to Job Objects.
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
    const startToleranceMs = 2000
    const rootStartedAtMs = descendants.find(row => row.pid === rootPid)?.startedAtMs
      ?? (notBeforeMs > 0 ? notBeforeMs : 0)
    const matchesStart = (left, right) => left <= 0 || right <= 0 || Math.abs(left - right) <= startToleranceMs
    const rootMatches = rows => {
      const row = (rows ?? []).find(item => item.pid === rootPid)
      return row !== undefined && matchesStart(rootStartedAtMs, row.startedAtMs ?? 0)
    }
    const tracked = new Map(descendants
      .filter(row => Number.isInteger(row.pid) && row.pid > 0)
      .map(row => [row.pid, { ...row }]))
    const refresh = rows => {
      const children = new Map()
      for (const row of rows ?? []) {
        const list = children.get(row.ppid) ?? []
        list.push(row)
        children.set(row.ppid, list)
      }
      const queue = rootMatches(rows) ? [rootPid] : []
      const seen = new Set()
      while (queue.length > 0) {
        const pid = queue.pop()
        if (seen.has(pid)) continue
        seen.add(pid)
        for (const row of children.get(pid) ?? []) {
          if (!tracked.has(row.pid)) tracked.set(row.pid, row)
          queue.push(row.pid)
        }
      }
      const byPid = new Map((rows ?? []).map(row => [row.pid, row]))
      for (const [pid, metadata] of tracked) {
        const row = byPid.get(pid)
        if (row === undefined) continue
        if (!matchesStart(metadata.startedAtMs ?? 0, row.startedAtMs ?? 0)) tracked.delete(pid)
      }
    }
    const read = async () => {
      try {
        const rows = await readPosixRows()
        refresh(rows)
        return rows
      } catch (error) { readFailed = true; failures.push(error); return null }
    }
    let rows = await read()
    if (rows === null) return { ok: false, reason: failures[0].message, survivors: [] }
    if (rootMatches(rows)) for (const row of rows) {
      if (row.ppid === rootPid && !tracked.has(row.pid)) tracked.set(row.pid, row)
    }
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
    const live = () => [...new Set([...(rows ?? []).filter(row => row.pgid === rootPid).map(row => row.pid), ...tracked.keys()])].filter(pid => {
      const row = liveRows().get(pid)
      const metadata = tracked.get(pid)
      if (row !== undefined && metadata !== undefined
        && !matchesStart(metadata.startedAtMs ?? 0, row.startedAtMs ?? 0)) {
        tracked.delete(pid)
        return false
      }
      return processSurvivor(pid, row?.state)
    })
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
  // A missing Windows root cannot own a newly observed tree. Avoid a costly
  // CIM query in that case. Permission and other errors still need the snapshot.
  try { process.kill(rootPid, 0) } catch (error) {
    if (error?.code === 'ESRCH') return { ok: true, survivors: [] }
  }
  const owned = await ownedDescendants(rootPid, { notBeforeMs })
  const rootRow = owned.find(row => row.pid === rootPid)
  // When the root has already exited, any remaining rows are claims about
  // descendants that Windows cannot attribute safely: a dead parent's PID can
  // be reused while older children keep the same ParentProcessId. Do not turn
  // that ambiguous snapshot into failures or terminate unrelated processes;
  // enclosing Job Objects reap anything left behind when the step ends.
  if (rootRow === undefined) return { ok: true, survivors: [] }
  // The root is still live (timeout, abort or a slow exit): kill its tree and
  // verify the root itself terminates within the grace period.
  try {
    await exec('taskkill.exe', ['/pid', String(rootPid), '/t', '/f'])
  } catch {
    // The root may exit between the snapshot and taskkill; the check below decides.
  }
  const deadline = Date.now() + graceMs
  do {
    if (!processSurvivor(rootPid)) return { ok: true, survivors: [] }
    await new Promise(resolve => setTimeout(resolve, 50))
  } while (Date.now() < deadline)
  return { ok: false, reason: 'root process survived taskkill', survivors: [rootPid] }
}
