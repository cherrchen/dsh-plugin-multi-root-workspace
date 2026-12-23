/** Optional Skills host entry. Kept outside the carrier's module evaluation graph. */
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from './compat.ts'
import type {} from './providers.ts'
import type {} from './registry.ts'
import type {} from './scope.ts'
import { AdditionalSkillCatalog, SKILLS_PROVIDER, type LocatedSkill } from './skills/catalog.ts'
import { installSkillInvocations } from './skills/invocation.ts'
import { installSkillRouting } from './skills/routing.ts'
import { skillOrigin, skillAgent, observedSkillOrigin } from './compat/skills.ts'
import type {} from '@deepseek-ai/dsh-skill'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SkillsCatalogView, SkillsPreviewView, SkillsStatusView } from './skills-contract.ts'
import { installSkillsSettings } from './compat/skills-settings.ts'
import { configValue, volatileField } from './compat/skills.ts'
import { createProductionSkillsFeature, type ProductionSkillsFeature } from './production/skills-feature.ts'

export interface Config { readonly enabled?: boolean; readonly preferEnhanced?: boolean }
export const Config = z.object({ enabled: volatileField(z.boolean().default(true)), preferEnhanced: volatileField(z.boolean().default(false)) })

declare module '@deepseek-ai/cordis' {
  interface Context { multiRootSkills: MultiRootSkills }
}

/** Assembly owner; discovery is installed only after native services arrive. */
export class MultiRootSkills extends Service {
  static Config = Config
  static provide = 'multiRootSkills'
  static inject = ['multiRootCompat', 'multiRootProviders', 'multiRootRegistry', 'multiRootScope']
  constructor(ctx: Context, private readonly settingsConfig: Config = {}) { super(ctx, 'multiRootSkills') }
  private settingsRead: (() => unknown) | undefined
  private preferEnhanced: () => boolean = () => false
  get desiredMode(): 'native' | 'enhanced' { return this.preferEnhanced() ? 'enhanced' : 'native' }
  private revision = 0
  private catalog: AdditionalSkillCatalog | undefined
  private production: ProductionSkillsFeature | undefined
  private readonly changed = new Set<() => void>()
  private closing = false
  get generation(): number { return this.revision }
  invalidate(): void {
    this.revision++
    this.production?.invalidate()
    for (const notify of [...this.changed]) notify()
  }
  private status(sessionId: string): SkillsStatusView { return { sessionId, generation: this.revision, enabled: this.enabled && !this.closing } }
  async listSession(sessionId: string, signal?: AbortSignal): Promise<SkillsCatalogView> {
    signal?.throwIfAborted()
    const primary = await observedSkillOrigin(this.ctx, sessionId), revision = this.revision
    const production = this.production
    if (this.closing || production === undefined) throw new Error('multi-root skills: stale Session catalog; retry')
    const result = await production.listCatalog({ primaryRoot: primary, sessionId, ...(signal === undefined ? {} : { signal }) })
    signal?.throwIfAborted()
    if (this.closing || primary !== await observedSkillOrigin(this.ctx, sessionId) || revision !== this.revision) throw new Error('multi-root skills: stale Session catalog; retry')
    if (!result.ok) {
      if (result.error.code === 'authority-unavailable') throw new Error('multi-root skills: registry authority is unavailable')
      throw new Error('multi-root skills: stale Session catalog; retry')
    }
    return { ...this.status(sessionId), skills: result.value.skills.flatMap(entry =>
      entry.userInvocable ? [{ name: entry.name, description: entry.description, modelInvocable: entry.modelInvocable }] : [],
    ) }
  }
  async previewSession(sessionId: string, name: string, signal?: AbortSignal): Promise<SkillsPreviewView> {
    signal?.throwIfAborted()
    const primary = await observedSkillOrigin(this.ctx, sessionId), revision = this.revision
    const production = this.production
    if (this.closing || production === undefined) throw new Error('multi-root skills: Skill is unavailable')
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) throw new Error('multi-root skills: Skill is unavailable')
    const result = await production.getInvocation({ primaryRoot: primary, sessionId, name, ...(signal === undefined ? {} : { signal }) })
    signal?.throwIfAborted()
    if (this.closing || primary !== await observedSkillOrigin(this.ctx, sessionId) || revision !== this.revision || !result.ok) throw new Error('multi-root skills: Skill is unavailable')
    return { ...this.status(sessionId), name, content: result.value.content }
  }
  async changes(sessionId: string, generation: number, signal?: AbortSignal): Promise<SkillsStatusView> {
    await observedSkillOrigin(this.ctx, sessionId)
    signal?.throwIfAborted()
    if (this.closing) throw new Error('multi-root skills: closing')
    if (generation === this.revision) await new Promise<void>((resolve, reject) => {
      const finish = () => { clearTimeout(timer); this.changed.delete(finish); signal?.removeEventListener('abort', abort); resolve() }
      const abort = () => { finish(); reject(signal?.reason) }
      const timer = setTimeout(finish, 20000); timer.unref()
      this.changed.add(finish); signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
    signal?.throwIfAborted()
    await observedSkillOrigin(this.ctx, sessionId)
    return this.status(sessionId)
  }
  protected async [Service.init](): Promise<void> {
    const owner = this, ctx = this.ctx
    await ctx.effect(async function* () {
      // Package SkillsFeature owns the public list/preview engine over the real
      // root Registry/Scope gate; globalEnabled stays bound to the live row.
      const production = createProductionSkillsFeature(ctx, {
        globalEnabled: () => owner.enabled,
        defaultTimeoutMs: Number.POSITIVE_INFINITY,
      })
      owner.production = production
      yield () => { if (owner.production === production) owner.production = undefined; production.dispose() }
      const settings = installSkillsSettings(ctx, owner.settingsConfig, () => owner.invalidate())
      owner.settingsRead = settings.read
      owner.preferEnhanced = settings.preferEnhanced
      yield settings.fiber.dispose
      yield ctx.multiRootRegistry.onChange(() => owner.invalidate())
      yield ctx.multiRootScope.subscribe(() => owner.invalidate())
      for (const fiber of installSkillRouting(ctx)) yield fiber.dispose
      const native = ctx.inject(['skills', 'fs'], scope => {
        const controller = new AbortController()
        const catalog = new AdditionalSkillCatalog(scope, controller.signal, () => owner.enabled, () => owner.revision, () => owner.invalidate())
        owner.catalog = catalog
        scope.effect(() => () => { controller.abort(); if (owner.catalog === catalog) owner.catalog = undefined; return catalog.dispose() })
        const known = new WeakMap<Agent, Map<string, LocatedSkill>>()
        installSkillInvocations(scope, catalog, known)
        // Native provider compatibility boundary: DSH's FileSystemSkillProvider
        // owns skill body timing and upstream `get` semantics that the native
        // invocation tests observe; AdditionalSkillCatalog keeps that live
        // provider adapter thin while listSession/previewSession execute the
        // package SkillsFeature above. Both paths consume the same Registry
        // statuses and Settings switch — no second authority source.
        scope.skills.registerProvider(control => {
          scope.effect(() => { owner.changed.add(control.invalidate); return () => { owner.changed.delete(control.invalidate) } })
          return { name: SKILLS_PROVIDER,
            list: async options => {
              const primary = skillOrigin(scope, options)
              if (primary === undefined) return []
              const entries = await catalog.list(primary, options)
              const agent = skillAgent(scope, options)!
              let tracked = known.get(agent)
              if (tracked === undefined) { tracked = new Map(); known.set(agent, tracked) }
              for (const entry of entries) tracked.set(entry.name, entry.locator as LocatedSkill)
              return entries
            },
            get: async (entry, options) => { const primary = skillOrigin(scope, options); return primary === undefined ? undefined : await catalog.load(primary, entry, options, false) },
          }
        })
      })
      yield native.dispose
      // Native provider and pre-step invocation keep their ordered teardown;
      // the package feature is disposed at the end of this owner's effect.
      // Separate Cordis effects unload concurrently. This ordered owner closes
      // admission before draining delegates and restoring public methods.
      yield () => { owner.closing = true; owner.invalidate() }
    }, 'multi-root skills: ordered owner')
  }
  get enabled(): boolean { return !this.closing && configValue(this.settingsRead?.() ?? this.settingsConfig.enabled) !== false }
}
export default MultiRootSkills
