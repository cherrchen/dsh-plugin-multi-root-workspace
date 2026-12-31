/**
 * Owned POSIX process-group teardown and Windows process-tree teardown.
 * @module scripts/lib/process-supervisor
 */

import { execFile } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import { resolveResourcePolicy } from './resource-policy.mjs'

const WINDOWS = process.platform === 'win32'
const OWNER = Symbol('process-owner')
const ROOT = Symbol('root-child')
const HOOK = Symbol('process-hook')
const LINUX = process.platform === 'linux'
let namespace
function pidNamespace() {
  return namespace ??= readlinkSync('/proc/self/ns/pid')
}
const START_TOLERANCE_MS = 2000 // ps etime has whole-second granularity.

/** Parse complete records from this run's private hook only. */
export function* trackedSpawns(text, rootPid, final = false) {
  const end = text.lastIndexOf('\n') + 1
  if (final && end !== text.length) throw new Error('[process] incomplete tracking record')
  for (let offset = 0; offset < end;) {
    const next = text.indexOf('\n', offset)
    const line = text.slice(offset, next)
    offset = next + 1
    const match = /^(\d+) (\d+) (\d+) (-|pid:\[\d{1,20}\]:\d{1,20})$/u.exec(line)
    if (match === null) throw new Error('[process] malformed tracking record')
    const [pid, startedAtMs, ppid] = match.slice(1, 4).map(Number)
    const birth = match[4]
    if (![pid, startedAtMs, ppid].every(n => Number.isSafeInteger(n) && n > 0) ||
        pid > 2_147_483_647 || ppid > 2_147_483_647 || (birth === '-') === LINUX) throw new Error('[process] invalid tracking identity')
    yield { pid, ppid, startedAtMs, birth, [OWNER]: rootPid, [HOOK]: true }
  }
}

function kernelBirth(pid, ppid) {
  let stat
  try {
    stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    // A reaped process can disappear after procfs open but before read.
    // A live (possibly reused) PID or an inconclusive probe must retain the
    // original error. Never retry against a replacement process.
    if (error?.code === 'ESRCH' && error.syscall === 'read') {
      try { process.kill(pid, 0) } catch (probe) {
        if (probe?.code === 'ESRCH' && probe.syscall === 'kill') return undefined
      }
    }
    throw error
  }
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
  if (ppid !== undefined && Number(fields[1]) !== ppid) return undefined
  if (!/^\d{1,20}$/u.test(fields[19])) throw new Error('[process] missing kernel birth')
  return pidNamespace() + ':' + fields[19]
}

function matchesBirth(metadata) {
  return !LINUX || metadata.birth === kernelBirth(metadata.pid)
}

function ownedRow(rootPid, row) {
  if (!LINUX) return { ...row, [OWNER]: rootPid }
  // Recheck the parent when converting a ps row to a retained observation.
  const birth = kernelBirth(row.pid, row.ppid)
  return birth && { ...row, birth, [OWNER]: rootPid }
}

/** Bind a fresh ChildProcess to its owner before the first asynchronous ps. */
export function rememberRoot(observed, child, startedAtMs) {
  const pid = child.pid
  if (observed.has(pid)) throw new Error('[process] root was already bound')
  const root = { pid, ppid: process.pid, startedAtMs, [OWNER]: pid, [ROOT]: child }
  // Even an immediate exit which leaves no /proc record must not permit a
  // later observation to supply a different root with the same number.
  if (LINUX) root.birth = kernelBirth(pid, root.ppid)
  observed.set(pid, Object.freeze(root))
}

function matchesRoot(root, identity) {
  if (!root || !identity || root.pid !== identity.pid || root.ppid !== identity.ppid) return false
  const child = identity[ROOT]
  if (child && (child.pid !== root.pid || child.exitCode !== null || child.signalCode !== null)) return false
  return LINUX
    ? !!identity.birth && kernelBirth(root.pid, root.ppid) === identity.birth
    : Math.abs(identity.startedAtMs - root.startedAtMs) <= START_TOLERANCE_MS
}

/** Keep a hook's precise timestamp over ps etime, and compare Linux births
 * before comparing wall times. Reading an earlier prefix cannot regress it. */
export function rememberOwned(observed, rootPid, row) {
  if (row?.[OWNER] !== rootPid || row.pid === rootPid || !(row.startedAtMs > 0)) return
  if (LINUX && !row.birth?.startsWith(pidNamespace() + ':')) return
  const previous = observed.get(row.pid)
  if (previous) {
    if (LINUX && row.birth !== previous.birth) {
      if (BigInt(row.birth.split(':').at(-1)) <= BigInt(previous.birth.split(':').at(-1))) return
    } else if (!row[HOOK] || (previous[HOOK] && previous.startedAtMs >= row.startedAtMs)) {
      return
    }
  }
  observed.set(row.pid, row)
}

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
export async function ownedDescendants(rootPid, { notBeforeMs = 0, rootIdentity } = {}) {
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
  const root = rows.find(row => row.pid === rootPid)
  if (!root || (rootIdentity && !matchesRoot(root, rootIdentity)) ||
    (notBeforeMs > 0 && !rootIdentity)) return []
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
    const owned = row && ownedRow(rootPid, row)
    if (!owned) continue
    result.push(owned)
    for (const child of children.get(pid) ?? []) queue.push(child.pid)
  }
  return !rootIdentity || matchesRoot(root, rootIdentity) ? result : []
}

/**
 * Terminate only the owned tree. POSIX signals the owned process group and any
 * descendants proven by the tree or private hook. Windows kills the live root tree
 * with `taskkill /t /f` only when the start-time snapshot still contains the
 * root; an already-exited root's ambiguous WMI rows are left to Job Objects.
 *
 * @param rootPid - owned root process id (process-group id on POSIX).
 * @param options - `{ graceMs, platform, descendants, notBeforeMs, refreshDescendants }`.
 * @returns `{ ok, survivors, reason? }`; zombies are not survivors.
 */
export async function superviseTermination(rootPid, { graceMs = resolveResourcePolicy().cleanupGraceMs, platform = process.platform, descendants = [], notBeforeMs = 0, refreshDescendants } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return { ok: false, reason: 'invalid-pid', survivors: [] }
  if (!Number.isFinite(graceMs) || graceMs < 0) return { ok: false, reason: 'invalid-grace', survivors: [] }
  if (platform !== 'win32') {
    let readFailure
    const tracked = new Map()
    for (const row of descendants) rememberOwned(tracked, rootPid, row)
    let rootIdentity = descendants.find(row => row[ROOT] && row[OWNER] === rootPid && row.pid === rootPid)
    let rootGone = false, rootConflict = false
    const cleaned = new Set()
    let group = [], survivors = [], groupObserved = false
    const refresh = async () => {
      group = []
      survivors = []
      try {
        // Merge before sampling so new records undergo the same live
        // identity and ancestry checks as the initial set.
        if (rootGone && refreshDescendants) {
          for (const row of refreshDescendants()) rememberOwned(tracked, rootPid, row)
        }
        // Every sample passes the same integrity gate: a table without this
        // supervisor's own row proves nothing, so no signal or cleanup
        // judgement may be based on it.
        const takeSample = async () => {
          const sample = await readPosixRows()
          const sampleByPid = new Map(sample.map(row => [row.pid, row]))
          if (!sampleByPid.has(process.pid)) throw new Error('[process] incomplete process snapshot')
          return { rows: sample, byPid: sampleByPid }
        }
        let { rows, byPid } = await takeSample()
        let root = byPid.get(rootPid)
        // A signal-0 probe proves the number is bound, not that the root
        // survived: a PID recycled after this snapshot is live yet absent.
        // Judge it by one fresh sample; a number still bound after a second
        // missing sample means the process table itself cannot be trusted.
        // When that fresh sample contains the root it becomes the only
        // table for group and descendant inference; rows from two samples
        // are never mixed.
        if (!root && rootIdentity && processSurvivor(rootPid)) {
          const resampled = await takeSample()
          root = resampled.byPid.get(rootPid)
          if (!root && processSurvivor(rootPid)) throw new Error('[process] live root missing from snapshot')
          if (root) {
            rows = resampled.rows
            byPid = resampled.byPid
          }
        }
        const rootLive = root && processSurvivor(rootPid, root.state)
        if (!rootLive) rootGone = true
        // Direct group callers have no ChildProcess. Bind their first live
        // snapshot once. A managed launch must have its original handle.
        if (rootLive && !rootGone && !rootIdentity && !notBeforeMs) rootIdentity = ownedRow(rootPid, root)
        const rootMatches = rootLive && !rootGone && !rootConflict && matchesRoot(root, rootIdentity)
        if (rootLive && !rootMatches) {
          rootConflict = true
          readFailure ??= new Error('[process] root identity changed')
        }
        // The original group may outlive its leader. Once a replacement
        // leader has been observed even its group is ineligible.
        groupObserved = rootConflict || rows.some(row => row.pgid === rootPid)
        if (!rootConflict) {
          group = rows.filter(row => row.pgid === rootPid && processSurvivor(row.pid, row.state))
        }
        if (rootMatches) {
          const children = new Map()
          for (const row of rows) {
            const list = children.get(row.ppid) ?? []
            list.push(row)
            children.set(row.ppid, list)
          }
          const pending = [root]
          const seen = new Set()
          for (const row of pending) {
            if (seen.has(row.pid)) continue
            seen.add(row.pid)
            const owned = ownedRow(rootPid, row)
            if (!owned) continue
            rememberOwned(tracked, rootPid, owned)
            for (const child of children.get(row.pid) ?? []) pending.push(child)
          }
        }
        const live = new Set(group.map(row => row.pid))
        if (rootMatches) live.add(rootPid)
        const verifyTracked = (pid, metadata, row) => {
          if (!row.startedAtMs || !metadata.startedAtMs) throw new Error('[process] missing process start identity')
          if (Math.abs(metadata.startedAtMs - row.startedAtMs) > START_TOLERANCE_MS || !matchesBirth(metadata)) {
            tracked.delete(pid)
            return
          }
          if (!LINUX && metadata.ppid !== row.ppid && row.ppid !== 1 && !tracked.has(row.ppid)) {
            throw new Error('[process] process ancestry changed without a verifiable birth')
          }
          live.add(pid)
        }
        const missing = []
        for (const [pid, metadata] of tracked) {
          const row = byPid.get(pid)
          // An old hook PID, even a numerically live one, never suffices.
          if (!processSurvivor(pid, row?.state)) continue
          if (row === undefined) missing.push([pid, metadata])
          else verifyTracked(pid, metadata, row)
        }
        // A bound but absent number may be a spawn still entering the table
        // or a PID recycled after the snapshot rather than a live owned
        // process. One fresh sample taken after the probes decides under
        // the same integrity gate; a number still bound after a second
        // missing sample means the process table itself cannot be trusted.
        if (missing.length > 0) {
          const resampled = (await takeSample()).byPid
          for (const [pid, metadata] of missing) {
            const row = resampled.get(pid)
            if (row === undefined) {
              if (processSurvivor(pid) && matchesBirth(metadata)) {
                throw new Error('[process] live owned process missing from snapshot')
              }
            } else if (processSurvivor(pid, row.state)) {
              verifyTracked(pid, metadata, row)
            }
          }
        }
        survivors = [...live]
        return true
      } catch (error) {
        readFailure ??= error
        return false
      }
    }
    const groupLive = () => {
      if (groupObserved) return group.length > 0
      try { process.kill(-rootPid, 0); return true } catch (error) {
        if (error?.code !== 'ESRCH') readFailure ??= error
        return false
      }
    }
    const send = (signal, newlyObservedOnly = false) => {
      const deliver = pid => {
        try { return process.kill(pid, signal) } catch { return false }
      }
      const inGroup = new Set(group.map(row => row.pid))
      const waiting = newlyObservedOnly ? new Set(survivors) : undefined
      if (!newlyObservedOnly && group.length && deliver(-rootPid)) for (const pid of inGroup) cleaned.add(pid)
      for (const pid of survivors) {
        const identity = pid === rootPid ? rootIdentity : tracked.get(pid)
        // A TERM handler may still be waiting for its child to initialise.
        if (newlyObservedOnly && (cleaned.has(pid) || waiting.has(identity?.ppid))) continue
        if (!inGroup.has(pid) && matchesBirth(identity) && deliver(pid)) cleaned.add(pid)
      }
    }
    const done = () => !survivors.length && !groupLive()
    const result = () => {
      const ok = done() && !readFailure
      return { ok, survivors, ...(readFailure && { reason: readFailure.message }),
        ...(ok && cleaned.size && { cleaned: [...cleaned] }) }
    }
    if (!await refresh()) return result()
    if (done()) {
      if (!await refresh() || done()) return result()
    }
    for (const signal of ['SIGTERM', 'SIGTERM', 'SIGKILL']) {
      send(signal)
      const deadline = Date.now() + graceMs
      if (!await refresh() || done()) return result()
      while (Date.now() < deadline) {
        // A detached child sampled during the root's TERM handler missed
        // the group signal. Once the root exits, start its cleanup now
        // without signalling earlier recipients again during their grace.
        if (rootGone && signal === 'SIGTERM') send(signal, true)
        await new Promise(resolve => setTimeout(resolve, 25))
        if (!await refresh() || done()) return result()
      }
    }
    return result()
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
