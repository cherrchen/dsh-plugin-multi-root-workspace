/**
 * Desktop Host contribution. It reuses the Web management plane and adds only
 * native selection surfaces; Electron window identifiers never become an
 * authority key.
 */

import { createHostCore, type HostContribution, type DesktopCapabilities, type HostContributionOptions } from './internal/core.ts'

export type DesktopHostOptions = Omit<HostContributionOptions, 'kind'> & {
  readonly windowId?: string
  /** Host probes only. No paths, command handlers or authorization enter the panel. */
  readonly nativeProbes?: Partial<Record<'openInApp' | 'nativeSave' | 'window', () => boolean>>
}

export interface DesktopHostContribution extends HostContribution {
  readonly desktopCapabilities: DesktopCapabilities
  readonly windowId: string | undefined
}

/** Create the Desktop host contribution; windowId is presentation scope only. */
export function createDesktopHost(options: DesktopHostOptions): DesktopHostContribution {
  const core = createHostCore({ ...options, kind: 'desktop' })
  const probe = (key: 'openInApp' | 'nativeSave' | 'window'): boolean => {
    try { return options.nativeProbes?.[key]?.() === true } catch { return false }
  }
  const status = (supported: boolean) => supported ? 'available' as const : 'NOT_RUN' as const
  return {
    ...core,
    get available() { return core.available },
    windowId: options.windowId,
    get desktopCapabilities() {
      const live = core.available && !core.isDisposed()
      return {
        chooseDirectory: status(live && typeof options.port.chooseDirectory === 'function'),
        reveal: status(live && typeof options.port.reveal === 'function'),
        openInApp: status(live && probe('openInApp')),
        nativeSave: status(live && probe('nativeSave')),
        window: status(live && probe('window')),
      }
    },
  }
}
