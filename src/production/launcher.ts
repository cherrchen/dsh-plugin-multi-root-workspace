/**
 * Private installer and supervisor entry in each distribution. It shares the
 * Host graph with Registry and is never a public package export or loader row.
 * The caller owns installation inspection, retirement proof and confirmation.
 */
export { openLaunchSupervisor, serveManagedChild } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
export { planProfileInstallation } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { Context } from '@deepseek-ai/cordis'
import { takeInheritedAuthority } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { stageAuthorityLaunch } from './installed-authority.ts'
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
    const migration = await import('./migration.ts')
    return migration.confirmInstalledMigration(ctx, sessionId, budget)
  }
