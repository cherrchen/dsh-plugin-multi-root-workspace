/** Application-private handoff from the supervised launcher to the Registry row. */
import type { Context } from '@deepseek-ai/cordis'
import {
  attachInstalledAuthority,
  type AuthorityHost,
  type InstalledAuthority,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { type Hash } from '@dsh-plugin-multi-root-workspace/domain'
import { installProductionIdentity, profileDirectory, retireProductionIdentity, type ProductionIdentity } from './identity.ts'
import { productionRootContext } from './root-context.ts'

type Launch = InstalledAuthority & {
  config: Hash
  connection: Hash
  hostKind: 'web' | 'desktop' | 'tui' | 'cli'
}

type Startup = {
  identity?: ProductionIdentity
  launch: Launch
  consumed: boolean
  host?: AuthorityHost
}

const starts = new WeakMap<Context, Startup>()

/** Called only by trusted assembly before plugin activation. Never read from row config. */
export function stageAuthorityLaunch(ctx: Context, launch: Launch): void {
  const root = productionRootContext(ctx)
  if (starts.has(root) || root.get('multiRootRegistry')) throw new Error('authority-already-selected')
  starts.set(root, { launch: Object.freeze({ ...launch, profile: Object.freeze({ ...launch.profile }) }), consumed: false })
}

/** A failed or retired supervised launch stays selected and can never retry through JSON. */
export function installedAuthority(ctx: Context): Startup | undefined {
  return starts.get(productionRootContext(ctx))
}

export async function activateInstalledAuthority(ctx: Context, startup: Startup): Promise<string | undefined> {
  if (startup.consumed) return 'authority-launch-consumed'
  startup.consumed = true
  const dir = profileDirectory(ctx)
  if (!dir) return 'profile-mismatch'
  const result = await attachInstalledAuthority(dir, startup.launch)
  if (!result.ok) return result.error.code
  if (profileDirectory(ctx) !== dir || startup.launch.budget.signal.aborted) {
    await result.value.dispose()
    return 'profile-mismatch'
  }
  const { profile, artifact, install, config, connection } = startup.launch
  const identity = { profile, hostRun: profile.run, store: profile.store, artifact, install, config,
    connection, generation: result.value.generation }
  try {
    installProductionIdentity(ctx, identity)
  } catch {
    await result.value.dispose()
    return 'composition-conflict'
  }
  startup.identity = identity
  startup.host = result.value
  return undefined
}

export async function disposeInstalledAuthority(ctx: Context): Promise<void> {
  const startup = installedAuthority(ctx)
  if (!startup?.host) return
  const host = startup.host
  delete startup.host
  if (startup.identity) retireProductionIdentity(ctx, startup.identity)
  delete startup.identity
  await host.dispose()
}
