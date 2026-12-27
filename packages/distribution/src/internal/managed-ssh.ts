/** Private installation checks shared by the SSH call and capability paths.
 * No platform or backend claim is accepted from the business request. */
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { ManagedHost } from '../bootstrap.ts'
import { matchesEvidence, type issueEvidence } from './launch-evidence.ts'
import type { InstalledDispatch } from './managed-dispatch.ts'

type Dispatch = Readonly<{
  binding: ManagedHost['binding']
  phase(): 'serving' | 'disposed' | undefined
  precheck: ManagedHost['precheck']
}>

export function supervisedSshSource(
  ticket: ReturnType<typeof issueEvidence>, host: ManagedHost, dispatch: Dispatch | undefined, installed: InstalledDispatch | undefined,
) {
  if (!dispatch || !installed || !matchesEvidence(ticket, host) || host.binding !== dispatch.binding ||
    dispatch.phase() !== 'serving') {
    return fail<never>('authority-unavailable', 'the original supervised SSH Host is unavailable')
  }
  return ok({ requirements: installed.requirements, precheck: dispatch.precheck })
}

export function sshHostPlatform() { return process.platform }
