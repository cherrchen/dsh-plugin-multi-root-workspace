/** Application-private handoff from the supervised launcher to the Registry row. */
import type { Context } from '@deepseek-ai/cordis'
import {
  attachInstalledAuthority,
  type AuthorityHost,
  type InstalledAuthority,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { existingStoreIdentity } from '../authority/native.ts'
import { RegistryAuthorityLease } from '../registry-lease.ts'
import { lockLegacySource, observeInstallationMedium } from './legacy-source.ts'
import { type Hash, type Id } from '@dsh-plugin-multi-root-workspace/domain'
import { installProductionIdentity, profileDirectory, retireProductionIdentity, type ProductionIdentity } from './identity.ts'
import { productionRootContext } from './root-context.ts'

type LockedLegacy = Awaited<ReturnType<typeof lockLegacySource>>
type MigrationDecision = Readonly<{
  profile: Id
  store: InstalledAuthority['profile']['store']
  epoch: InstalledAuthority['profile']['bindingEpoch']
  claims: Parameters<typeof lockLegacySource>[2]['claims']
  operation: Id
  source: Hash
  plan: Id
  digest: Hash
  request: Id
  session: Id
}>
export type Installation =
  | { kind: 'fresh'; operation: Id; verifyNoLegacy: () => boolean }
  | { kind: 'legacy'; claim: Parameters<typeof lockLegacySource>[2]; verify: Parameters<typeof lockLegacySource>[3]
      confirm?: (decision: MigrationDecision, signal: AbortSignal) => Promise<{ plan: Id; digest: Hash; request: Id } | null> }

type Launch = InstalledAuthority & {
  nativeEntry?: true
  ticket?: NonNullable<ReturnType<typeof import('@dsh-plugin-multi-root-workspace/distribution/bootstrap').takeInheritedAuthority>>['ticket']
  installation?: Installation
  reservation?: {
    recover: boolean
    locked(digest: Hash, current: () => boolean): Promise<void>
  }
  config: Hash
  connection: Hash
  hostKind: 'web' | 'desktop' | 'tui' | 'cli'
}

type Startup = {
  management?: {
    host: import('@dsh-plugin-multi-root-workspace/distribution/bootstrap').ManagedHost
    confirm?: import('./managed-change.ts').ConfirmRoots
    canOfferWrite(sessionId: string): boolean
  }
  identity?: ProductionIdentity
  launch: Launch
  retired?: boolean
  consumed: boolean
  host?: AuthorityHost
  legacy?: LockedLegacy
  freshLease?: RegistryAuthorityLease
}

const starts = new WeakMap<Context, Startup>()

/** Called only by trusted assembly before plugin activation. Never read from row config. */
export function stageAuthorityLaunch(ctx: Context, launch: Launch): void {
  const root = productionRootContext(ctx)
  if (starts.has(root) || root.get('multiRootRegistry')) throw new Error('authority-already-selected')
  const action = launch.installation
  const installation = action?.kind === 'legacy'
    ? { installation: Object.freeze({ ...action, claim: structuredClone(action.claim) }) }
    : action ? { installation: Object.freeze({ ...action }) } : {}
  starts.set(root, { launch: Object.freeze({ ...launch, ...installation, profile: Object.freeze({ ...launch.profile }) }), consumed: false })
}

/** A failed or retired supervised launch stays selected and can never retry through JSON. */
export function installedAuthority(ctx: Context): Startup | undefined {
  return starts.get(productionRootContext(ctx))
}

export async function activateInstalledAuthority(ctx: Context, startup: Startup, legacyRoot: string | undefined): Promise<string | undefined> {
  if (startup.retired || startup.consumed) return 'authority-launch-consumed'
  startup.consumed = true
  if (startup.launch.ticket && ctx.get('multiRootCompat')?.release !== startup.launch.ticket.release) return 'invalid-composition'
  const dir = profileDirectory(ctx)
  if (!dir) return 'profile-mismatch'
  const { installation, profile, install, reservation } = startup.launch
  if (!legacyRoot) return 'legacy-writer-not-isolated'
  const medium = installation && legacyRoot ? existingStoreIdentity(legacyRoot) : undefined
  let legacy: LockedLegacy | undefined
  let freshLease: RegistryAuthorityLease | undefined
  try {
    if (installation?.kind === 'fresh') {
      if (!medium || installation.verifyNoLegacy() !== true) return 'legacy-writer-not-isolated'
      freshLease = await RegistryAuthorityLease.acquire(join(medium.root, 'multi_root_workspace.lock'), !reservation?.recover)
    }
    if (installation?.kind === 'legacy') {
      const { claim, verify } = installation
      if (claim.isolation.medium.identity !== medium?.id || claim.isolation.medium.legacyRoot !== medium.root ||
        claim.isolation.controlledInstall.manifest !== install) return 'legacy-writer-not-isolated'
      legacy = await lockLegacySource(claim.isolation.medium.legacyRoot, profile, claim, verify, !reservation?.recover)
    }
    const proof = installation?.kind === 'fresh'
      ? { operation: installation.operation, verify: () => {
        try {
          if (startup.retired || !freshLease?.isCurrent() || !medium || !legacyRoot || existingStoreIdentity(legacyRoot).id !== medium.id) return false
          return installation.verifyNoLegacy() === true && ['multi_root_workspace.json', 'multi_root_workspace_remote.json']
            .every(name => !lstatSync(join(medium.root, name), { throwIfNoEntry: false }))
        } catch { return false }
      } }
      : legacy ? { operation: legacy.op, legacy, verify: () => !!legacy?.read(legacy.op) } : undefined
    if (installation && !proof) return 'legacy-writer-not-isolated'
    const observed = observeInstallationMedium(legacyRoot)
    const current = () => {
      try {
        return !startup.retired && observed.current() && (legacy?.current() ?? freshLease?.isCurrent() ?? false)
      } catch { return false }
    }
    if (reservation) {
      if (!proof || !proof.verify() || !current()) return 'legacy-writer-not-isolated'
      await reservation.locked(observed.digest, () => current() && proof.verify())
      if (!current() || !proof.verify()) return 'legacy-writer-not-isolated'
    }
    const result = await attachInstalledAuthority(dir, startup.launch,
      proof && reservation ? { ...proof, recover: reservation.recover } : proof, {
      digest: observed.digest, current,
      async acquire() {
        if (!freshLease && !legacy) {
          if (!observed.current()) return false
          try { freshLease = await RegistryAuthorityLease.acquire(observed.lock, false) } catch { return false }
        }
        return current()
      },
    })
    if (!result.ok) return result.error.code
    return await publish(ctx, startup, dir, result.value, legacy, freshLease)
  } finally {
    if (freshLease && startup.freshLease !== freshLease) await freshLease.release()
    if (legacy && startup.legacy !== legacy) await legacy.dispose()
  }
}

async function publish(ctx: Context, startup: Startup, dir: string, host: AuthorityHost, legacy?: LockedLegacy, freshLease?: RegistryAuthorityLease): Promise<string | undefined> {
  if (startup.retired || profileDirectory(ctx) !== dir || startup.launch.budget.signal.aborted) {
    await host.dispose()
    return 'profile-mismatch'
  }
  const { profile, artifact, install, config, connection } = startup.launch
  const identity = { profile, hostRun: profile.run, store: profile.store, artifact, install, config,
    connection, generation: host.generation }
  try {
    installProductionIdentity(ctx, identity)
  } catch {
    await host.dispose()
    return 'composition-conflict'
  }
  startup.identity = identity
  if (legacy) startup.legacy = legacy
  if (freshLease) startup.freshLease = freshLease
  startup.host = host
  return undefined
}

export async function disposeInstalledAuthority(ctx: Context): Promise<void> {
  const startup = installedAuthority(ctx)
  if (!startup) return
  startup.retired = true
  if (!startup.host) return
  const host = startup.host
  delete startup.host
  if (startup.identity) retireProductionIdentity(ctx, startup.identity)
  delete startup.identity
  const legacy = startup.legacy
  delete startup.legacy
  const freshLease = startup.freshLease
  delete startup.freshLease
  try { await host.dispose() } finally {
    await freshLease?.release()
    await legacy?.dispose()
  }
}
