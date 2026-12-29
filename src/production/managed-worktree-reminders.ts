import type { GitWorktreeCandidate } from '@dsh-plugin-multi-root-workspace/adapters/git'
import type { Budget, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { WorktreeSnoozeMode } from '../worktrees-contract.ts'
import { liveSnoozes, mergeSnoozeRecords, snoozedDiscoveries, type WorktreeSidecarDocument, type WorktreeSnooze } from '../worktrees/sidecar.ts'

type Expected = { readonly revision: number; readonly epoch: string }
export type ReminderRequest = { readonly candidates: readonly { readonly id: string; readonly proof: string }[] } & (
  | { readonly op: 'read' }
  | (Expected & { readonly op: 'ignore' | 'reset' })
  | (Expected & { readonly op: 'snooze'; readonly mode: WorktreeSnoozeMode })
)
export type ReminderView = Readonly<{
  revision: number
  epoch: string
  ignored: readonly string[]
  snoozed: readonly string[]
}>
export type ReminderPort = (ref: OriginRef, budget: Budget, request: ReminderRequest) => Promise<Result<ReminderView>>

export function discoveryKey(candidate: GitWorktreeCandidate) {
  return candidate.kind === 'A' ? `main-checkout\u0000${candidate.commonDir}` : `worktree\u0000${candidate.canonical}`
}

export function applyReminder(document: WorktreeSidecarDocument, candidates: readonly GitWorktreeCandidate[],
  request: ReminderRequest, now: number): WorktreeSidecarDocument | undefined {
  if (request.op === 'read') return document
  const revision = document.revision + 1
  if (request.revision !== document.revision || !Number.isSafeInteger(revision)) return undefined
  if (request.op === 'reset') return { ...document, revision, ignored: [], snoozes: [] }
  const at = new Date(now).toISOString()
  if (request.op === 'ignore') {
    const ignored = [...document.ignored]
    for (const candidate of candidates) {
      const key = discoveryKey(candidate)
      if (!ignored.some(entry => entry.key === key)) ignored.push({
        key, kind: candidate.kind === 'A' ? 'main-checkout' : 'worktree', path: candidate.canonical, addedAt: at,
      })
    }
    return { ...document, revision, ignored }
  }
  if (request.op !== 'snooze' || !['7d', '30d', 'until-new-worktree'].includes(request.mode)) return undefined
  const keys = candidates.map(discoveryKey)
  const record: WorktreeSnooze = request.mode === 'until-new-worktree'
    ? { mode: request.mode, keys, at }
    : { mode: 'until', until: new Date(now + (request.mode === '7d' ? 7 : 30) * 86_400_000).toISOString(), keys, at }
  return { ...document, revision, snoozes: mergeSnoozeRecords(liveSnoozes(document.snoozes ?? [], now), record) }
}

export function projectReminders(document: WorktreeSidecarDocument, candidates: readonly GitWorktreeCandidate[], now: number) {
  const ignored = new Set(document.ignored.map(entry => entry.key))
  const snoozed = snoozedDiscoveries(document.snoozes, now)
  return {
    revision: document.revision,
    ignored: candidates.filter(candidate => ignored.has(discoveryKey(candidate))).map(candidate => String(candidate.id)),
    snoozed: candidates.filter(candidate => snoozed?.has(discoveryKey(candidate))).map(candidate => String(candidate.id)),
  }
}
