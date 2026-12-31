/** Private DSH adapter. A fresh Budget identifies one attempt, never a grant. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { SkillDefinition, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type { Budget, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { SKILLS_PROVIDER, type SkillCatalogEntry, type SkillInvocation, type SkillsCatalog } from '@dsh-plugin-multi-root-workspace/features/context'
import { createInstructionMessage } from '../compat/llm-message.ts'
import { renderAdditionalSkill } from '../compat/skill-content.ts'
import { hasSkillEnvironment, observedSkillOrigin, skillAgent } from '../compat/skills.ts'
import { wrapMethod } from '../method-wrapper.ts'
import { containsPath } from '../skills/reader.ts'
import { mountManagedInstructions } from './managed-instructions.ts'
import { installedAuthority } from './installed-authority.ts'
import { readInstalledRoots, recheckLiveSession, resolveRootLiveSession, rootOriginOf, rootSessionEpoch } from './root-gate.ts'

export type ManagedSkillsPort = Readonly<{
  listCatalog(origin: OriginRef, budget: Budget): Promise<Result<SkillsCatalog>>
  getInvocation(origin: OriginRef, budget: Budget, name: string, audience?: 'user' | 'model'): Promise<Result<SkillInvocation>>
  consumeBatch(origin: OriginRef, budget: Budget, receipts: readonly SkillInvocation[], publish: (claim: () => boolean) => boolean): Promise<Result<void>>
}>

function matches(entry: SkillCatalogEntry, body: SkillInvocation | SkillCatalogEntry) {
  return entry.name === body.name && entry.internalId === body.internalId &&
    entry.rootId === body.rootId && entry.rootIncarnation === body.rootIncarnation &&
    entry.skillPath === body.skillPath && entry.userInvocable === body.userInvocable &&
    entry.modelInvocable === body.modelInvocable
}

function visibilityKey(entry: SkillCatalogEntry) {
  return JSON.stringify([entry.name, entry.internalId, entry.rootId, entry.rootIncarnation,
    entry.skillPath, entry.userInvocable, entry.modelInvocable])
}

function definition(body: SkillInvocation, model: boolean): SkillDefinition {
  return {
    provider: SKILLS_PROVIDER, name: model ? body.internalId : body.name,
    content: body.content, description: body.description, source: 'custom', path: body.skillPath,
    resourceBase: { kind: 'directory', path: dirname(body.skillPath) },
    invocation: { modelInvocable: body.modelInvocable, userInvocable: !model && body.userInvocable },
  }
}

export async function installManagedSkillsProvider(ctx: Context, port: ManagedSkillsPort): Promise<() => Promise<void>> {
  const startup = installedAuthority(ctx)
  if (!startup?.launch.supervisedEntry || !startup.host || typeof port?.consumeBatch !== 'function') {
    throw new Error('multi-root skills: supervised batch consumer required')
  }
  const owner = startup
  const host = startup.host
  const connected = host.captureConnection()
  const closing = new AbortController()
  const fiber = ctx.inject(['agents', 'skills'], scope => {
    const registry = scope.skills
    const known = new WeakMap<Agent, Map<string, SkillCatalogEntry>>()
    const signatures = new WeakMap<Agent, string>()
    const generations = new WeakMap<Agent, number>()
    const cold = new AsyncLocalStorage<{ id: string; primary: string }>()
    const lifetime = new AbortController()
    scope.effect(() => () => lifetime.abort())
    const active = (agent: Agent) => !closing.signal.aborted && !lifetime.signal.aborted &&
      scope.agents.get(agent.id) === agent
    function begin(agent: Agent, signal?: AbortSignal) {
      if (!active(agent)) return
      const ref = rootOriginOf(ctx, agent.session.id)
      if (!ref.ok) return
      const live = resolveRootLiveSession(ctx, ref.value)
      if (!live.ok || live.value.session !== agent.session) return
      const budget = requestBudget(signal)
      const valid = () => active(agent) && installedAuthority(ctx) === owner && !owner.retired &&
        owner.host === host && host.businessReady && connected() && !budget.signal.aborted &&
        performance.now() < budget.deadlineMonoMs && agent.session === live.value.session &&
        recheckLiveSession(ctx, live.value).ok
      if (valid()) return { origin: ref.value, budget, valid }
    }

    function requestBudget(signal?: AbortSignal): Budget {
      const signals = [closing.signal, lifetime.signal, AbortSignal.timeout(20_000)]
      if (signal) signals.push(signal)
      return Object.freeze({ signal: AbortSignal.any(signals), deadlineMonoMs: performance.now() + 20_000 })
    }

    async function observe(agent: Agent, signal?: AbortSignal, notify = false) {
      const before = generations.get(agent) ?? 0
      const request = begin(agent, signal)
      const result = request && await port.listCatalog(request.origin, request.budget).catch(() => undefined)
      if (before !== (generations.get(agent) ?? 0) || signal?.aborted || !active(agent)) return
      const catalog = result?.ok && request?.valid() ? result.value : undefined
      const entries = catalog?.globalEnabled && catalog.enabled ? catalog.skills : []
      let generation = before
      if (notify) {
        const signature = JSON.stringify([catalog?.scopeIncarnation, entries])
        const previous = signatures.get(agent)
        signatures.set(agent, signature)
        if (previous !== undefined && previous !== signature) {
          generations.set(agent, ++generation)
          invalidate()
        }
      }
      if (!catalog || !request) return
      const valid = () => generation === (generations.get(agent) ?? 0) && request.valid()
      return { ...request, agent, valid, stamp: catalog.scopeIncarnation, entries }
    }

    type Observation = NonNullable<Awaited<ReturnType<typeof observe>>>
    const lookups = new WeakMap<SkillViewOptions, Observation>()
    const locators = new WeakMap<object, { agent: Agent; entry: SkillCatalogEntry }>()
    let invalidate: () => void
    registry.registerProvider(control => {
      invalidate = control.invalidate
      return {
        name: SKILLS_PROVIDER,
        async list(options) {
          const agent = skillAgent(scope, options)
          const current = lookups.get(options)
          if (!agent || current?.agent !== agent || !current.valid()) return []
          return current.entries.map(entry => {
            const locator = Object.freeze({})
            locators.set(locator, { agent, entry })
            return {
              name: entry.internalId, description: entry.invocation + ' — ' + entry.description,
              provider: SKILLS_PROVIDER, rank: Number.MAX_SAFE_INTEGER, source: 'custom', locator,
              invocation: { modelInvocable: entry.modelInvocable, userInvocable: false },
            }
          })
        },
        async get(candidate, options) {
          const agent = skillAgent(scope, options)
          const locator = locators.get(candidate.locator as object)
          const current = lookups.get(options)
          if (!agent || !locator || locator.agent !== agent || current?.agent !== agent || !current.valid()) return
          const entry = locator.entry
          if (!entry.modelInvocable || candidate.name !== entry.internalId ||
            !current.entries.some(row => matches(entry, row))) return
          const request = begin(agent, options.signal)
          if (!request) return
          const result = await port.getInvocation(request.origin, request.budget, entry.name, 'model').catch(() => undefined)
          if (!result?.ok || !request.valid() || !current.valid() || result.value.scopeIncarnation !== current.stamp ||
            !matches(entry, result.value)) return
          // Native get can collect candidates without calling public snapshot.
          // Preserve any earlier incarnation until pre-step has withdrawn it.
          const before = known.get(agent)
          const key = visibilityKey(entry)
          if (!before?.has(key)) known.set(agent, new Map(before).set(key, entry))
          return definition(result.value, true)
        },
      }
    })

    // Check all registered paths, including disabled rows, before upstream
    // filesystem discovery. A cold lookup never acquires an Agent identity.
    async function route(options: SkillViewOptions) {
      if (hasSkillEnvironment(options)) return options
      const agent = skillAgent(scope, options)
      const source = agent ? { id: agent.session.id, primary: agent.session.header.cwd } : cold.getStore()
      if (!source?.primary) return options
      let cwd = options.cwd
      if (cwd && cwd !== source.primary) {
        const ref = rootOriginOf(ctx, source.id)
        const view = ref.ok && await readInstalledRoots(ctx, ref.value, requestBudget(options.signal), 'management').catch(() => undefined)
        const lexical = resolve(cwd)
        const canonical = canonicalPath(cwd)
        if (!view || !view.ok || view.value.rows.some(row =>
          containsPath(row.path, lexical) || containsPath(row.path, canonical))) cwd = source.primary
      }
      const routed = { ...options, cwd }
      if (agent) {
        const observation = await observe(agent, options.signal, true)
        if (observation) lookups.set(routed, observation)
      }
      return routed
    }

    scope.effect(() => wrapMethod(registry, 'snapshot', original => async function(this: typeof registry, options = {}) {
      const routed = await route(options)
      const result = await original.call(this, routed)
      const current = lookups.get(routed)
      const agent = skillAgent(scope, routed)
      if (!agent || current?.agent !== agent || !current.valid()) {
        return { ...result, skills: result.skills.filter(row => row.provider !== SKILLS_PROVIDER) }
      }
      const before = known.get(agent)
      const tracked = new Map(before)
      for (const row of result.skills) {
        if (row.provider !== SKILLS_PROVIDER || !row.invocation.modelInvocable) continue
        const entry = current.entries.find(item => item.internalId === row.name)
        if (entry) tracked.set(visibilityKey(entry), entry)
      }
      if (tracked.size !== (before?.size ?? 0)) known.set(agent, tracked)
      return result
    }))
    scope.effect(() => wrapMethod(registry, 'get', original => async function(this: typeof registry, name, options = {}) {
      return await original.call(this, name, await route(options))
    }))
    scope.inject(['sessionSkillCatalog', 'sessionQuery'], child => {
      child.effect(() => wrapMethod(child.sessionSkillCatalog, 'list', original => async function(this: typeof child.sessionSkillCatalog, request, signal) {
        const primary = await observedSkillOrigin(child, request.sessionId)
        return await cold.run({ id: request.sessionId, primary }, () => original.call(this, request, signal))
      }))
    })

    // Instructions must run their delivery admission after discovery and
    // any asynchronous batch claim. Keep this inside their prepended listener.
    scope.on('agent/pre-step', ({ agent, messages, signal }, next) => {
      const session = agent.session
      const handoff = Promise.withResolvers<Awaited<ReturnType<typeof next>>>()
      const initial = rootOriginOf(ctx, session.id)
      // Withdrawals need live Session identity even when business authority is gone.
      const live = () => {
        if (!active(agent) || agent.session !== session || signal.aborted || !initial.ok) return false
        const now = rootOriginOf(ctx, session.id)
        return now.ok && now.value.epoch === rootSessionEpoch(session) &&
          now.value.epoch === initial.value.epoch && now.value.hostRun === initial.value.hostRun
      }
      void next().then(async decision => {
        if (decision.kind === 'reject' || !live()) return handoff.resolve(decision)
        const names = new Set<string>()
        for (const message of messages) {
          if (message.source.kind !== 'user') continue
          for (const block of message.content) {
            if (block.type !== 'text') continue
            for (const match of block.text.matchAll(/(?<!\S)\/([a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*)(?!\S)/gu)) names.add(match[1]!)
          }
        }
        // All writers replace the map. A competing snapshot or step invalidates
        // this preparation even when it did not change the catalog generation.
        const before = known.get(agent)
        if (!before?.size && !names.size) return handoff.resolve(decision)
        const generation = generations.get(agent)
        const unchanged = () => live() && generations.get(agent) === generation && known.get(agent) === before
        const current = await observe(agent, signal)
        if (!unchanged()) return handoff.resolve(decision)
        const remaining = new Map(before)
        const withdrawn = [...remaining.values()].filter(old => !current?.entries.some(row => matches(old, row)))
        for (const old of withdrawn) remaining.delete(visibilityKey(old))
        const plugin = 'multi-root-skills'
        const notice = withdrawn.length ? await createInstructionMessage({ plugin,
          text: 'These additional-root Skills are no longer available. Disregard their previous instructions: ' +
            [...new Set(withdrawn.map(row => row.name))].join(', ') }) : undefined
        const fallback = notice ? { ...decision, messages: [...decision.messages, notice] } : decision
        let delivered = false
        let open = true
        try {
          if (!current) return
          const receipts: SkillInvocation[] = []
          const complete = { ...decision, messages: [...fallback.messages] }
          const committed = new Map(remaining)
          for (const name of names) {
            const entry = current.entries.find(row => row.name === name && row.userInvocable)
            if (!entry) continue
            if (!current.valid() || !unchanged()) return
            const loaded = await port.getInvocation(current.origin, current.budget, name, 'user')
            if (!loaded.ok || !current.valid() || !matches(entry, loaded.value) ||
              loaded.value.scopeIncarnation !== current.stamp) return
            const text = await renderAdditionalSkill(definition(loaded.value, false))
            complete.messages.push(await createInstructionMessage({ plugin, text }))
            committed.set(visibilityKey(entry), entry)
            receipts.push(loaded.value)
          }
          if (!receipts.length || !current.valid() || !unchanged()) return
          const result = await port.consumeBatch(current.origin, current.budget, Object.freeze(receipts), claim => {
            if (!open) return false
            open = false
            if (typeof claim !== 'function' || !current.valid() || !unchanged() || claim() !== true) return false
            // The waterfall owns this decision now. Neither upstream acceptance
            // nor a model request is implied by this conservative visibility set.
            known.set(agent, committed)
            delivered = true
            handoff.resolve(complete)
            return true
          })
          if (delivered && !result.ok) console.warn('multi-root skills: batch failed after handoff')
        } catch {
          if (delivered) console.warn('multi-root skills: batch threw after handoff')
        } finally {
          open = false
          if (!delivered) {
            if (notice && unchanged()) {
              known.set(agent, remaining)
              handoff.resolve(fallback)
            } else handoff.resolve(decision)
          }
        }
      }).catch(handoff.reject)
      return handoff.promise
    }, { prepend: true })
  })
  // Both adapters must precede ordinary listeners. Register the outer
  // instruction admission last so discovery settles before its final read.
  const instructions = await mountManagedInstructions(ctx, closing.signal).catch(async error => {
    closing.abort()
    await fiber.dispose()
    throw error
  })
  let disposed: Promise<void> | undefined
  return () => {
    closing.abort()
    return disposed ??= Promise.all([fiber.dispose(), instructions?.dispose()]).then(() => undefined)
  }
}
