import { fail, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { RemoteListInput, RemoteSearchInput } from '@dsh-plugin-multi-root-workspace/features/files'
import { remoteFilesAuthorizationRequest, remoteFilesListRequest, remoteFilesSearchRequest } from '../remote/files-contract.ts'
import { discoveryRequest, type ManagedRemoteFiles } from './managed-remote-panel.ts'

type SupervisedRemote = Readonly<{
  metadataCurrent?: ManagedRemoteFiles['metadataCurrent']
  discover?: ManagedRemoteFiles['discover']
  authorizationWait?: ManagedRemoteFiles['authorizationWait']
  current(): boolean
  list(origin: OriginRef, request: RemoteListInput, budget: Budget): Promise<Result<unknown>>
  search(origin: OriginRef, request: RemoteSearchInput, budget: Budget): Promise<Result<unknown>>
}>

// Only native's supervisedFiles result supplies this slot. Older distributions
// omit it entirely. Shape checking alone does not certify a source.
function hasMethods(value: unknown): value is SupervisedRemote {
  return typeof value === 'object' && value !== null &&
    'current' in value && typeof value.current === 'function' &&
    'list' in value && typeof value.list === 'function' &&
    'search' in value && typeof value.search === 'function'
}

const unavailable = async () => fail('capability-unsupported', 'remote operation unavailable')

export function managedRemoteSource(remote: unknown): ManagedRemoteFiles | undefined {
  try {
    if (!hasMethods(remote)) return undefined
    return bindRemote(remote, remote.discover, remote.authorizationWait)
  } catch {
    return undefined
  }
}

function bindRemote(
  remote: SupervisedRemote,
  discover: SupervisedRemote['discover'],
  authorizationWait: SupervisedRemote['authorizationWait'],
): ManagedRemoteFiles {
  const check = remote.metadataCurrent
  const paired = () => typeof check === 'function' && remote.metadataCurrent === check &&
    typeof discover === 'function' && typeof authorizationWait === 'function' &&
    remote.discover === discover && remote.authorizationWait === authorizationWait
  const current = () => {
    try {
      return remote.current() === true && (discover === undefined && authorizationWait === undefined || paired())
    } catch {
      return false
    }
  }
  const metadataCurrent = (budget: Budget) => {
    try {
      return paired() && check?.call(remote, budget) === true
    } catch {
      return false
    }
  }
  const forward = async (origin: OriginRef, session: string, budget: Budget, run: () => Promise<Result<unknown>>,
    metadata = false) => {
    if (origin.session !== session) return fail('session-unavailable', 'remote session mismatch')
    const live = () => current() && !budget.signal.aborted && performance.now() < budget.deadlineMonoMs
    if (!live()) return fail('provider-unavailable', 'remote source expired')
    const result = await run()
    return live() && (!metadata || !result.ok || metadataCurrent(budget)) ? result : fail('provider-unavailable', 'remote source expired')
  }
  return Object.freeze<ManagedRemoteFiles>({
    current,
    metadataCurrent,
    list(origin, request, budget) {
      const parsed = remoteFilesListRequest.safeParse(request)
      if (!parsed.success) return Promise.resolve(fail('invalid-request', 'invalid remote listing'))
      return forward(origin, parsed.data.sessionId, budget, () => remote.list(origin, parsed.data, budget))
    },
    search(origin, request, budget) {
      const parsed = remoteFilesSearchRequest.safeParse(request)
      if (!parsed.success) return Promise.resolve(fail('invalid-request', 'invalid remote search'))
      return forward(origin, parsed.data.sessionId, budget, () => remote.search(origin, parsed.data, budget))
    },
    read: unavailable,
    downloadStart: unavailable,
    downloadNext: unavailable,
    downloadCancel: unavailable,
    discover(origin, request, budget) {
      if (!discover || !authorizationWait) return unavailable()
      const parsed = discoveryRequest.safeParse(request)
      if (!parsed.success) return Promise.resolve(fail('invalid-request', 'invalid discovery'))
      return forward(origin, parsed.data.sessionId, budget, () => discover.call(remote, origin, parsed.data, budget), true)
    },
    authorizationWait(origin, request, budget) {
      if (!authorizationWait || !discover) return unavailable()
      const parsed = remoteFilesAuthorizationRequest.safeParse(request)
      if (!parsed.success) return Promise.resolve(fail('invalid-request', 'invalid authorization wait'))
      return forward(origin, parsed.data.sessionId, budget, () => authorizationWait.call(remote, origin, parsed.data, budget), true)
    },
  })
}
