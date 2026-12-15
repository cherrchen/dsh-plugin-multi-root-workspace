import { fail, ok } from './internal.ts'
import type { Brand, DomainError, DomainResult, Id, Mode } from './identity.ts'

export type CapabilityId = Brand<'capability'>

export type Fact =
  | 'session.workspaceWrite'
  | 'targets.pinned'
  | 'dispatch.known'
  | 'run.covered'
  | 'peer.current'
  | 'dialect.subtracts'
  | 'backend.proved'
  | 'composition.intact'
  | 'binding.current'
  | 'target.unrestricted'

export type Condition =
  | Readonly<{ fact: Fact; equals: boolean }>
  | Readonly<{ all: readonly Condition[] }>
  | Readonly<{ any: readonly Condition[] }>

export type Verdict =
  | Readonly<{ status: 'SUPPORTED'; evidence: readonly Id[] }>
  | Readonly<{ status: 'CONDITIONAL'; evidence: readonly Id[]; when: Condition; otherwise: string }>
  | Readonly<{ status: 'UNSUPPORTED'; basis: string }>
  | Readonly<{ status: 'UNVERIFIED'; gap: string }>

export type CapabilityRule = Readonly<{
  id: Id
  contexts: readonly Id[]
  cap: CapabilityId
  replaces?: Id
  verdict: Verdict
}>

export type CapabilityDenialScope = 'operation' | 'root' | 'tool' | 'session' | 'host'

export type CapabilityNeed = Readonly<{
  operation: string
  contract: string
  all: readonly CapabilityId[]
  extra: readonly Readonly<{ when: Condition; require: readonly CapabilityId[] }>[]
  denialScope: CapabilityDenialScope
}>

export type CapabilityDenial = Readonly<{
  code: string
  contract: string
  missing: readonly CapabilityId[]
  scope: CapabilityDenialScope
  remedy: string
  requiredMode?: Mode
  correlation: Id
}>

export type CapabilityVerdict = Readonly<{
  status: 'supported' | 'conditional' | 'unsupported' | 'unverified'
  reason?: string
}>

export type CapabilityResolution = Readonly<{
  available: ReadonlySet<CapabilityId>
  verdicts: ReadonlyMap<CapabilityId, CapabilityVerdict>
}>

export type CapabilityNeedError = DomainError & CapabilityDenial

const CAPABILITY_PATTERN = /^[a-z][a-z0-9]*([.][a-z][a-z0-9]*)+$/

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isValidCapabilityId(value: unknown): value is CapabilityId {
  return typeof value === 'string' && CAPABILITY_PATTERN.test(value)
}

const MAX_CONDITION_DEPTH = 8
const MAX_CONDITION_NODES = 64

type ConditionCompileState = { nodes: number }

function conditionError(message: string, detail?: Readonly<Record<string, string>>) {
  return fail('invalid-condition', message, detail)
}

function validateConditionNode(
  value: unknown,
  depth: number,
  state: ConditionCompileState,
): DomainResult<Condition> {
  if (depth > MAX_CONDITION_DEPTH) {
    return conditionError('condition exceeds the maximum depth of 8', { depth: String(depth) })
  }
  state.nodes += 1
  if (state.nodes > MAX_CONDITION_NODES) {
    return conditionError('condition exceeds the maximum node count of 64')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return conditionError('condition must be an object')
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  const hasFact = Object.prototype.hasOwnProperty.call(record, 'fact')
  const hasEquals = Object.prototype.hasOwnProperty.call(record, 'equals')
  const hasAll = Object.prototype.hasOwnProperty.call(record, 'all')
  const hasAny = Object.prototype.hasOwnProperty.call(record, 'any')

  if (hasFact || hasEquals) {
    if (keys.length !== 2 || !hasFact || !hasEquals) {
      return conditionError('a fact condition must contain exactly fact and equals')
    }
    if (!isNonEmptyString(record.fact)) {
      return conditionError('condition fact must be a non-empty string')
    }
    if (typeof record.equals !== 'boolean') {
      return conditionError('condition equals must be a boolean')
    }
    return ok({ fact: record.fact as Fact, equals: record.equals })
  }
  if (hasAll) {
    if (keys.length !== 1 || !Array.isArray(record.all)) {
      return conditionError('an all condition must contain exactly one condition array')
    }
    if (record.all.length === 0) {
      return conditionError('an all condition must not be empty')
    }
    const children: Condition[] = []
    for (const child of record.all) {
      const result = validateConditionNode(child, depth + 1, state)
      if (!result.ok) return result
      children.push(result.value)
    }
    return ok({ all: children })
  }
  if (hasAny) {
    if (keys.length !== 1 || !Array.isArray(record.any)) {
      return conditionError('an any condition must contain exactly one condition array')
    }
    if (record.any.length === 0) {
      return conditionError('an any condition must not be empty')
    }
    const children: Condition[] = []
    for (const child of record.any) {
      const result = validateConditionNode(child, depth + 1, state)
      if (!result.ok) return result
      children.push(result.value)
    }
    return ok({ any: children })
  }
  return conditionError('condition must be a fact, all, or any node')
}

/** Structural validation of the bounded, side-effect-free condition tree. */
export function validateCondition(condition: Condition): DomainResult<Condition> {
  return validateConditionNode(condition, 0, { nodes: 0 })
}

function evaluateValidCondition(
  condition: Condition,
  facts: Readonly<Partial<Record<Fact, boolean>>>,
): boolean | undefined {
  if ('fact' in condition) {
    const value = facts[condition.fact]
    if (typeof value !== 'boolean') return undefined
    return value === condition.equals
  }
  if ('all' in condition) {
    let unknown = false
    for (const child of condition.all) {
      const result = evaluateValidCondition(child, facts)
      if (result === false) return false
      if (result === undefined) unknown = true
    }
    return unknown ? undefined : true
  }
  let unknown = false
  for (const child of condition.any) {
    const result = evaluateValidCondition(child, facts)
    if (result === true) return true
    if (result === undefined) unknown = true
  }
  return unknown ? undefined : false
}

/** Tri-state evaluation; missing facts and invalid trees fail closed. */
export function evaluateCondition(
  condition: Condition,
  facts: Readonly<Partial<Record<Fact, boolean>>>,
): boolean | undefined {
  const validated = validateCondition(condition)
  if (!validated.ok) return undefined
  if (typeof facts !== 'object' || facts === null) return undefined
  return evaluateValidCondition(validated.value, facts)
}

function validEvidence(value: unknown): value is readonly Id[] {
  return Array.isArray(value) && value.length > 0 && value.every(item => isNonEmptyString(item))
}

function validateVerdict(verdict: unknown): boolean {
  if (typeof verdict !== 'object' || verdict === null || Array.isArray(verdict)) return false
  const record = verdict as Record<string, unknown>
  if (record.status === 'SUPPORTED') return validEvidence(record.evidence)
  if (record.status === 'CONDITIONAL') {
    if (!validEvidence(record.evidence)) return false
    if (!isNonEmptyString(record.otherwise)) return false
    return validateCondition(record.when as Condition).ok
  }
  if (record.status === 'UNSUPPORTED') return isNonEmptyString(record.basis)
  if (record.status === 'UNVERIFIED') return isNonEmptyString(record.gap)
  return false
}

/**
 * Compiles the effective capability verdicts for one exact certification
 * context. Duplicate bases, dangling or chained replacements, cross-cap
 * replacements, and multiple replacements for one base are invalid.
 */
export function compileCapabilityRules(
  rules: readonly CapabilityRule[],
  context: Id,
): DomainResult<ReadonlyMap<CapabilityId, Verdict>> {
  if (!Array.isArray(rules)) {
    return fail('invalid-capability-rules', 'capability rules must be an array')
  }
  if (!isNonEmptyString(context)) {
    return fail('invalid-capability-rules', 'a non-empty context Id is required')
  }
  const ruleIds = new Set<string>()
  for (const rule of rules) {
    if (typeof rule !== 'object' || rule === null) {
      return fail('invalid-capability-rules', 'each capability rule must be an object')
    }
    if (!isNonEmptyString(rule.id)) {
      return fail('invalid-capability-rules', 'each capability rule needs a non-empty id')
    }
    if (ruleIds.has(rule.id)) {
      return fail('invalid-capability-rules', `duplicate capability rule id "${rule.id}"`, { id: rule.id })
    }
    ruleIds.add(rule.id)
    if (!Array.isArray(rule.contexts) || rule.contexts.length === 0 || !rule.contexts.every((item: unknown) => isNonEmptyString(item))) {
      return fail('invalid-capability-rules', `rule "${rule.id}" must list at least one context`, { id: rule.id })
    }
    if (!isValidCapabilityId(rule.cap)) {
      return fail('invalid-capability-rules', `rule "${rule.id}" has an invalid capability id`, { id: rule.id })
    }
    if (rule.replaces !== undefined && !isNonEmptyString(rule.replaces)) {
      return fail('invalid-capability-rules', `rule "${rule.id}" has an invalid replaces id`, { id: rule.id })
    }
    if (!validateVerdict(rule.verdict)) {
      return fail('invalid-capability-rules', `rule "${rule.id}" has an invalid verdict`, { id: rule.id })
    }
  }

  const applicable = rules.filter(rule => rule.contexts.includes(context))
  const baseById = new Map<string, CapabilityRule>()
  const baseByCap = new Map<CapabilityId, CapabilityRule>()
  const replacementByCap = new Map<CapabilityId, CapabilityRule>()

  for (const rule of applicable) {
    if (rule.replaces !== undefined) continue
    if (baseByCap.has(rule.cap)) {
      return fail('invalid-capability-rules', `duplicate base rule for capability "${rule.cap}" in this context`, {
        cap: rule.cap,
      })
    }
    baseById.set(rule.id, rule)
    baseByCap.set(rule.cap, rule)
  }
  for (const rule of applicable) {
    if (rule.replaces === undefined) continue
    const target = baseById.get(rule.replaces)
    if (target === undefined || target.cap !== rule.cap) {
      return fail(
        'invalid-capability-rules',
        `rule "${rule.id}" must replace an existing base rule for the same capability in this context`,
        { id: rule.id },
      )
    }
    if (replacementByCap.has(rule.cap)) {
      return fail('invalid-capability-rules', `capability "${rule.cap}" has more than one replacement rule`, {
        cap: rule.cap,
      })
    }
    replacementByCap.set(rule.cap, rule)
  }

  const effective = new Map<CapabilityId, Verdict>()
  for (const [cap, base] of baseByCap) {
    const replacement = replacementByCap.get(cap)
    effective.set(cap, replacement === undefined ? base.verdict : replacement.verdict)
  }
  return ok(effective)
}

/** Compiles and resolves one context's capabilities against current facts. */
export function resolveCapabilitySet(
  rules: readonly CapabilityRule[],
  context: Id,
  facts: Readonly<Partial<Record<Fact, boolean>>>,
): DomainResult<CapabilityResolution> {
  const compiled = compileCapabilityRules(rules, context)
  if (!compiled.ok) return { ok: false, error: compiled.error }
  const available = new Set<CapabilityId>()
  const verdicts = new Map<CapabilityId, CapabilityVerdict>()
  for (const [cap, verdict] of compiled.value) {
    if (verdict.status === 'SUPPORTED') {
      if (verdict.evidence.length > 0) {
        verdicts.set(cap, { status: 'supported' })
        available.add(cap)
      } else {
        verdicts.set(cap, { status: 'unverified', reason: 'evidence-missing' })
      }
      continue
    }
    if (verdict.status === 'CONDITIONAL') {
      if (verdict.evidence.length === 0) {
        verdicts.set(cap, { status: 'unverified', reason: 'evidence-missing' })
        continue
      }
      const result = evaluateCondition(verdict.when, facts)
      if (result === true) {
        verdicts.set(cap, { status: 'conditional' })
        available.add(cap)
      } else if (result === false) {
        verdicts.set(cap, { status: 'conditional', reason: 'condition-false' })
      } else {
        verdicts.set(cap, { status: 'conditional', reason: 'condition-unavailable' })
      }
      continue
    }
    if (verdict.status === 'UNSUPPORTED') {
      verdicts.set(cap, { status: 'unsupported', reason: verdict.basis })
      continue
    }
    verdicts.set(cap, { status: 'unverified', reason: verdict.gap })
  }
  return ok({ available, verdicts })
}

const DEFAULT_REMEDY = 'enable the required capability or use a supported mode'

function uniqueCapabilities(caps: readonly CapabilityId[]): CapabilityId[] {
  const seen = new Set<CapabilityId>()
  const result: CapabilityId[] = []
  for (const cap of caps) {
    if (seen.has(cap)) continue
    seen.add(cap)
    result.push(cap)
  }
  return result
}

function needError(
  code: string,
  need: CapabilityNeed,
  missing: readonly CapabilityId[],
  remedy: string,
  correlation: Id,
  requiredMode?: Mode,
): CapabilityNeedError {
  return {
    code,
    message: `capability need for "${need.operation}" was denied (${code})`,
    contract: need.contract,
    missing,
    scope: need.denialScope,
    remedy,
    ...(requiredMode === undefined ? {} : { requiredMode }),
    correlation,
  }
}

function validateNeed(need: CapabilityNeed): DomainError | undefined {
  if (typeof need !== 'object' || need === null) {
    return { code: 'invalid-capability-need', message: 'capability need must be an object' }
  }
  if (!isNonEmptyString(need.operation)) {
    return { code: 'invalid-capability-need', message: 'capability need requires a non-empty operation' }
  }
  if (!isNonEmptyString(need.contract)) {
    return { code: 'invalid-capability-need', message: 'capability need requires a non-empty contract' }
  }
  if (!Array.isArray(need.all) || !need.all.every(item => isValidCapabilityId(item))) {
    return { code: 'invalid-capability-need', message: 'capability need.all must contain valid capability ids' }
  }
  if (!Array.isArray(need.extra)) {
    return { code: 'invalid-capability-need', message: 'capability need.extra must be an array' }
  }
  for (const entry of need.extra) {
    if (typeof entry !== 'object' || entry === null || !Array.isArray(entry.require) || !entry.require.every((item: unknown) => isValidCapabilityId(item))) {
      return { code: 'invalid-capability-need', message: 'each capability need extra must carry valid require ids' }
    }
    const condition = validateCondition(entry.when)
    if (!condition.ok) {
      return {
        code: 'invalid-capability-need',
        message: 'each capability need extra must carry a valid condition',
        detail: { cause: condition.error.code },
      }
    }
  }
  if (
    need.denialScope !== 'operation'
    && need.denialScope !== 'root'
    && need.denialScope !== 'tool'
    && need.denialScope !== 'session'
    && need.denialScope !== 'host'
  ) {
    return { code: 'invalid-capability-need', message: 'capability need has an invalid denialScope' }
  }
  return undefined
}

/**
 * Evaluates one operation's capability need against the currently available
 * set. Extra requirements whose condition is unknown fail closed.
 */
export function evaluateCapabilityNeed(
  need: CapabilityNeed,
  available: ReadonlySet<CapabilityId>,
  facts: Readonly<Partial<Record<Fact, boolean>>>,
  options?: Readonly<{ correlation: Id; requiredMode?: Mode; code?: string; remedy?: string }>,
): DomainResult<true> {
  const invalidNeed = validateNeed(need)
  if (invalidNeed !== undefined) return { ok: false, error: invalidNeed }
  if (options === undefined || !isNonEmptyString(options.correlation)) {
    return fail('invalid-capability-need', 'options.correlation is required', { field: 'correlation' })
  }
  if (options.requiredMode !== undefined && options.requiredMode !== 'native' && options.requiredMode !== 'enhanced') {
    return fail('invalid-capability-need', 'options.requiredMode must be native or enhanced', { field: 'requiredMode' })
  }
  if (options.code !== undefined && !isNonEmptyString(options.code)) {
    return fail('invalid-capability-need', 'options.code must be a non-empty string when supplied', { field: 'code' })
  }
  if (options.remedy !== undefined && typeof options.remedy !== 'string') {
    return fail('invalid-capability-need', 'options.remedy must be a string when supplied', { field: 'remedy' })
  }
  if (typeof available?.has !== 'function') {
    return fail('invalid-capability-need', 'available must be a capability set', { field: 'available' })
  }

  const required: CapabilityId[] = []
  const requiredSeen = new Set<CapabilityId>()
  const addRequired = (cap: CapabilityId): void => {
    if (requiredSeen.has(cap)) return
    requiredSeen.add(cap)
    required.push(cap)
  }
  for (const cap of need.all) addRequired(cap)

  const remedy = options.remedy ?? DEFAULT_REMEDY
  const requiredMode = options.requiredMode
  for (const entry of need.extra) {
    const result = evaluateCondition(entry.when, facts)
    if (result === undefined) {
      return {
        ok: false,
        error: needError(
          'capability-condition-unavailable',
          need,
          uniqueCapabilities(entry.require),
          remedy,
          options.correlation,
          requiredMode,
        ),
      }
    }
    if (result) {
      for (const cap of entry.require) addRequired(cap)
    }
  }

  const missing: CapabilityId[] = []
  const missingSeen = new Set<CapabilityId>()
  for (const cap of required) {
    if (available.has(cap) || missingSeen.has(cap)) continue
    missingSeen.add(cap)
    missing.push(cap)
  }
  if (missing.length > 0) {
    const code = options.code ?? (requiredMode === 'enhanced' ? 'native-contract-unsupported' : 'capability-missing')
    return {
      ok: false,
      error: needError(code, need, missing, remedy, options.correlation, requiredMode),
    }
  }
  return ok(true)
}

/** Structural type guard for a capability denial carried as a DomainError. */
export function isCapabilityDenial(error: unknown): error is CapabilityNeedError {
  if (typeof error !== 'object' || error === null) return false
  const record = error as Record<string, unknown>
  return typeof record.code === 'string'
    && typeof record.message === 'string'
    && typeof record.contract === 'string'
    && Array.isArray(record.missing)
    && record.missing.every(item => typeof item === 'string')
    && (record.scope === 'operation'
      || record.scope === 'root'
      || record.scope === 'tool'
      || record.scope === 'session'
      || record.scope === 'host')
    && typeof record.remedy === 'string'
    && typeof record.correlation === 'string'
    && (record.requiredMode === undefined
      || record.requiredMode === 'native'
      || record.requiredMode === 'enhanced')
}
