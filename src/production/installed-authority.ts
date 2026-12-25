/** Application-private handoff from the supervised launcher to the Registry row. */
import type { Context } from '@deepseek-ai/cordis'
import {
  attachInstalledAuthority,
  takeInheritedAuthority,
  type AuthorityHost,
  type InstalledAuthority,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { existingStoreIdentity } from '../authority/native.ts'
import { lockLegacySource } from './legacy-source.ts'
import { type Hash, type Id } from '@dsh-plugin-multi-root-workspace/domain'
import { installProductionIdentity, profileDirectory, retireProductionIdentity, type ProductionIdentity } from './identity.ts'
import { productionRootContext } from './root-context.ts'

type LockedLegacy = Awaited<ReturnType<typeof lockLegacySource>>
type Installation =
  | { kind: 'fresh'; operation: Id; verifyNoLegacy: () => boolean }
  | { kind: 'legacy'; claim: Parameters<typeof lockLegacySource>[2]; verify: Parameters<typeof lockLegacySource>[3] }

type Launch = InstalledAuthority & {
  installation?: Installation
  config: Hash
  connection: Hash
  hostKind: 'web' | 'desktop' | 'tui' | 'cli'
}

type Startup = {
  identity?: ProductionIdentity
  launch: Launch
  retired?: boolean
  consumed: boolean
  host?: AuthorityHost
  legacy?: LockedLegacy
}

const starts = new WeakMap<Context, Startup>()

export function stageInheritedAuthority(ctx: Context): void {
  const launch = takeInheritedAuthority()
  if (!launch) return
  stageAuthorityLaunch(ctx, {
    ...launch,
    budget: { signal: AbortSignal.timeout(30_000), deadlineMonoMs: performance.now() + 30_000 },
  })
}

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
  const dir = profileDirectory(ctx)
  if (!dir) return 'profile-mismatch'
  const { installation, profile, install } = startup.launch
  if (installation && !legacyRoot) return 'legacy-writer-not-isolated'
  const medium = installation && legacyRoot ? existingStoreIdentity(legacyRoot) : undefined
  let legacy: LockedLegacy | undefined
  try {
    if (installation?.kind === 'legacy') {
      const { claim, verify } = installation
      if (claim.isolation.medium.identity !== medium?.id || claim.isolation.medium.legacyRoot !== medium.root ||
        claim.isolation.controlledInstall.manifest !== install) return 'legacy-writer-not-isolated'
      legacy = await lockLegacySource(claim.isolation.medium.legacyRoot, profile, claim, verify)
    }
    const proof = installation?.kind === 'fresh'
      ? { operation: installation.operation, verify: () => {
        try {
          if (!medium || !legacyRoot || existingStoreIdentity(legacyRoot).id !== medium.id) return false
          return installation.verifyNoLegacy() === true && ['multi_root_workspace.json', 'multi_root_workspace_remote.json']
            .every(name => !lstatSync(join(medium.root, name), { throwIfNoEntry: false }))
        } catch { return false }
      } }
      : legacy ? { operation: legacy.op, legacy, verify: () => !!legacy?.read(legacy.op) } : undefined
    if (installation && !proof) return 'legacy-writer-not-isolated'
    const result = await attachInstalledAuthority(dir, startup.launch, proof)
    if (!result.ok) return result.error.code
    return await publish(ctx, startup, dir, result.value, legacy)
  } finally {
    if (legacy && startup.legacy !== legacy) await legacy.dispose()
  }
}

async function publish(ctx: Context, startup: Startup, dir: string, host: AuthorityHost, legacy?: LockedLegacy): Promise<string | undefined> {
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
  try { await host.dispose() } finally { await legacy?.dispose() }
}
