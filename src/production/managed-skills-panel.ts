/** Private supervised Skills bridge: one bounded poll per request over the
 * certified port. It projects catalog/status/preview onto the existing wire
 * shapes only; generation is a local monotone counter, never a grant. */

import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { supervisedFiles } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { Budget } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { SkillsCatalogView, SkillsPreviewView, SkillsStatusView } from '../skills-contract.ts'
import { RootValidationError } from '../roots.ts'
import { installedAuthority } from './installed-authority.ts'
import { recheckLiveSession, resolveRootLiveSession, rootOriginOf } from './root-gate.ts'

type Port = NonNullable<ReturnType<typeof supervisedFiles>>['skills']

type PanelState = { generation: number; stamp?: string | undefined; catalog?: string | undefined }

const REQUEST_BUDGET_MS = 20_000
const CHANGE_WAIT_MS = 1_000

export function createManagedSkillsPanel(ctx: Context, port: Port) {
  const startup = installedAuthority(ctx)
  const host = startup?.host
  if (!startup || !host) throw new Error('multi-root skills: supervised Host is unavailable')
  const owner = startup
  const peer = host
  const connected = host.captureConnection()
  const states = new WeakMap<Session, PanelState>()
  let nextGeneration = 0

  const stale = () => new Error('multi-root skills: stale Session catalog; retry')
  const missing = () => new Error('multi-root skills: Skill is unavailable')

  function begin(sessionId: string, signal?: AbortSignal) {
    const origin = rootOriginOf(ctx, sessionId)
    if (!origin.ok) {
      throw new RootValidationError('session-not-found', `session "${sessionId}" is not an active host session`, { reference: sessionId })
    }
    const live = resolveRootLiveSession(ctx, origin.value)
    if (!live.ok) {
      throw new RootValidationError('session-not-found', `session "${sessionId}" is not an active host session`, { reference: sessionId })
    }
    const deadline = performance.now() + REQUEST_BUDGET_MS
    const requestSignal = AbortSignal.any(
      signal === undefined ? [AbortSignal.timeout(REQUEST_BUDGET_MS)] : [AbortSignal.timeout(REQUEST_BUDGET_MS), signal])
    const budget: Budget = Object.freeze({ signal: requestSignal, deadlineMonoMs: deadline })
    const valid = () => installedAuthority(ctx) === owner && !owner.retired && owner.host === peer &&
      peer.businessReady && connected() && owner.management?.skills === panel &&
      recheckLiveSession(ctx, live.value).ok && !requestSignal.aborted && performance.now() < deadline
    let state = states.get(live.value.session)
    if (state === undefined) {
      state = { generation: ++nextGeneration }
      states.set(live.value.session, state)
    }
    return { origin: origin.value, budget, valid, state }
  }

  async function catalog(sessionId: string, signal?: AbortSignal, generation?: number): Promise<SkillsCatalogView> {
    const { origin, budget, valid, state } = begin(sessionId, signal)
    if (!valid()) throw stale()
    if (generation !== undefined && generation === state.generation) {
      try { await delay(CHANGE_WAIT_MS, undefined, { signal: budget.signal, ref: false }) }
      catch { throw stale() }
    }
    if (!valid()) throw stale()
    const before = state.generation
    let result
    try { result = await port.listCatalog(origin, budget) } catch { throw stale() }
    if (!valid() || state.generation !== before || !result.ok) throw stale()
    const stamp = String(result.value.scopeIncarnation)
    const skills = result.value.skills.flatMap(entry =>
      entry.userInvocable ? [{ name: entry.name, description: entry.description, modelInvocable: entry.modelInvocable }] : [])
    const enabled = result.value.globalEnabled
    const signature = JSON.stringify({ skills, enabled })
    if (state.stamp !== stamp || (state.catalog !== undefined && state.catalog !== signature)) {
      state.generation = ++nextGeneration
    }
    state.stamp = stamp
    state.catalog = signature
    return { sessionId, generation: state.generation, enabled, skills }
  }

  const panel = Object.freeze({
    listSession: (sessionId: string, signal?: AbortSignal): Promise<SkillsCatalogView> => catalog(sessionId, signal),

    async previewSession(sessionId: string, name: string, signal?: AbortSignal): Promise<SkillsPreviewView> {
      const { origin, budget, valid, state } = begin(sessionId, signal)
      if (!valid()) throw missing()
      const before = state.generation
      let result
      try { result = await port.getInvocation(origin, budget, name) } catch { throw missing() }
      if (!valid() || state.generation !== before || !result.ok || result.value.name !== name) throw missing()
      const stamp = String(result.value.scopeIncarnation)
      if (state.stamp !== stamp) {
        state.stamp = stamp
        state.catalog = undefined
        state.generation = ++nextGeneration
      }
      return { sessionId, generation: state.generation, enabled: true, name, content: result.value.content }
    },

    async changes(sessionId: string, generation: number, signal?: AbortSignal): Promise<SkillsStatusView> {
      const value = await catalog(sessionId, signal, generation)
      return { sessionId, generation: value.generation, enabled: value.enabled }
    },
  })
  return panel
}

export type ManagedSkillsPanel = ReturnType<typeof createManagedSkillsPanel>
