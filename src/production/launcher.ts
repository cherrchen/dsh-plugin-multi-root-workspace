/**
 * Private installer and supervisor entry in each distribution. It shares the
 * Host graph with Registry and is never a public package export or loader row.
 * The caller owns installation inspection, retirement proof and confirmation.
 */
import { serveManagedChild } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
export { inspectHostProgram, verifyInstalledModes, verifyLaunchEvidence, openLaunchSupervisor, serveManagedChild } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
export { planProfileInstallation } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { fail } from '@dsh-plugin-multi-root-workspace/application/ports'
import { installDirectory } from './managed-directory.ts'
import { managedBoot } from './managed-boot.ts'
import { productionRootContext } from './root-context.ts'
import type { Context } from '@deepseek-ai/cordis'
import { bindManagedReminders, takeInheritedAuthority } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { bindInstalledRemote, installedAuthority, revokeInstalledRemote, stageAuthorityLaunch } from './installed-authority.ts'
import { installManagedSkillsProvider } from './managed-skills-provider.ts'
import { createManagedRemotePanel } from './managed-remote-panel.ts'
import { createManagedSkillsPanel } from './managed-skills-panel.ts'
import { createManagedWorktreeLoad } from './managed-worktree-settings.ts'
import { createManagedWorktreePanel } from './managed-worktree-panel.ts'
import { sessionProposalRef } from './managed-session-ids.ts'
import { bindManagedWorktreeTracker, consumeManagedReminders } from './managed-worktree-tracker.ts'
export { stageAuthorityLaunch }

export function stageInheritedAuthority(ctx: Context): void {
  const launch = takeInheritedAuthority()
  if (!launch) return
  stageAuthorityLaunch(ctx, {
    ...launch,
    budget: { signal: AbortSignal.timeout(30_000), deadlineMonoMs: performance.now() + 30_000 },
  })
}

// Keep the Registry's synchronous startup path independent of the live-session
// graph. Only an explicit installer request needs the confirmation machinery.
export const confirmInstalledMigration: typeof import('./migration.ts').confirmInstalledMigration =
  async (ctx, sessionId, budget) => {
    const root = productionRootContext(ctx)
    const original = root.get('sessions')?.get(sessionId as never)
    if (!original) return fail('session-stale', 'installer session is unavailable')
    const migration = await import('./migration.ts')
    if (original !== root.get('sessions')?.get(sessionId as never)) return fail('session-stale', 'installer session changed')
    return migration.confirmInstalledMigration(ctx, sessionId, budget)
  }

/** Private supervised bootstrap, called by serveManagedChild before loader rows. */
async function openInheritedHost(ctx: Context, legacyRoot: string, world: { deploymentCurrent?: () => boolean }) {
  const launch = takeInheritedAuthority()
  if (!launch?.ticket) throw new Error('private-launch-required')
  stageAuthorityLaunch(ctx, {
    ...launch, supervisedEntry: true,
    ...(world.deploymentCurrent && { deploymentCurrent: world.deploymentCurrent }),
    budget: { signal: AbortSignal.timeout(30_000), deadlineMonoMs: performance.now() + 30_000 },
  })
  bindInstalledRemote(ctx, world)
  const { openSupervised } = await import('./native.ts')
  return await openSupervised(ctx, legacyRoot)
}

/** The installer supplies an idle DSH world. Start serving only after both parent checks. */
export async function serveInheritedNative(load: (descriptor: Parameters<LoadWorld>[1]) => ReturnType<LoadWorld>) {
  return serveInheritedHost((mode, descriptor) => {
    if (mode !== 'native') throw new Error('private-launch-required')
    return load(descriptor)
  })
}

type LoadWorld = (
  mode: 'native' | 'enhanced',
  worktrees: ReturnType<typeof createManagedWorktreeLoad>['descriptor'],
) => Promise<{
  ctx: Context
  legacyRoot: string
  deploymentCurrent?: () => boolean
  managementCurrent?: () => boolean
  confirmRoots?: import('./managed-change.ts').ConfirmRoots
  lookupApproved?: import('./managed-change.ts').LookupApproved
  start(
    host: Awaited<ReturnType<typeof openInheritedHost>>['host'],
    originOf: Awaited<ReturnType<typeof openInheritedHost>>['originOf'],
    files: Awaited<ReturnType<typeof openInheritedHost>>['files'],
    skills: Awaited<ReturnType<typeof openInheritedHost>>['skills'],
  ): Promise<void>
  release(): Promise<void>
}>

export async function serveInheritedHost(load: LoadWorld) {
  await serveManagedChild(async launch => {
    if (!launch.evidencePin || !launch.authorityAddress) throw new Error('private-launch-required')
    const switches = createManagedWorktreeLoad()
    const world = await load(launch.mode, switches.descriptor)
    let worktreeSettings: ReturnType<typeof switches.prepare> | undefined
    let legacyRoot: string
    let instance: Awaited<ReturnType<typeof openInheritedHost>>
    try {
      worktreeSettings = switches.prepare(world.ctx)
      legacyRoot = world.legacyRoot
      instance = await openInheritedHost(world.ctx, legacyRoot, world)
    } catch (error) {
      revokeInstalledRemote(world.ctx)
      try { worktreeSettings?.release() } finally { await world.release() }
      throw error
    }
    let releaseDirectory: (() => Promise<void>) | undefined
    let releaseSkills: (() => Promise<void>) | undefined
    return {
      host: instance.host,
      async start() {
        worktreeSettings.activate()
        releaseSkills = await installManagedSkillsProvider(world.ctx, instance.skills)
        if (world.ctx.get('commands')) {
          const startup = installedAuthority(world.ctx)
          if (!startup || startup.retired || world.ctx.get('multiRootRegistry')) throw new Error('invalid-composition')
          const { confirmRoots, lookupApproved, managementCurrent } = world
          const controller: NonNullable<typeof startup.management> = Object.freeze({
            host: instance.host,
            canOfferWrite: instance.canOfferWrite,
            ...(managementCurrent && { managementCurrent }),
            ...(confirmRoots && { confirm: confirmRoots }),
            ...(instance.remoteFiles && { remoteFiles: createManagedRemotePanel(world.ctx, instance.remoteFiles) }),
            skills: createManagedSkillsPanel(world.ctx, instance.skills),
            ...(instance.discoverWorktrees && {
              discoverWorktrees: instance.discoverWorktrees,
              worktrees: createManagedWorktreePanel(world.ctx, instance.discoverWorktrees),
            }),
            ...(lookupApproved && { lookupApproved }),
          })
          Object.defineProperty(startup, 'management', {
            value: controller,
            enumerable: true,
            writable: false,
            configurable: false,
          })
          const { apply } = await import('../command.ts')
          await world.ctx.plugin({ name: 'managed-supervised-roots', inject: ['commands', 'sandboxPolicy'], apply })
          // Bind the sidecar only to the original Owner. Both roles translate
          // the DSH Session through their own live Authority connection.
          const peer = startup.host
          if (instance.discoverWorktrees) {
            if (!peer) throw new Error('invalid-composition')
            if (peer.role === 'owner') bindManagedWorktreeTracker(peer, legacyRoot)
            if (!bindManagedReminders(peer, instance.discoverWorktrees, consumeManagedReminders,
              ref => sessionProposalRef(peer, ref))) throw new Error('invalid-composition')
          }
        }
        if (instance.mountFiles) releaseDirectory = installDirectory(world.ctx, instance.files)
        await world.start(instance.host, instance.originOf, instance.files, instance.skills)
      },
      async release() {
        revokeInstalledRemote(world.ctx)
        try { worktreeSettings.release() } finally {
          try {
            try { await releaseDirectory?.() } finally { await releaseSkills?.() }
          } finally {
            try { await instance.release() } finally { await world.release() }
          }
        }
      },
    }
  })
}

export { installProfile, openInstalledSupervisor } from './installer.ts'
export { runInstallationConsole } from './installation-console.ts'

/** Private child entry for an independently approved DSH deployment. */
export async function serveInstalledHost(source: Parameters<typeof managedBoot>[0]) {
  return serveInheritedHost(managedBoot(source))
}
