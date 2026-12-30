/** Private installer capability. Neither loader options nor inherited IPC carry this port. */
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Profile, Hash } from '@dsh-plugin-multi-root-workspace/domain'
import type { RemoteSettingsStore, RemoteStoredState } from '@dsh-plugin-multi-root-workspace/features/remote'

type Metadata = Pick<RemoteStoredState, 'connections' | 'hostKeys'>
type Installation = { profile: Profile; install: Hash }
type Evidence = Readonly<{
  profileId: Profile['id']
  store: Profile['store']
  bindingEpoch: Profile['bindingEpoch']
  anchor: Profile['anchor']
  install: Hash
  version: string
  manifest: string
  enabled: true
  riskConfirmed: true
  controlPlaneReady: true
  deploymentVerified: true
  signal: AbortSignal
  read(signal: AbortSignal): Promise<Metadata>
}>

export type RemoteSource<B, P> = {
  inspectRemoteFiles?: (binding: B, profile: P) => Evidence | undefined
}

// Use only an own data property. Never execute an optional getter on Native.
export function captureRemoteSource<B, P>(source: RemoteSource<B, P>) {
  const method = (): RemoteSource<B, P>['inspectRemoteFiles'] =>
    Object.getOwnPropertyDescriptor(source, 'inspectRemoteFiles')?.value
  try {
    const inspect = method()
    if (typeof inspect !== 'function') return
    return (binding: B, profile: P) => {
      if (method() !== inspect) return
      const proof = inspect.call(source, binding, profile)
      if (!proof || !Object.isFrozen(proof) || Object.getPrototypeOf(proof) !== Object.prototype ||
        !['profileId', 'store', 'anchor', 'bindingEpoch', 'install', 'version', 'manifest', 'read', 'signal',
          'enabled', 'riskConfirmed', 'controlPlaneReady', 'deploymentVerified'].every(key =>
          Object.hasOwn(Object.getOwnPropertyDescriptor(proof, key) ?? {}, 'value')) ||
        !(proof.signal instanceof AbortSignal) || proof.signal.aborted || typeof proof.read !== 'function' ||
        proof.enabled !== true || proof.riskConfirmed !== true || proof.controlPlaneReady !== true ||
        proof.deploymentVerified !== true || typeof proof.version !== 'string' || !proof.version.trim() ||
        proof.version.length > 128 || typeof proof.manifest !== 'string') return
      const manifest = JSON.parse(proof.manifest)
      if (manifest?.schemaVersion !== 1 || manifest.configVersion !== proof.version ||
        !Array.isArray(manifest.environments) || !Array.isArray(manifest.bindings)) return
      const intact = () => method() === inspect && inspect.call(source, binding, profile) === proof &&
        method() === inspect && !proof.signal.aborted
      if (!intact()) return
      return (installation: Installation, live: () => boolean) => {
        const { profile: original, install } = installation
        if (proof.profileId !== original.id || proof.store !== original.store || proof.anchor !== original.anchor ||
          proof.bindingEpoch !== original.bindingEpoch || proof.install !== install) return
        return createLease(proof, () => live() && intact() && live())
      }
    }
  } catch { return }
}

export type RemoteLease = Readonly<{
  current(): boolean
  revoke(): void
  signal: AbortSignal
  store: RemoteSettingsStore & { dispose(): Promise<void> }
  read(): (Pick<Evidence, 'version' | 'manifest' | 'enabled' | 'riskConfirmed' | 'controlPlaneReady' | 'deploymentVerified'> &
    { mode: 'personal' }) | undefined
}>

function createLease(proof: Evidence, verify: () => boolean): RemoteLease {
  const stop = new AbortController()
  const revoke = () => {
    stop.abort()
    try { proof.signal.removeEventListener('abort', revoke) } catch { /* already retired */ }
  }
  proof.signal.addEventListener('abort', revoke, { once: true })
  let checking = false
  function current(): boolean {
    if (stop.signal.aborted) return false
    if (!checking) {
      checking = true
      try {
        if (verify() && !proof.signal.aborted && !stop.signal.aborted) return true
      } catch { /* fixed denial */ } finally { checking = false }
    }
    revoke()
    return false
  }
  const denied = () => fail<never>('storage-failed', 'managed remote metadata unavailable')
  const store = Object.freeze({
    async load() {
      if (!current()) return denied()
      try {
        const data = structuredClone(await proof.read(stop.signal))
        if (Object.keys(data).length === 2 && Array.isArray(data.connections) && Array.isArray(data.hostKeys) &&
          current()) return ok({ connections: data.connections, hostKeys: data.hostKeys, settings: {}, grants: [] })
      } catch { /* never forward installer errors */ }
      revoke()
      return denied()
    },
    async update() { return denied() },
    async dispose() { revoke() },
  })
  return Object.freeze({
    current, revoke, signal: stop.signal, store,
    read() {
      if (current()) return {
        version: proof.version, manifest: proof.manifest, enabled: proof.enabled, riskConfirmed: proof.riskConfirmed,
        mode: 'personal' as const, controlPlaneReady: proof.controlPlaneReady, deploymentVerified: proof.deploymentVerified,
      }
    },
  })
}

type Bind = (installation: Installation, live: () => boolean) => RemoteLease | undefined
const pending = new WeakMap<object, Bind>()

export function offerRemoteDeployment(world: object, bind: Bind) {
  pending.set(world, bind)
}

export function takeRemoteDeployment(world: object) {
  const bind = pending.get(world)
  pending.delete(world)
  return bind
}
