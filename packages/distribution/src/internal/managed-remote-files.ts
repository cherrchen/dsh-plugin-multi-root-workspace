import { panelTarget, remoteMetadata, type PanelObservation } from './managed-remote-metadata.ts'
import { fail, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type {
  FilesFeature, RemoteFilesAuthorizationPort, RemoteListInput, RemoteSearchInput,
} from '@dsh-plugin-multi-root-workspace/features/files'

export type SupervisedRemoteFiles = Partial<ReturnType<typeof remoteMetadata>> & Readonly<{
  current(): boolean
  list(origin: OriginRef, request: RemoteListInput, budget: Budget): Promise<Result<unknown>>
  search(origin: OriginRef, request: RemoteSearchInput, budget: Budget): Promise<Result<unknown>>
}>

type Current = () => boolean
export type BindRemoteReads = (current: Current, resolve: (origin: OriginRef) => Current | undefined,
  observe?: (origin: OriginRef) => PanelObservation | undefined) => SupervisedRemoteFiles

// Only the engine sees this wrapper. Neither the public bridge nor the
// caller's request can acquire or populate the per-composition table.
export function privateRemoteReads(port: RemoteFilesAuthorizationPort, restriction?: {
  activeRead: import('node:async_hooks').AsyncLocalStorage<() => boolean>
  signal: AbortSignal
  manifest?: unknown
  authorizer?: import('@dsh-plugin-multi-root-workspace/features/remote').RemoteFilesAuthorizationPortShape
}) {
  const supervisedRemoteReads = new WeakMap<object, Current>()
  const authorization = Object.freeze({ ...port, supervisedRemoteReads })
  const bind = (files: FilesFeature): BindRemoteReads => {
    const list = files.remoteList
    const search = files.remoteSearch
    const target = panelTarget(restriction?.manifest)
    return (current, resolve, observe) => {
      const ready = () => current() && files.remoteList === list && files.remoteSearch === search
      const stale = () => fail<never>('session-unavailable', 'the remote files session is unavailable')
      async function run<T extends RemoteListInput>(
        origin: OriginRef, request: T, budget: Budget,
        method: (input: T, budget: Budget) => Promise<Result<unknown>>,
      ): Promise<Result<unknown>> {
        try {
          if (!origin || !request || !budget || !ready()) return stale()
          const { session, epoch, hostRun } = origin
          const { signal, deadlineMonoMs } = budget
          const input = { ...request }
          if (input.sessionId !== session || (input.session !== undefined && input.session !== session) ||
            (input.origin !== undefined && input.origin !== origin) ||
            input.budget !== undefined || input.signal !== undefined || input.timeoutMs !== undefined) return stale()
          const live = resolve(origin)
          if (!live) return stale()
          const valid = () => ready() && origin.session === session && origin.epoch === epoch &&
            origin.hostRun === hostRun && budget.signal === signal && budget.deadlineMonoMs === deadlineMonoMs &&
            Number.isFinite(deadlineMonoMs) && performance.now() < deadlineMonoMs && !signal.aborted && live()
          if (!valid()) return stale()
          const owned = Object.freeze({ ...input, origin })
          let running = true
          supervisedRemoteReads.set(owned, valid)
          try {
            const result = restriction
              ? await restriction.activeRead.run(() => running && valid(),
                () => method.call(files, owned, { signal: AbortSignal.any([signal, restriction.signal]), deadlineMonoMs }))
              : await method.call(files, owned, budget)
            return valid() ? result : stale()
          } finally {
            running = false
            supervisedRemoteReads.delete(owned)
          }
        } catch {
          return stale()
        }
      }
      return Object.freeze({
        ...(target && restriction?.authorizer && observe
          ? remoteMetadata(target, restriction.authorizer, observe, restriction.signal, restriction.activeRead, ready) : {}),
        current: ready,
        list: (origin, request, budget) => run(origin, request, budget, list),
        search: (origin, request, budget) => run(origin, request, budget, search),
      } satisfies SupervisedRemoteFiles)
    }
  }
  return { authorization, bind }
}
