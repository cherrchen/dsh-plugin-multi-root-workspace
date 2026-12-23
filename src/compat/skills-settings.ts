/** Legacy namespace sections and modern volatile Config forms share one live switch. */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { configValue } from './skills.ts'
export const SKILLS_SETTINGS_ID = 'multi-root-skills'
export const SKILLS_BUNDLE_KEY = '@dsh-electron/dsh-plugin-multi-root-workspace'
interface Fields { enabled?: unknown; preferEnhanced?: unknown }
interface Settings {
  installSection?: (owner: Context, ns: string, schema: unknown, value: { enabled: boolean; preferEnhanced: boolean }, hooks: {
    setSource(source: () => Fields): void; onChange(): void; validate(value: Fields): void
  }) => void
  configure?: (presentation: { auto: boolean }, owner: unknown) => () => void
}
export function installSkillsSettings(ctx: Context, initial: Fields, changed: () => void): { read(): unknown; preferEnhanced(): boolean; fiber: Fiber } {
  let source: (() => Fields) | undefined
  const fiber = ctx.inject(['settings'], scope => {
    const settings = scope.get('settings') as unknown as Settings
    if (typeof settings.installSection === 'function') {
      settings.installSection(scope, SKILLS_SETTINGS_ID, z.object({ enabled: z.boolean().default(true), preferEnhanced: z.boolean().default(false) }), { enabled: configValue(initial.enabled) !== false, preferEnhanced: configValue(initial.preferEnhanced) === true }, {
        setSource: current => { source = current }, onChange: changed,
        validate: value => {
          if (typeof value.enabled !== 'boolean') throw new Error('multi-root skills: enabled must be boolean')
          if (value.preferEnhanced !== undefined && typeof value.preferEnhanced !== 'boolean') throw new Error('multi-root: preferEnhanced must be boolean')
        },
      })
      return () => { source = undefined; changed() }
    }
    if (typeof settings.configure !== 'function') throw new Error('multi-root skills: unsupported Settings service')
    const stop = settings.configure({ auto: false }, scope.fiber)
    // Events are service-owned on newer hosts; the compat boundary narrows the shared name.
    const stopEvent = (scope.on as (...args: any[]) => () => void)('settings/document-updated', (id: string) => { if (id === SKILLS_SETTINGS_ID) changed() })
    return () => { stopEvent(); stop() }
  })
  const current = () => source === undefined ? initial : source()
  return { fiber, read: () => current().enabled, preferEnhanced: () => configValue(current().preferEnhanced) === true }
}
