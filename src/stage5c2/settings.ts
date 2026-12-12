// @ts-nocheck
/**
 * Host settings namespace `multi-root` (TUI + Settings UI adapter).
 *
 * The five fields mirror the live Core state. They are NEVER an authorization
 * source: an edit is routed through the management plane's capability-gated
 * `set-setting` use case, and a mirror refresh from the Core is explicitly
 * marked so it cannot be mistaken for a user edit (the Round 4 mirror-feedback
 * defect). The namespace is kebab-case because the pinned TUI validates plugin
 * section/page ids with /^[a-z][a-z0-9_-]*$/.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'multi-root'

export const Config = z.object({
  desiredMode: z.union([z.const('native'), z.const('enhanced')]).default('native').volatile(),
  effectiveMode: z.string().default('native').volatile(),
  pendingRestart: z.boolean().default(false).volatile(),
  activationGeneration: z.number().default(0).volatile(),
  status: z.string().default('starting').volatile(),
})

const unwrap = value => (value !== null && typeof value === 'object' && typeof value.get === 'function') ? value.get() : value
const BASELINE = Symbol.for('stage5c2.settings.baseline')
const SUPPRESS = Symbol.for('stage5c2.settings.suppress')

/**
 * Called by the management plane immediately before it writes the mirror. The
 * next config delta is a mirror refresh, not a user edit.
 */
export function markMirrorRefresh () {
  globalThis[SUPPRESS] = Date.now() + 1500
}

export function apply (ctx, config) {
  const dir = process.env.STAGE5C2_LOG_DIR ?? ''
  const journal = (event, data) => {
    if (dir === '') return
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, 'settings.log'), JSON.stringify({ event, at: new Date().toISOString(), pid: process.pid, data: data ?? {} }) + '\n')
    } catch {}
  }
  const readDesired = () => {
    const value = unwrap(config.desiredMode)
    return value === 'enhanced' ? 'enhanced' : value === 'native' ? 'native' : null
  }
  let baseline = globalThis[BASELINE]
  if (baseline === undefined) {
    baseline = readDesired()
    globalThis[BASELINE] = baseline
    journal('settings-baseline', { desiredMode: baseline })
  }
  journal('settings-namespace-mounted', {
    ns: 'multi-root',
    fields: ['desiredMode', 'effectiveMode', 'pendingRestart', 'activationGeneration', 'status'],
    configMirror: {
      desiredMode: readDesired(), effectiveMode: unwrap(config.effectiveMode),
      pendingRestart: unwrap(config.pendingRestart), activationGeneration: unwrap(config.activationGeneration),
      status: unwrap(config.status),
    },
  })
  let routing = false
  const route = async () => {
    if (routing) return
    const current = readDesired()
    if (current === null) return
    const suppressUntil = Number(globalThis[SUPPRESS] ?? 0)
    if (Date.now() < suppressUntil) {
      // A Core mirror refresh: adopt it as the new baseline, never as an edit.
      if (current !== baseline) {
        journal('settings-mirror-adopted', { from: baseline, to: current })
        baseline = current
        globalThis[BASELINE] = current
      }
      return
    }
    if (current === baseline) return
    const previous = baseline
    baseline = current
    globalThis[BASELINE] = current
    const service = ctx.get('multiRoot')
    if (service === undefined || typeof service.hostOperation !== 'function') {
      journal('settings-edit-no-service', { from: previous, to: current })
      return
    }
    routing = true
    try {
      const status = await service.status()
      if (status !== null && status !== undefined && status.desiredMode === current) {
        journal('settings-edit-already-synced', { from: previous, to: current })
        return
      }
      const result = await service.hostOperation('mode', { mode: current })
      journal('settings-edit-routed', { from: previous, to: current, ok: result?.ok === true, code: result?.code ?? null })
      if (result?.ok !== true) {
        // A refused edit must not leave the UI lying: restore the baseline so a
        // later mirror can correct the displayed value.
        baseline = previous
        globalThis[BASELINE] = previous
      }
    } catch (error) {
      journal('settings-edit-route-error', { message: String(error?.message ?? error) })
    } finally { routing = false }
  }
  const timer = setInterval(() => { void route() }, 100)
  if (typeof timer.unref === 'function') timer.unref()
  setTimeout(() => { void route() }, 250)
  ctx.effect(() => () => { clearInterval(timer); journal('settings-namespace-disposed', {}) })
}
