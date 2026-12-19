/**
 * Desktop Host contribution. It reuses the Web management plane and adds only
 * native selection surfaces; Electron window identifiers never become an
 * authority key.
 */

import { createHostCore, type HostContribution, type HostContributionOptions } from './internal/core.ts'

export type DesktopHostOptions = Omit<HostContributionOptions, 'kind'> & {
  readonly windowId?: string
}

export interface DesktopHostContribution extends HostContribution {
  readonly windowId: string | undefined
}

/** Create the Desktop host contribution; windowId is presentation scope only. */
export function createDesktopHost(options: DesktopHostOptions): DesktopHostContribution {
  const core = createHostCore({ ...options, kind: 'desktop' })
  return Object.assign(core, { windowId: options.windowId })
}
