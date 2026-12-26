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

type InheritedAuthority = Omit<import('../bootstrap.ts').InstalledAuthority, 'budget'> & {
  enhanced?: Readonly<{ boot: object; generation: U64; activation: Id; coreDigest: Hash; overlayDigest: Hash; version: U64 }>
  journalDigest?: Hash
  maxAdditionalRoots?: number
  ticket?: ReturnType<typeof import('./launch-evidence.ts').issueEvidence>
  hostKind: HostKind
  config: Hash
  connection: Hash
}

// A supervised child owns one application. Keep the spent marker even after
// retirement so a second Registry cannot silently select the legacy medium.
let inherited: { value: InheritedAuthority; consumed: boolean } | undefined

export function receiveAuthority(value: InheritedAuthority): void {
  if (inherited) throw new Error('authority-already-selected')
  inherited = { value: Object.freeze({ ...value, profile: Object.freeze({ ...value.profile }) }), consumed: false }
}

export function takeInheritedAuthority(): InheritedAuthority | undefined {
  if (!inherited) return undefined
  if (inherited.consumed) throw new Error('authority-launch-consumed')
  inherited.consumed = true
  return inherited.value
}

export function inheritedAuthorityConsumed(): boolean {
  return inherited?.consumed === true
}
