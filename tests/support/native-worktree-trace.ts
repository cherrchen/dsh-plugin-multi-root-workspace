/** Local fixture only. Never serialize inspector frames, URLs, arguments or raw profiles.
 * DSH_WORKTREE_TRACE=time samples synchronous stacks. Run counts separately since
 * precise V8 coverage disables optimization. Neither mode opens a debug listener.
 */
import { Session, type Profiler } from 'node:inspector'
import { writeSync } from 'node:fs'

const targets = [
  ['/packages/adapters/src/platform/ntfs.ts', 'physical', 'sample pin compare query'],
  ['/packages/adapters/src/platform/windows.ts', 'windows', 'pin inspect windowsNative windowsLayout verifyWindowsObject'],
  ['/packages/adapters/src/platform/darwin.ts', 'physical', 'pin compareAnchor collectDarwinEvidence'],
  ['/packages/adapters/src/sqlite/store.ts', 'store', 'mutate queryAllAggregates validateInvariants allRows'],
  ['/packages/authority/src/owner.ts', 'authority', 'doAdmit fetchSnapshot recheckBinding recheckOrigin recheckWorktreeGuard'],
  ['/packages/adapters/src/git.ts', 'git', 'discoverInternal recheckInternal collectCandidates confirmMissingPath'],
  ['/packages/adapters/src/internal/git-layout.ts', 'git', 'resolveCheckoutAt resolveCheckout listWorktreeAdminNames'],
  ['/src/production/managed-worktree-tracker.ts', 'tracker', 'orderedWorktrees reconcileManagedWorktrees cleanupTarget'],
  ['/packages/distribution/src/internal/supervisor.ts', 'supervisor', 'installedRunCurrent authorize'],
] as const

function target(url: string) {
  return targets.find(([suffix]) => url.endsWith(suffix))
}

export function bucket(url: string, name: string) {
  const row = target(url)
  if (row?.[0].endsWith('/ntfs.ts') && (name === 'sample' || name === 'query')) return 'ntfs'
  if (row?.[1] === 'authority' && name === 'doAdmit') return 'admit'
  return row?.[1]
}

export function countCalls(scripts: Profiler.ScriptCoverage[]) {
  const calls: Record<string, number> = {}
  for (const script of scripts) {
    const row = target(script.url)
    if (!row) continue
    const allowed = row[2].split(' ')
    for (const fn of script.functions) {
      const key = fn.functionName
      const n = fn.ranges[0]?.count
      if (!n || !key || !allowed.includes(key)) continue
      const label = row[1] === 'windows' ? 'windows.' + key : key
      calls[label] = (calls[label] ?? 0) + n
    }
  }
  return calls
}

type Mark = { step: string; us: number }

// Each delta is charged once to the nearest known synchronous frame.
// Idle and unclassified samples stay visible. No inference across await.
export function summarize(profile: Profiler.Profile, marks: Mark[]) {
  const groups = new Map<number, string>()
  for (const { id, callFrame: frame, children } of profile.nodes) {
    const group = bucket(frame.url, frame.functionName) ??
      (frame.functionName === '(idle)' ? 'idle' : groups.get(id) ?? 'other')
    groups.set(id, group)
    for (const child of children ?? []) groups.set(child, group)
  }
  const rows = marks.map(({ step }) => ({ step, samples: 0, sampledUs: {} as Record<string, number> }))
  let elapsed = 0
  let index = 0
  for (const [i, id] of (profile.samples ?? []).entries()) {
    const delta = profile.timeDeltas?.[i] ?? 0
    elapsed += delta
    while (index + 1 < marks.length && elapsed >= marks[index + 1]!.us) index++
    const row = rows[index]!
    const key = groups.get(id) ?? 'other'
    row.samples++
    row.sampledUs[key] = (row.sampledUs[key] ?? 0) + delta
  }
  return rows
}

// Function-only V8 counters also count async resumptions.
export const coverageOptions = { callCount: true, detailed: true }

export function startWorktreeTrace(mode: string) {
  const session = new Session()
  const marks: Mark[] = []
  const counts = mode === 'counts'
  const emit = (row: object) => {
    try { writeSync(2, 'worktree-trace ' + JSON.stringify(row) + '\n') } catch { /* diagnostics only */ }
  }
  const close = () => {
    try { session.disconnect() } catch { /* already closed */ }
  }
  try {
    session.connect()
    session.post('Profiler.enable')
    const start = performance.now()
    if (counts) session.post('Profiler.startPreciseCoverage', coverageOptions)
    else {
      session.post('Profiler.setSamplingInterval', { interval: 2000 })
      session.post('Profiler.start')
    }
    return (step: string) => {
      try {
        const previous = marks.at(-1)
        marks.push({ step, us: Math.round((performance.now() - start) * 1000) })
        if (counts && previous) {
          session.post('Profiler.takePreciseCoverage', (error, data) => {
            if (!error) emit({ step: previous.step, calls: countCalls(data.result) })
          })
        }
        if (step !== 'released') return
        if (counts) {
          session.post('Profiler.stopPreciseCoverage')
          close()
        } else {
          session.post('Profiler.stop', (error, data) => {
            try {
              if (!error) for (const row of summarize(data.profile, marks)) emit(row)
            } finally { close() }
          })
        }
      } catch { close() }
    }
  } catch { close() }
}
