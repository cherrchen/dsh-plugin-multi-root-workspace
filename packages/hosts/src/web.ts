/**
 * Web Host contribution: shared panel validation and Application views.
 * Every response is bound to the live Session and the current request.
 */

import {
  createHostCore,
  type HostContribution,
  type HostContributionOptions,
} from './internal/core.ts'

export type WebHostOptions = Omit<HostContributionOptions, 'kind'>

/** Create the Web host contribution over the shared management plane. */
export function createWebHost(options: WebHostOptions): HostContribution {
  return createHostCore({ ...options, kind: 'web' })
}
