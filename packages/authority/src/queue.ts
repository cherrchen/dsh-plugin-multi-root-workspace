/**
 * Per-Store serialization for the Authority Owner.
 *
 * Tasks on disjoint workspace keys may run concurrently; tasks that share at
 * least one workspace key run in enqueue order. A task reserves all of its keys
 * atomically when it is enqueued, so a multi-key task is never bypassed on one
 * key by a later task while it waits on another. The queue never allows a
 * running task to enqueue on itself, and reads use the same FIFO order so a
 * reader observes every earlier committed write on its keys.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Key } from '@dsh-plugin-multi-root-workspace/application/ports'

const KEY_SEPARATOR = '\u0000'

function keyId(key: Key): string {
  return `${key.store}${KEY_SEPARATOR}${key.primarySpelling}`
}

/** Workspace keys reserved by one queued task; `all` reserves the whole Store. */
export type QueueScope = readonly Key[] | 'all' | { hostRun: string; keys: readonly Key[] }

/** One task body executed while holding the requested queue scope. */
export type QueuedTask<T> = () => Promise<T>

/** Thrown when a task body attempts to enqueue on the same queue it runs in. */
export class QueueReentrancyError extends Error {
  /**
   * Create the error for one re-entrant enqueue attempt.
   * @param scopeLabel human-readable description of the attempted scope.
   */
  constructor(scopeLabel: string) {
    super(`re-entrant enqueue on the same Store queue is forbidden (scope: ${scopeLabel})`)
    this.name = 'QueueReentrancyError'
  }
}

/** Thrown when a task is enqueued after the queue stopped accepting work. */
export class QueueClosedError extends Error {
  constructor() {
    super('the Store queue is closed and no longer accepts new tasks')
    this.name = 'QueueClosedError'
  }
}

/**
 * Serializer shared by every Owner operation that touches one Store.
 *
 * Enqueue order is captured at call time, not at dispatch time: disjoint keys
 * can overtake a blocked task, while any task sharing a reserved key waits for
 * every earlier task that reserved that key.
 */
export interface StoreQueue {
  /**
   * Run one task under the given workspace keys in FIFO order.
   * @param keys workspace keys to reserve atomically, or `all` for the Store.
   * @param body task body; it must not call `run` or `read` on this queue.
   * @returns the value produced by `body`.
   */
  run<T>(keys: QueueScope, body: QueuedTask<T>): Promise<T>
  /**
   * Run one consistent read under the given workspace keys.
   * @param keys workspace keys to reserve atomically, or `all` for the Store.
   * @param body read body; it must not call `run` or `read` on this queue.
   * @returns the value produced by `body`.
   */
  read<T>(keys: QueueScope, body: QueuedTask<T>): Promise<T>
  /**
   * Wait until no queued or running task remains.
   * @returns a promise resolved when the queue is idle.
   */
  drain(): Promise<void>
  /** Stop accepting new tasks; already queued tasks still run to completion. */
  close(): void
  /**
   * Count tasks that are enqueued but not yet started.
   * @returns the pending task count.
   */
  pending(): number
  /**
   * Count tasks that are currently running.
   * @returns the active task count.
   */
  active(): number
  /**
   * Whether the queue stopped accepting new tasks.
   * @returns `true` after `close()`.
   */
  closed(): boolean
}

type QueueEntry = {
  readonly all: boolean
  readonly keys: ReadonlySet<string>
  readonly scopeLabel: string
  readonly start: () => void
}

type NormalizedScope = { readonly all: boolean; readonly keys: ReadonlySet<string>; readonly scopeLabel: string }

function normalizeScope(keys: QueueScope): NormalizedScope {
  if (keys === 'all') return { all: true, keys: new Set<string>(), scopeLabel: 'all' }
  const ids = new Set<string>()
  if ('hostRun' in keys) ids.add('run:' + keys.hostRun)
  for (const key of 'hostRun' in keys ? keys.keys : keys) ids.add('key:' + keyId(key))
  if (ids.size === 0) return { all: true, keys: new Set<string>(), scopeLabel: 'all' }
  return { all: false, keys: ids, scopeLabel: [...ids].join(',') }
}

function overlaps(left: QueueEntry, right: QueueEntry): boolean {
  if (left.all || right.all) return true
  for (const key of left.keys) {
    if (right.keys.has(key)) return true
  }
  return false
}

/**
 * Create one Store queue.
 * @returns a fresh empty FIFO queue with multi-key reservation.
 */
export function createStoreQueue(): StoreQueue {
  const token = {}
  const context = new AsyncLocalStorage<object>()
  const pending: QueueEntry[] = []
  const active: QueueEntry[] = []
  let closed = false
  let drainWaiters: Array<() => void> = []

  const notifyDrain = (): void => {
    if (pending.length > 0 || active.length > 0) return
    const waiters = drainWaiters
    drainWaiters = []
    for (const resolve of waiters) resolve()
  }

  const dispatch = (): void => {
    let index = 0
    while (index < pending.length) {
      const candidate = pending[index]!
      let blocked = false
      for (let earlier = 0; earlier < index; earlier += 1) {
        if (overlaps(candidate, pending[earlier]!)) {
          blocked = true
          break
        }
      }
      if (!blocked) {
        for (const running of active) {
          if (overlaps(candidate, running)) {
            blocked = true
            break
          }
        }
      }
      if (blocked) {
        index += 1
        continue
      }
      pending.splice(index, 1)
      active.push(candidate)
      candidate.start()
    }
  }

  const enqueue = <T>(keys: QueueScope, body: QueuedTask<T>): Promise<T> => {
    const scope = normalizeScope(keys)
    if (context.getStore() === token) {
      return Promise.reject(new QueueReentrancyError(scope.scopeLabel))
    }
    if (closed) return Promise.reject(new QueueClosedError())
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        all: scope.all,
        keys: scope.keys,
        scopeLabel: scope.scopeLabel,
        start: () => {
          const settle = (): void => {
            const position = active.indexOf(entry)
            if (position !== -1) active.splice(position, 1)
            dispatch()
            notifyDrain()
          }
          Promise.resolve()
            .then(() => context.run(token, body))
            .then(
              value => {
                settle()
                resolve(value)
              },
              (error: unknown) => {
                settle()
                reject(error instanceof Error ? error : new Error(String(error)))
              },
            )
        },
      }
      pending.push(entry)
      dispatch()
    })
  }

  return {
    run: <T>(keys: QueueScope, body: QueuedTask<T>): Promise<T> => enqueue(keys, body),
    read: <T>(keys: QueueScope, body: QueuedTask<T>): Promise<T> => enqueue(keys, body),
    drain: (): Promise<void> => {
      if (pending.length === 0 && active.length === 0) return Promise.resolve()
      return new Promise<void>(resolve => {
        drainWaiters.push(resolve)
      })
    },
    close: (): void => {
      closed = true
    },
    pending: (): number => pending.length,
    active: (): number => active.length,
    closed: (): boolean => closed,
  }
}
