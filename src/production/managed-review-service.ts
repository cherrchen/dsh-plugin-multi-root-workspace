/** Internal Loader dependency set. The public review service retains its
 * compatibility Registry and Instructions dependencies. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { withReviewObservation } from './managed-review.ts'
import MultiRootReviewContext, { type ReviewContext, type ReviewExecution } from '../review-context.ts'

export class ManagedReviewContext extends MultiRootReviewContext {
  static override inject = [...MultiRootReviewContext.inject.filter(key =>
    key !== 'multiRootRegistry' && key !== 'multiRootInstructions'), 'agents']

  private readonly lifetime = new AbortController()
  private readonly cursors = new WeakMap<Session, number>()

  constructor(ctx: Context) {
    super(ctx)
    ctx.effect(() => () => this.lifetime.abort())
    ctx.on('session/disposed', session => { this.cursors.delete(session) }, { global: true })
    ctx.on('session/event', (session, event) => {
      const cursor = this.cursors.get(session) ?? 0
      if (cursor < 0) return
      // The instruction listener owns the touch ledger. This cursor can
      // only veto gaps and activity without a managed OPS/PTC receipt.
      const unknown = event.type === 'tool/call' && event.data.name.startsWith('ops_') ||
        event.type.startsWith('tool/ptc-dispatch')
      this.cursors.set(session, event.seq === cursor && !unknown ? cursor + 1 : -1)
    }, { global: true })
  }

  private observe<T>(exec: ReviewExecution, signal: AbortSignal, body: (signal: AbortSignal) => Promise<T>) {
    const session = exec.agent?.session
    const cursor = session?.seq
    const service = this.ctx.get('multiRootOpsCompatibility')
    const generation = service?.status().generation
    const token = service?.token
    const active = AbortSignal.any([signal, this.lifetime.signal])
    const current = () => {
      const live = this.ctx.get('multiRootOpsCompatibility')
      return live?.status().generation === generation && live?.token === token &&
        (!token || (!!session && session === exec.agent?.session && session.seq === cursor &&
          (this.cursors.get(session) ?? 0) === cursor))
    }
    return withReviewObservation(active, current, () => body(active))
  }

  override build(exec: ReviewExecution, signal: AbortSignal) {
    return this.observe(exec, signal, active => super.build(exec, active))
  }

  override assertCurrent(exec: ReviewExecution, snapshot: ReviewContext, signal: AbortSignal) {
    return this.observe(exec, signal, active => super.assertCurrent(exec, snapshot, active))
  }
}
