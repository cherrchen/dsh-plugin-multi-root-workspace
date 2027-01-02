/**
 * Additional-root Skills discovery, namespace projection and on-demand body
 * loading. Primary-root native skills are never registered or routed here.
 */

import type { FeatureAdmissionRequest, FeatureGate, FeatureGateContext, FeatureScope, FeatureScopeRoot } from './contracts.ts'
import type { Budget, Hash, Id, OriginRef, Platform, Result } from './context-shared.ts'
import {
  SKILLS_ERROR_CODES,
  SKILLS_PROVIDER,
  checkBudgetNow,
  compareStrings,
  defaultNowMono,
  digestText,
  fail,
  isSignalAborted,
  internalSkillId,
  isValidAliasId,
  joinPath,
  ok,
  parseSkillInvocation,
  parseSkillMetadata,
  pathKey,
  resolveBudget,
  sameContextScope,
  samePath,
  selectSessionInput,
  skillInvocationName,
  withinRoot,
  type ContextDirEntry,
  type ContextFsPort,
  type ContextLogger,
} from './context-shared.ts'

export { SKILLS_PROVIDER, SKILLS_ERROR_CODES, skillInvocationName, parseSkillInvocation, internalSkillId }

export type SkillsFeatureOptions = Readonly<{
  gate: FeatureGate
  fs: ContextFsPort
  origin?: OriginRef
  sessionId?: string
  budget?: import('./context-shared.ts').ContextBudgetOption
  nowMonoMs?: () => number
  defaultTimeoutMs?: number
  globalEnabled?: boolean | (() => boolean)
  enabled?: boolean | (() => boolean)
  logger?: ContextLogger
}>

export type SkillsSelector = Readonly<{
  origin?: OriginRef
  sessionId?: string
  session?: object
  budget?: Budget
  signal?: AbortSignal
  nativeIds?: readonly string[] | ReadonlySet<string>
}>

export type SkillCatalogInput = SkillsSelector

export type SkillDiagnostic = Readonly<{
  code: string
  message: string
  root?: string
  rootId?: Id
  path?: string
  aliasId?: string
  internalId?: string
  skillName?: string
}>

export type SkillCatalogEntry = Readonly<{
  name: string
  projectedName: string
  invocation: string
  aliasId: string
  skillName: string
  internalId: string
  internalSkillId: string
  description: string
  modelInvocable: boolean
  userInvocable: boolean
  provider: typeof SKILLS_PROVIDER
  rootId: Id
  rootPath: string
  rootIncarnation?: Id
  skillPath: string
}>

export type SkillsCatalog = Readonly<{
  provider: typeof SKILLS_PROVIDER
  sessionId: string
  enabled: boolean
  globalEnabled: boolean
  skills: readonly SkillCatalogEntry[]
  diagnostics: readonly SkillDiagnostic[]
  scopeIncarnation: Id
}>

export type SkillInvocationInput = SkillsSelector & Readonly<{ name: string }>

export type SkillInvocation = Readonly<{
  provider: typeof SKILLS_PROVIDER
  kind: 'skill'
  name: string
  invocation: string
  aliasId: string
  skillName: string
  internalId: string
  internalSkillId: string
  description: string
  modelInvocable: boolean
  userInvocable: boolean
  content: string
  digest: Hash
  rootId: Id
  rootPath: string
  rootIncarnation?: Id
  skillPath: string
  scopeIncarnation: Id
}>

export type SkillsFeature = Readonly<{
  listCatalog(input?: SkillCatalogInput): Promise<Result<SkillsCatalog>>
  getInvocation(input: string | SkillInvocationInput): Promise<Result<SkillInvocation>>
  invalidate(): void
  dispose(): void
}>

type DiscoveredSkill = Readonly<{
  skillName: string
  description: string
  modelInvocable: boolean
  userInvocable: boolean
  aliasId: string
  rootId: Id
  rootPath: string
  rootIncarnation?: Id
  skillPath: string
  canonicalSkillPath: string
  stamp?: string
  metadataDigest: Hash
}>

type RootCache = {
  signature: string
  entries: Map<string, DiscoveredSkill>
}

interface QualifiedRoot {
  root: FeatureScopeRoot
  canonicalRoot: string
}

function requestOf(origin: OriginRef, operation: string): FeatureAdmissionRequest {
  return { origin, operation, kind: 'read' }
}

function globalEnabledValue(option: SkillsFeatureOptions['globalEnabled'], alias?: SkillsFeatureOptions['enabled']): boolean {
  const selected = option ?? alias
  if (typeof selected === 'function') return selected() !== false
  return selected !== false
}

function hasNativeId(nativeIds: SkillCatalogInput['nativeIds'], id: string): boolean {
  if (nativeIds === undefined) return false
  if (Array.isArray(nativeIds)) return nativeIds.includes(id)
  const candidate = nativeIds as { has?: unknown }
  return typeof candidate.has === 'function' ? (candidate.has as (value: string) => boolean).call(nativeIds, id) : false
}

function rootEnabledBySettings(root: FeatureScopeRoot): boolean {
  if (typeof root.skillsEnabled === 'boolean') return root.skillsEnabled
  return root.access !== 'read-only'
}

function physicalRootKey(root: FeatureScopeRoot, platform: Platform): string {
  return `${pathKey(root.path, platform)}\u0000${root.id}\u0000${root.incarnation ?? ''}`
}

function metadataFromText(text: string): ReturnType<typeof parseSkillMetadata> {
  return parseSkillMetadata(text)
}

export function createSkillsFeature(options: SkillsFeatureOptions): SkillsFeature {
  const caches = new Map<string, RootCache>()
  const nowMono = options.nowMonoMs ?? defaultNowMono
  let disposed = false

  const budgetFor = (input: Readonly<{ budget?: Budget; signal?: AbortSignal }> | undefined): Budget =>
    resolveBudget(input, {
      ...(options.budget === undefined ? {} : { budget: options.budget }),
      nowMonoMs: nowMono,
      ...(options.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.defaultTimeoutMs }),
    })

  const signatureFor = (scope: FeatureScope, root: FeatureScopeRoot, globalEnabled: boolean): string => [
    scope.primaryRoot,
    scope.incarnation,
    scope.session,
    root.id,
    root.path,
    root.access,
    root.incarnation ?? '',
    root.aliasId ?? '',
    String(root.skillsEnabled),
    String(globalEnabled),
  ].join('\u0000')

  async function probeRoots(
    scope: FeatureScope,
    fs: ContextFsPort,
    budget: Budget,
  ): Promise<Result<readonly QualifiedRoot[]>> {
    const checkedStart = checkBudgetNow(budget, nowMono)
    if (!checkedStart.ok) return checkedStart
    if (scope.authority !== 'available') return ok([])
    const registeredState = new Map<string, string>()
    for (const row of scope.registered) registeredState.set(String(row.id), row.state)
    const result: QualifiedRoot[] = []
    for (const root of scope.roots) {
      const registered = registeredState.get(String(root.id))
      if (registered !== undefined && registered !== 'available') continue
      const canonical = await fs.canonicalize(root.path)
      if (!canonical.ok) continue
      if (!samePath(canonical.value, root.path, scope.platform)) continue
      const stat = await fs.stat(canonical.value)
      if (!stat.ok || stat.value.kind !== 'directory') continue
      const checked = checkBudgetNow(budget, nowMono)
      if (!checked.ok) return checked
      result.push({ root, canonicalRoot: canonical.value })
    }
    return ok(result)
  }

  async function discoverRoot(
    scope: FeatureScope,
    qualified: QualifiedRoot,
    globalEnabled: boolean,
    sessionCacheKey: string,
    fs: ContextFsPort,
    budget: Budget,
  ): Promise<Result<Readonly<{ skills: readonly DiscoveredSkill[]; diagnostics: readonly SkillDiagnostic[] }>>> {
    const { root, canonicalRoot } = qualified
    const platform = scope.platform
    const aliasId = root.aliasId
    if (!isValidAliasId(aliasId)) {
      return ok({
        skills: [],
        diagnostics: [{
          code: 'invalid-alias-id',
          message: `additional root ${root.path} has no valid aliasId for Skills`,
          root: root.path,
          rootId: root.id,
          ...(typeof aliasId === 'string' ? { aliasId } : {}),
        }],
      })
    }
    const cacheKey = `${sessionCacheKey}\u0000${root.id}`
    const signature = signatureFor(scope, root, globalEnabled)
    const existing = caches.get(cacheKey)
    const previousEntries = existing !== undefined && existing.signature === signature ? existing.entries : new Map<string, DiscoveredSkill>()
    const nextEntries = new Map<string, DiscoveredSkill>()
    const skills: DiscoveredSkill[] = []
    const diagnostics: SkillDiagnostic[] = []
    const seenNames = new Set<string>()
    const seenCanonical = new Set<string>()
    const directories = ['.dsh/skills', '.agents/skills']
    for (const subdir of directories) {
      const lexicalDir = joinPath(root.path, subdir, platform)
      const canonicalDir = await fs.canonicalize(lexicalDir)
      if (!canonicalDir.ok) {
        if (canonicalDir.error.code !== 'not-found' && canonicalDir.error.code !== 'ENOENT' && canonicalDir.error.code !== 'ENOTDIR') {
          diagnostics.push({ code: 'skill-directory-unreadable', message: `skill directory ${lexicalDir} could not be probed`, root: root.path, rootId: root.id, path: lexicalDir })
        }
        continue
      }
      if (!withinRoot(canonicalRoot, canonicalDir.value, platform)) {
        diagnostics.push({ code: 'symlink-escape', message: `skill directory ${lexicalDir} resolves outside its additional root`, root: root.path, rootId: root.id, path: lexicalDir })
        continue
      }
      const dirStat = await fs.stat(canonicalDir.value)
      if (!dirStat.ok || dirStat.value.kind !== 'directory') continue
      const listed = await fs.readDir(canonicalDir.value)
      if (!listed.ok) {
        diagnostics.push({ code: 'skill-directory-unreadable', message: `skill directory ${lexicalDir} could not be listed`, root: root.path, rootId: root.id, path: lexicalDir })
        continue
      }
      const entries = [...listed.value].sort((left: ContextDirEntry, right: ContextDirEntry) => compareStrings(left.name, right.name))
      for (const entry of entries) {
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        const lexicalCandidate = joinPath(lexicalDir, entry.name, platform)
        const candidateFile = entry.kind === 'file'
          ? (entry.name.endsWith('.md') ? lexicalCandidate : undefined)
          : joinPath(lexicalCandidate, 'SKILL.md', platform)
        if (candidateFile === undefined) continue
        let file = candidateFile
        let canonicalFile = await fs.canonicalize(file)
        if (!canonicalFile.ok && entry.kind !== 'file' && entry.name.endsWith('.md')) {
          file = lexicalCandidate
          canonicalFile = await fs.canonicalize(file)
        }
        if (!canonicalFile.ok) {
          if (canonicalFile.error.code === 'not-found' || canonicalFile.error.code === 'ENOENT' || canonicalFile.error.code === 'ENOTDIR') continue
          diagnostics.push({ code: 'skill-unreadable', message: `skill ${file} could not be resolved`, root: root.path, rootId: root.id, path: file })
          continue
        }
        if (!withinRoot(canonicalRoot, canonicalFile.value, platform)) {
          diagnostics.push({ code: 'symlink-escape', message: `skill candidate ${file} resolves outside its additional root`, root: root.path, rootId: root.id, path: file })
          continue
        }
        const canonicalKey = pathKey(canonicalFile.value, platform)
        if (seenCanonical.has(canonicalKey)) continue
        const fileStat = await fs.stat(canonicalFile.value)
        if (!fileStat.ok) {
          if (fileStat.error.code === 'not-found' || fileStat.error.code === 'ENOENT' || fileStat.error.code === 'ENOTDIR') continue
          diagnostics.push({ code: 'skill-unreadable', message: `skill ${file} could not be stat'ed`, root: root.path, rootId: root.id, path: file })
          continue
        }
        if (fileStat.value.kind !== 'file') continue
        seenCanonical.add(canonicalKey)
        const stamp = fileStat.value.stamp
        const previous = previousEntries.get(canonicalKey)
        if (previous !== undefined && stamp !== undefined && previous.stamp === stamp) {
          if (seenNames.has(previous.skillName)) continue
          seenNames.add(previous.skillName)
          nextEntries.set(canonicalKey, previous)
          skills.push(previous)
          continue
        }
        const metadataText = fs.readHead !== undefined
          ? await fs.readHead(canonicalFile.value, 65536)
          : await fs.readText(canonicalFile.value)
        if (!metadataText.ok) {
          diagnostics.push({ code: 'skill-unreadable', message: `skill ${file} could not be read`, root: root.path, rootId: root.id, path: file })
          continue
        }
        const parsed = metadataFromText(metadataText.value)
        if (!parsed.ok) {
          diagnostics.push({ code: 'invalid-skill-metadata', message: `skill ${file} has invalid metadata: ${parsed.reason}`, root: root.path, rootId: root.id, path: file })
          continue
        }
        const skillName = parsed.metadata.name
        if (seenNames.has(skillName)) continue
        seenNames.add(skillName)
        const skill: DiscoveredSkill = {
          skillName,
          description: parsed.metadata.description,
          modelInvocable: parsed.metadata.modelInvocable,
          userInvocable: parsed.metadata.userInvocable,
          aliasId,
          rootId: root.id,
          rootPath: root.path,
          ...(root.incarnation === undefined ? {} : { rootIncarnation: root.incarnation }),
          skillPath: file,
          canonicalSkillPath: canonicalFile.value,
          ...(stamp === undefined ? {} : { stamp }),
          metadataDigest: digestText(metadataText.value),
        }
        nextEntries.set(canonicalKey, skill)
        skills.push(skill)
      }
    }
    caches.set(cacheKey, { signature, entries: nextEntries })
    return ok({ skills, diagnostics })
  }

  async function buildDiscovery(
    scope: FeatureScope,
    input: SkillCatalogInput | undefined,
    sessionId: string,
    budget: Budget,
  ): Promise<Result<Readonly<{
    entries: readonly DiscoveredSkill[]
    diagnostics: readonly SkillDiagnostic[]
    qualified: readonly QualifiedRoot[]
    globalEnabled: boolean
    enabled: boolean
    scope: FeatureScope
  }>>> {
    const globalEnabled = globalEnabledValue(options.globalEnabled, options.enabled)
    if (!globalEnabled) {
      return ok({ entries: [], diagnostics: [], qualified: [], globalEnabled, enabled: false, scope })
    }
    const probed = await probeRoots(scope, options.fs, budget)
    if (!probed.ok) return probed
    const qualified: QualifiedRoot[] = []
    const diagnostics: SkillDiagnostic[] = []
    const aliasCounts = new Map<string, number>()
    for (const root of scope.roots) {
      if (isValidAliasId(root.aliasId)) aliasCounts.set(root.aliasId, (aliasCounts.get(root.aliasId) ?? 0) + 1)
    }
    const physicalKeys = new Set(probed.value.map(entry => physicalRootKey(entry.root, scope.platform)))
    for (const entry of probed.value) {
      const root = entry.root
      if (!rootEnabledBySettings(root)) continue
      if (!isValidAliasId(root.aliasId)) {
        diagnostics.push({
          code: 'invalid-alias-id',
          message: `additional root ${root.path} has no valid aliasId for Skills`,
          root: root.path,
          rootId: root.id,
          ...(typeof root.aliasId === 'string' ? { aliasId: root.aliasId } : {}),
        })
        continue
      }
      if ((aliasCounts.get(root.aliasId) ?? 0) > 1) {
        diagnostics.push({
          code: 'duplicate-alias-id',
          message: `additional root ${root.path} reuses aliasId ${root.aliasId}`,
          root: root.path,
          rootId: root.id,
          aliasId: root.aliasId,
        })
        continue
      }
      qualified.push(entry)
    }
    void physicalKeys
    const entries: DiscoveredSkill[] = []
    const sessionCacheKey = `${scope.session}\u0000${scope.primaryRoot}\u0000${scope.incarnation}`
    for (const entry of qualified) {
      const found = await discoverRoot(scope, entry, globalEnabled, sessionCacheKey, options.fs, budget)
      if (!found.ok) return found
      diagnostics.push(...found.value.diagnostics)
      entries.push(...found.value.skills)
    }
    return ok({ entries, diagnostics, qualified, globalEnabled, enabled: true, scope })
  }

  function projectEntry(skill: DiscoveredSkill, scope: FeatureScope): SkillCatalogEntry {
    const internalId = internalSkillId(scope.primaryRoot, skill.rootId, skill.skillName)
    return {
      name: `${skill.aliasId}:${skill.skillName}`,
      projectedName: `${skill.aliasId}:${skill.skillName}`,
      invocation: skillInvocationName(skill.aliasId, skill.skillName),
      aliasId: skill.aliasId,
      skillName: skill.skillName,
      internalId,
      internalSkillId: internalId,
      description: skill.description,
      modelInvocable: skill.modelInvocable,
      userInvocable: skill.userInvocable,
      provider: SKILLS_PROVIDER,
      rootId: skill.rootId,
      rootPath: skill.rootPath,
      ...(skill.rootIncarnation === undefined ? {} : { rootIncarnation: skill.rootIncarnation }),
      skillPath: skill.skillPath,
    }
  }

  async function listCatalog(input: SkillCatalogInput = {}): Promise<Result<SkillsCatalog>> {
    if (disposed) return fail('cancelled', 'the skills feature is disposed')
    const selection = selectSessionInput(input, { ...(options.origin === undefined ? {} : { origin: options.origin }), ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }) })
    const origin = input.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return fail('origin-required', 'listCatalog requires a Session origin')
    const sessionId = input.sessionId ?? selection?.sessionId ?? options.sessionId ?? origin.session
    const budget = budgetFor(input)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (disposed) return fail('cancelled', 'the skills feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the skills catalog request was cancelled')
      const checkedLoop = checkBudgetNow(budget, nowMono)
      if (!checkedLoop.ok) return checkedLoop
      const discovered = await options.gate.run(requestOf(origin, 'skills.listCatalog'), budget, async (context: FeatureGateContext) => {
        if (disposed) return fail('cancelled', 'the skills feature is disposed')
        if (isSignalAborted(input.signal)) return fail('cancelled', 'the skills catalog request was cancelled')
        return await buildDiscovery(context.scope, input, sessionId, budget)
      })
      if (!discovered.ok) return discovered
      type SkillsCommit = Readonly<{ stale: true }> | Readonly<{
        stale: false; scope: FeatureScope; enabled: boolean; globalEnabled: boolean
      }>
      const commit = await options.gate.run<SkillsCommit>(requestOf(origin, 'skills.listCatalog.deliver'), budget, async (context: FeatureGateContext): Promise<Result<SkillsCommit>> => {
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        if (disposed || isSignalAborted(input.signal)) return fail('cancelled', 'the skills catalog request was cancelled')
        if (!sameContextScope(discovered.value.scope, context.scope)) {
          return ok({ stale: true as const })
        }
        const globalEnabled = globalEnabledValue(options.globalEnabled, options.enabled)
        if (globalEnabled !== discovered.value.globalEnabled) {
          return ok({ stale: true as const })
        }
        return ok({
          stale: false as const,
          scope: context.scope,
          enabled: discovered.value.enabled && globalEnabled,
          globalEnabled,
        })
      })
      if (!commit.ok) return commit
      if (commit.value.stale) continue
      if (disposed) return fail('cancelled', 'the skills feature is disposed')
      if (isSignalAborted(input.signal)) return fail('cancelled', 'the skills catalog request was cancelled')
      const finalBudget = checkBudgetNow(budget, nowMono)
      if (!finalBudget.ok) return finalBudget
      const scope = commit.value.scope
      const globalEnabledNow = globalEnabledValue(options.globalEnabled, options.enabled)
      if (globalEnabledNow !== commit.value.globalEnabled) {
        if (!globalEnabledNow) {
          return ok({
            provider: SKILLS_PROVIDER, sessionId, enabled: false, globalEnabled: false,
            skills: [], diagnostics: [], scopeIncarnation: scope.incarnation,
          })
        }
        if (attempt === 0) continue
        return fail('skills-stale', 'the skills settings changed while listing skills')
      }
      if (!commit.value.globalEnabled) {
        return ok({
          provider: SKILLS_PROVIDER, sessionId, enabled: false, globalEnabled: false,
          skills: [], diagnostics: [], scopeIncarnation: scope.incarnation,
        })
      }
      const entries: SkillCatalogEntry[] = []
      const diagnostics = [...discovered.value.diagnostics]
      for (const skill of discovered.value.entries) {
        const projected = projectEntry(skill, scope)
        if (hasNativeId(input.nativeIds, projected.internalId)) {
          diagnostics.push({
            code: 'native-id-conflict',
            message: `native skill winner retained for internal id ${projected.internalId}`,
            root: projected.rootPath,
            rootId: projected.rootId,
            aliasId: projected.aliasId,
            skillName: projected.skillName,
            internalId: projected.internalId,
          })
          continue
        }
        entries.push(projected)
      }
      return ok({
        provider: SKILLS_PROVIDER,
        sessionId,
        enabled: commit.value.enabled,
        globalEnabled: commit.value.globalEnabled,
        skills: entries,
        diagnostics,
        scopeIncarnation: scope.incarnation,
      })
    }
    return fail('skills-stale', 'the scope changed while listing skills')
  }

  async function getInvocation(input: string | SkillInvocationInput): Promise<Result<SkillInvocation>> {
    if (disposed) return fail('cancelled', 'the skills feature is disposed')
    const requestInput: SkillInvocationInput = typeof input === 'string' ? { name: input } : input
    const parsed = parseSkillInvocation(requestInput.name)
    if (parsed === undefined || parsed.kind !== 'additional') {
      return fail(SKILLS_ERROR_CODES.unknown, `unknown skill: ${requestInput.name}`)
    }
    const requestedAlias = parsed.aliasId
    const requestedSkill = parsed.skillName
    const selection = selectSessionInput(requestInput, { ...(options.origin === undefined ? {} : { origin: options.origin }), ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }) })
    const origin = requestInput.origin ?? selection?.origin ?? options.origin
    if (origin === undefined) return fail('origin-required', 'getInvocation requires a Session origin')
    const budget = budgetFor(requestInput)
    if (isSignalAborted(requestInput.signal)) return fail('cancelled', 'the skill invocation was cancelled')
    const prepared = await options.gate.run(requestOf(origin, 'skills.getInvocation'), budget, async (context: FeatureGateContext) => {
      const checked = checkBudgetNow(budget, nowMono)
      if (!checked.ok) return checked
      if (disposed) return fail('cancelled', 'the skills feature is disposed')
      if (isSignalAborted(requestInput.signal)) return fail('cancelled', 'the skill invocation was cancelled')
      const discovered = await buildDiscovery(context.scope, requestInput, requestInput.sessionId ?? origin.session, budget)
      if (!discovered.ok) return discovered
      if (!discovered.value.globalEnabled) return fail(SKILLS_ERROR_CODES.unknown, `unknown skill: ${requestInput.name}`)
      const found = discovered.value.entries.find(entry => entry.aliasId === requestedAlias && entry.skillName === requestedSkill)
      if (found === undefined) return fail(SKILLS_ERROR_CODES.unknown, `unknown skill: ${requestInput.name}`)
      // Only the supervised admission gate supplies this private evidence.
      // Request properties (including panel payloads) cannot select model access.
      const review = Object.hasOwn(context, 'managedSkillReview') ? (context as FeatureGateContext & { managedSkillReview?: {
        model?: boolean
        record?: (proof: {
          path: string
          bound(): boolean
          verify(budget: Budget, content: string, digest: string): boolean
        }) => void
      } }).managedSkillReview : undefined
      const allowed = (policy: { modelInvocable: boolean; userInvocable: boolean }) =>
        review?.model === true ? policy.modelInvocable : policy.userInvocable
      if (!allowed(found)) return fail(SKILLS_ERROR_CODES.unknown, `unknown skill: ${requestInput.name}`)
      const skill = found
      const scope = context.scope
      const preflight = (): Result<true> => {
        const checked = checkBudgetNow(budget, nowMono)
        if (!checked.ok) return checked
        if (disposed || isSignalAborted(requestInput.signal)) return fail('cancelled', 'the skill invocation was cancelled')
        if (!globalEnabledValue(options.globalEnabled, options.enabled)) {
          return fail(SKILLS_ERROR_CODES.unknown, `unknown skill: ${requestInput.name}`)
        }
        return ok(true)
      }
      const beforeCanonicalize = preflight()
      if (!beforeCanonicalize.ok) return beforeCanonicalize
      const canonical = await options.fs.canonicalize(skill.skillPath)
      if (!canonical.ok || !samePath(canonical.value, skill.canonicalSkillPath, scope.platform)) {
        return fail(SKILLS_ERROR_CODES.unknown, `skill ${skill.aliasId}:${skill.skillName} is no longer available`)
      }
      if (!withinRoot(skill.rootPath, canonical.value, scope.platform)) {
        return fail(SKILLS_ERROR_CODES.unknown, `skill ${skill.aliasId}:${skill.skillName} is no longer available`)
      }
      const beforeRead = preflight()
      if (!beforeRead.ok) return beforeRead
      const binding = review?.record && skill.stamp ? { stamp: skill.stamp, record: review.record } : undefined
      const readOptions: { maxBytes?: number; managedSkill: typeof binding } | undefined =
        binding ? { managedSkill: binding } : undefined
      const bodyText = await options.fs.readText(skill.canonicalSkillPath, readOptions)
      if (!bodyText.ok) {
        return fail(SKILLS_ERROR_CODES.unknown, `skill ${skill.aliasId}:${skill.skillName} could not be loaded: ${bodyText.error.code}`)
      }
      const afterRead = preflight()
      if (!afterRead.ok) return afterRead
      const parsedBody = parseSkillMetadata(bodyText.value)
      if (!parsedBody.ok || parsedBody.metadata.name !== skill.skillName || !allowed(parsedBody.metadata)) {
        return fail(SKILLS_ERROR_CODES.unknown, `skill ${skill.aliasId}:${skill.skillName} is no longer available`)
      }
      return ok({ scope, skill, parsedBody })
    })
    if (!prepared.ok) return prepared
    if (disposed || isSignalAborted(requestInput.signal)) return fail('cancelled', 'the skill invocation was cancelled')
    const preparedBudget = checkBudgetNow(budget, nowMono)
    if (!preparedBudget.ok) return preparedBudget
    const { scope, skill, parsedBody } = prepared.value
    const delivered = await options.gate.run(requestOf(origin, 'skills.getInvocation.deliver'), budget, async (context: FeatureGateContext) => {
      const checked = checkBudgetNow(budget, nowMono)
      if (!checked.ok) return checked
      if (disposed || isSignalAborted(requestInput.signal)) return fail('cancelled', 'the skill invocation was cancelled')
      if (!sameContextScope(scope, context.scope)) {
        return fail(SKILLS_ERROR_CODES.unknown, `skill ${skill.aliasId}:${skill.skillName} is no longer available`)
      }
      const globalEnabled = globalEnabledValue(options.globalEnabled, options.enabled)
      if (!globalEnabled) return fail(SKILLS_ERROR_CODES.unknown, `unknown skill: ${requestInput.name}`)
      const currentRoot = context.scope.roots.find(root => root.id === skill.rootId && samePath(root.path, skill.rootPath, context.scope.platform))
      if (currentRoot === undefined || currentRoot.incarnation !== skill.rootIncarnation || !rootEnabledBySettings(currentRoot) || currentRoot.aliasId !== skill.aliasId) {
        return fail(SKILLS_ERROR_CODES.unknown, `skill ${skill.aliasId}:${skill.skillName} is no longer available`)
      }
      const registeredBad = context.scope.registered.find(row => row.id === skill.rootId && row.state !== 'available')
      if (registeredBad !== undefined) return fail(SKILLS_ERROR_CODES.unknown, `skill ${skill.aliasId}:${skill.skillName} is no longer available`)
      return ok({ scope: context.scope })
    })
    if (!delivered.ok) return delivered
    if (disposed) return fail('cancelled', 'the skills feature is disposed')
    if (isSignalAborted(requestInput.signal)) return fail('cancelled', 'the skill invocation was cancelled')
    const finalBudget = checkBudgetNow(budget, nowMono)
    if (!finalBudget.ok) return finalBudget
    if (!globalEnabledValue(options.globalEnabled, options.enabled)) {
      return fail(SKILLS_ERROR_CODES.unknown, `unknown skill: ${requestInput.name}`)
    }
    const content = parsedBody.body
    const resolvedInternalId = internalSkillId(delivered.value.scope.primaryRoot, skill.rootId, skill.skillName)
    return ok({
      provider: SKILLS_PROVIDER,
      kind: 'skill',
      name: `${skill.aliasId}:${skill.skillName}`,
      invocation: skillInvocationName(skill.aliasId, skill.skillName),
      aliasId: skill.aliasId,
      skillName: skill.skillName,
      internalId: resolvedInternalId,
      internalSkillId: resolvedInternalId,
      description: parsedBody.metadata.description,
      modelInvocable: parsedBody.metadata.modelInvocable,
      userInvocable: parsedBody.metadata.userInvocable,
      content,
      digest: digestText(content),
      rootId: skill.rootId,
      rootPath: skill.rootPath,
      ...(skill.rootIncarnation === undefined ? {} : { rootIncarnation: skill.rootIncarnation }),
      skillPath: skill.skillPath,
      scopeIncarnation: delivered.value.scope.incarnation,
    })
  }

  function invalidate(): void {
    caches.clear()
  }

  function dispose(): void {
    disposed = true
    caches.clear()
  }

  return { listCatalog, getInvocation, invalidate, dispose }
}
