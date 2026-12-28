/** Durable B tracking for supervised Worktree adds: appends the committed
 * addition to the workspace sidecar from inside the Owner queue, after the
 * receipt's high-water mark, through the private guard `track` callback
 * (ADR-0039 §5). The sidecar is NOT authorization data — losing it only
 * degrades the committed root to an ordinary manual one, so any failure
 * emits one fixed sanitized warning and never throws or retries. No read
 * or write happens outside this guarded call.
 *
 * The tracker is reachable ONLY through {@link trackedWorktreeGuard}: it is
 * bound once to the exact AuthorityHost at launch and is never placed on
 * the startup controller, the panel, the Host facade or any discovery
 * result, so no client or intermediate can invoke it with fabricated
 * additions.
 */

import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AuthorityHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { existingStoreIdentity } from '../authority/native.ts'
import { primaryKey, samePath } from '../roots.ts'
import { readSidecar, sidecarPath, SIDECAR_DIRECTORY, writeSidecar, type WorktreeMapping } from '../worktrees/sidecar.ts'
import type { WorktreeAddition, WorktreeCandidate } from './managed-change.ts'

const WARNING = 'multi-root worktrees: the committed root was added but its tracking record could not be persisted'

type FileIdentity = Readonly<{ dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }>
type AddGuard = Parameters<NonNullable<AuthorityHost['proposeWorktree']>>[1] & { kind: 'add' }
type ManagedWorktreeTracker = (primary: string, candidate: WorktreeCandidate, addition: WorktreeAddition, rev: string) => void

function createManagedWorktreeTracker(root: string, gen: string): ManagedWorktreeTracker {
  const medium = existingStoreIdentity(root)
  const directory = join(medium.root, SIDECAR_DIRECTORY)
  let pinnedDirectory: { dev: bigint; ino: bigint } | undefined
  const warn = () => console.warn(WARNING)
  const sameMedium = () => {
    try {
      const current = existingStoreIdentity(root)
      return current.id === medium.id && current.root === medium.root
    } catch {
      return false
    }
  }
  const stat = (path: string) => {
    try {
      return lstatSync(path, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  const fileIdentity = (info: { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }): FileIdentity =>
    ({ dev: info.dev, ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size })
  const sameIdentity = (left: FileIdentity, right: FileIdentity) =>
    left.dev === right.dev && left.ino === right.ino && left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs && left.size === right.size
  const fileAcceptable = (info: { isFile(): boolean; isSymbolicLink(): boolean; nlink: bigint }) =>
    info.isFile() && !info.isSymbolicLink() && info.nlink === 1n

  return (primary, candidate, addition, rev) => {
    try {
      if (candidate.kind !== 'B' || typeof candidate.adminId !== 'string' || candidate.adminId.length === 0
        || typeof candidate.commonDir !== 'string' || addition.path !== candidate.canonical
        || !Number.isSafeInteger(Number(rev))) {
        return warn()
      }
      if (!sameMedium()) return warn()
      const key = primaryKey(primary)
      const target = sidecarPath(directory, key)
      let dirInfo = stat(directory)
      if (dirInfo === undefined && pinnedDirectory !== undefined) return warn()
      if (dirInfo === undefined) {
        // A racing creator (EEXIST) is not trusted: the directory identity is
        // pinned on first sight and every later call must observe the SAME
        // directory, including refusing its disappearance.
        try {
          mkdirSync(directory, { mode: 0o700 })
          dirInfo = stat(directory)
        } catch {
          return warn()
        }
      }
      if (dirInfo === undefined || !dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return warn()
      const dirId = { dev: dirInfo.dev, ino: dirInfo.ino }
      if (pinnedDirectory === undefined) pinnedDirectory = dirId
      else if (pinnedDirectory.dev !== dirId.dev || pinnedDirectory.ino !== dirId.ino) return warn()
      const fileInfo = stat(target)
      if (fileInfo !== undefined && !fileAcceptable(fileInfo)) return warn()
      const pinned = fileInfo === undefined ? undefined : fileIdentity(fileInfo)
      const result = readSidecar(directory, key, primary)
      if (!result.ok || primaryKey(result.document.primaryRoot) !== key) return warn()
      const document = result.document
      if (!Number.isSafeInteger(document.revision) || document.revision < 0) return warn()
      const revision = document.revision + 1
      if (!Number.isSafeInteger(revision)
        || document.worktreeRoots.some(mapping => mapping.rootId === addition.memberId)) {
        return warn()
      }
      // Recheck medium, directory and file identity before the write: the
      // document just read must still be the same file in the same place.
      if (!sameMedium()) return warn()
      const dirNow = stat(directory)
      if (dirNow === undefined || dirNow.dev !== dirId.dev || dirNow.ino !== dirId.ino) return warn()
      const fileNow = stat(target)
      if (fileNow !== undefined && !fileAcceptable(fileNow)) return warn()
      if (pinned === undefined ? fileNow !== undefined
        : fileNow === undefined || !sameIdentity(pinned, fileIdentity(fileNow))) {
        return warn()
      }
      const mapping: WorktreeMapping = {
        rootId: addition.memberId,
        adminId: candidate.adminId,
        common: candidate.commonDir,
        path: addition.path,
        rootAddedAt: addition.addedAt,
        addedAt: new Date().toISOString(),
        mapRevision: revision,
        registryEpoch: gen,
        registryRevision: Number(rev),
      }
      writeSidecar(directory, key, {
        ...document,
        revision,
        ignored: document.ignored.filter(entry => entry.key !== String(candidate.id) && !samePath(entry.path, addition.path)),
        worktreeRoots: [...document.worktreeRoots, mapping],
      })
    } catch {
      warn()
    }
  }
}

const trackers = new WeakMap<AuthorityHost, ManagedWorktreeTracker>()

/** Bind the private tracker to the exact AuthorityHost, once, at launch. */
export function bindManagedWorktreeTracker(host: AuthorityHost, root: string): void {
  if (trackers.has(host)) throw new Error('multi-root worktrees: tracker already bound')
  trackers.set(host, createManagedWorktreeTracker(root, String(host.generation)))
}

/**
 * Wrap one issued add guard with the durable-tracking callback for this
 * Host, or return `undefined` when no tracker was bound. `current` is the
 * caller's own liveness (attachment + connection); the callback runs only
 * while both it and the ORIGINAL guard's currency hold.
 */
export function trackedWorktreeGuard(
  host: AuthorityHost,
  primary: string,
  candidate: WorktreeCandidate,
  guard: AddGuard,
  current: () => boolean,
): AddGuard | undefined {
  const tracker = trackers.get(host)
  if (tracker === undefined) return undefined
  return Object.freeze({
    ...guard,
    track: (addition: WorktreeAddition, rev: string) => {
      if (current() && guard.current()) tracker(primary, candidate, addition, rev)
    },
  }) as AddGuard
}
