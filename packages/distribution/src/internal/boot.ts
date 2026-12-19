import type { Hash, Id, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import type { HostKind, StartupClaim } from '../launcher.ts'

/** Only the inherited launcher channel publishes a live object identity. */
export const liveBoots = new WeakMap<object, {
  claim: StartupClaim
  host: HostKind
  epoch: U64
  profile: Id
  artifact: Hash
  store: string
  consumed: boolean
}>()
