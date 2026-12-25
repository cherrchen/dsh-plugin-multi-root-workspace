/**
 * Private installer and supervisor entry in each distribution. It shares the
 * Host graph with Registry and is never a public package export or loader row.
 * The caller owns installation inspection, retirement proof and confirmation.
 */
export { openLaunchSupervisor, serveManagedChild } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
export { planProfileInstallation } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
export { stageAuthorityLaunch } from './installed-authority.ts'
