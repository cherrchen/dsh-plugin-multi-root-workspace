import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { Id } from '@dsh-plugin-multi-root-workspace/domain'
import { checkFullTransition, type ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { rootSessionEpoch } from './root-gate.ts'

const full = 'danger-full-access'

// SessionStore collects callbacks before committing a single event or batch.
// An ordinary session/event observer would run after publication.
export function watchFullTransitions(ctx: Context, host: ManagedHost) {
  const hostRun = host.binding.hostRun
  const stop = ctx.on('internal/dispatch', (mode, name, args) => {
    if (mode !== 'emit' || name !== 'session/event') return
    const [session, event] = args as [Session, { type: string; data: { mode?: string; preset?: string } }]
    if (event?.type !== 'permission/preset' && event?.type !== 'sandbox/mode') return
    if (!session || ctx.get('sessions')?.get(session.id) !== session) return
    const origin = { hostRun, session: session.id as unknown as Id, epoch: rootSessionEpoch(session) }
    const checked = checkFullTransition(host, origin, () => {
      if (ctx.get('sandboxPolicy')?.resolve({ session }).mode === full) return false
      // The preset identity precedes both knob changes. Missing resolution
      // cannot establish a safe target for a protected Session.
      const target = event.type === 'sandbox/mode' ? event.data.mode
        : event.data.preset && ctx.get('permissionPresets')?.resolve(event.data.preset).sandbox
      return target === full || !target
    })
    if (!checked.ok) throw Object.assign(new Error(checked.error.code), { code: checked.error.code })
  }, { global: true, prepend: true })
  host.ownDispatch(stop)
}
