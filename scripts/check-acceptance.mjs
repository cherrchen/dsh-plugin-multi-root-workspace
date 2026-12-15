#!/usr/bin/env node
/**
 * Stage 5F acceptance registry gate.
 *
 * Validates the machine-readable acceptance registry under `scripts/acceptance/`:
 * case identity, applicability axes, evidence contract, frozen denominators,
 * referential integrity, obligation coverage, RETAIN/AC expansion, and the
 * generated traceability projections. The registry is design data; it must not
 * claim runtime evidence (target_status stays `pending` until Stage 6).
 *
 * Usage:
 *   node scripts/check-acceptance.mjs                 # full gate
 *   node scripts/check-acceptance.mjs --shard 5F-B    # validate one work package
 *   node scripts/check-acceptance.mjs --render-trace  # print trace projections
 *   node scripts/check-acceptance.mjs --write-trace   # rewrite trace projections
 *   node scripts/check-acceptance.mjs --json          # machine-readable diagnostics
 *   --historical-tree / --migration                  # explicit Stage 6 checks (also in full gate)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkEvidence } from './lib/acceptance-evidence.mjs'
import { validateMigration, validateStageExit } from './lib/acceptance-migration.mjs'
import { expandMatrix, validateTargetExclusions } from './lib/acceptance-matrix.mjs'

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const TRACE_DOCS = [
  {
    path: 'docs/plans/active/2026-12-14-stage-5f-trace.md',
    kinds: ['delta', 'inv', 'eng', 'x', 'vor'],
    title: '设计、不变量、执行入口与义务追踪',
  },
  {
    path: 'docs/plans/active/2026-12-14-stage-5f-trace-requirements.md',
    kinds: ['req'],
    title: '需求与验收标准追踪',
  },
]
const TRACE_START = '<!-- ACCEPTANCE-TRACE:START -->'
const TRACE_END = '<!-- ACCEPTANCE-TRACE:END -->'
const KINDS = ['delta', 'inv', 'eng', 'req', 'vor', 'x']
const REQUIRED_CASE_FIELDS = ['id', 'title', 'shard', 'group', 'contracts', 'applicability', 'evidence', 'verification']
const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string')
const unique = values => [...new Set(values)]

function readJson(root, rel, required = true) {
  const file = join(root, rel)
  if (!existsSync(file)) return required ? { __missing: rel } : undefined
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** Load every registry input from a repository root. */
export function loadRegistry(root = REPO_ROOT, { shard } = {}) {
  const model = readJson(root, 'scripts/acceptance/model.json')
  const obligations = readJson(root, 'scripts/acceptance/obligations.json')
  const certification = readJson(root, 'scripts/acceptance/certification.json', false)
  const cases = []
  for (const [name, shardModel] of Object.entries(model.shards ?? {})) {
    if (shard && shard !== name) continue
    const data = readJson(root, join('scripts/acceptance/cases', shardModel.caseFile), false)
    if (data === undefined) {
      cases.push({ __shardFile: name, __missing: shardModel.caseFile })
      continue
    }
    if (!Array.isArray(data)) cases.push({ __shardFile: name, __notArray: true })
    else for (const item of data) cases.push({ ...item, __shardFile: shardModel.caseFile, __shardName: name })
  }
  return { model, obligations, certification, cases }
}

function pushIssue(issues, level, check, message) {
  issues.push({ level, check, message })
}

function checkPathsExist(issues, check, values, label, { optional = false } = {}) {
  if (!isStringArray(values)) {
    pushIssue(issues, 'error', check, label + ' must be a string array')
    return
  }
  if (values.length === 0 && !optional) pushIssue(issues, 'error', check, label + ' must not be empty')
  for (const value of values) {
    if (typeof value !== 'string' || value.trim() === '') {
      pushIssue(issues, 'error', check, label + ' contains an empty entry')
      continue
    }
    const path = join(REPO_ROOT, value)
    if (!existsSync(path)) pushIssue(issues, 'error', check, label + ' points at a missing path: ' + value)
  }
}

function validateModelAndObligations(issues, model, obligations) {
  const check = 'model'
  if (!model || model.__missing) {
    pushIssue(issues, 'error', check, 'missing model.json')
    return
  }
  const axes = model.axes ?? {}
  for (const axis of ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'levels', 'scopes', 'stages', 'evidenceStatuses', 'evidenceClasses', 'assertionKinds', 'caseGroups']) {
    if (!isStringArray(axes[axis]) || axes[axis].length === 0) pushIssue(issues, 'error', check, 'axis ' + axis + ' is missing or empty')
  }
  const prefixes = new Map()
  for (const [shard, shardModel] of Object.entries(model.shards ?? {})) {
    for (const prefix of shardModel.prefixes ?? []) {
      if (prefixes.has(prefix)) pushIssue(issues, 'error', check, 'prefix ' + prefix + ' is owned by both ' + prefixes.get(prefix) + ' and ' + shard)
      prefixes.set(prefix, shard)
    }
  }
  const caps = model.capabilities ?? {}
  for (const cap of caps.active ?? []) if ((caps.retired ?? []).includes(cap)) pushIssue(issues, 'error', check, 'capability ' + cap + ' is both active and retired')
  const activeCaps = new Set(caps.active ?? [])
  for (const [key, value] of Object.entries(model.contracts ?? {})) {
    if (!key.startsWith('TGT-') && !key.startsWith('contract-')) pushIssue(issues, 'error', check, 'contract key is outside the allowed families: ' + key)
    if (!existsSync(join(REPO_ROOT, value))) pushIssue(issues, 'error', check, 'contract ' + key + ' points at a missing file: ' + value)
  }
  const targets = [...Object.keys(model.contracts ?? {})].filter(key => key.startsWith('TGT-'))
  const denominators = model.frozenDenominators ?? {}
  if (targets.length !== denominators.targets) pushIssue(issues, 'error', check, 'target contract count ' + targets.length + ' != frozen ' + denominators.targets)

  const list = obligations?.obligations
  if (!Array.isArray(list)) {
    pushIssue(issues, 'error', 'obligations', 'obligations.json must contain an obligations array')
    return { byId: new Map(), activeCaps, denominators }
  }
  const byId = new Map()
  const knownContracts = new Set(Object.keys(model.contracts ?? {}))
  for (const obligation of list) {
    const id = obligation.id
    if (typeof id !== 'string' || id === '') {
      pushIssue(issues, 'error', 'obligations', 'obligation without id: ' + JSON.stringify(obligation))
      continue
    }
    if (byId.has(id)) pushIssue(issues, 'error', 'obligations', 'duplicate obligation id: ' + id)
    byId.set(id, obligation)
    if (!KINDS.includes(obligation.kind)) pushIssue(issues, 'error', 'obligations', id + ': invalid kind ' + obligation.kind)
    if (!Object.hasOwn(model.shards ?? {}, obligation.owner ?? '')) pushIssue(issues, 'error', 'obligations', id + ': owner is not a declared shard: ' + obligation.owner)
    const requiresTarget = obligation.kind === 'delta' || obligation.kind === 'inv' || obligation.kind === 'eng' || obligation.kind === 'req'
    if (requiresTarget && !knownContracts.has(obligation.target)) pushIssue(issues, 'error', 'obligations', id + ': unknown target contract ' + obligation.target)
    if (obligation.kind === 'vor' && !['architecture', 'release', 'platform', 'routine'].includes(obligation.blocking)) pushIssue(issues, 'error', 'obligations', id + ': invalid blocking level')
    if (obligation.kind === 'req' && !['prd', 'fr', 'nfr', 'ac'].includes(obligation.reqKind)) pushIssue(issues, 'error', 'obligations', id + ': invalid reqKind')
    if (obligation.kind === 'inv') {
      if (!['retain', 'amend', 'replace'].includes(obligation.disposition)) pushIssue(issues, 'error', 'obligations', id + ': invalid disposition')
      if (!knownContracts.has(obligation.contract)) pushIssue(issues, 'error', 'obligations', id + ': unknown AS-IS contract ' + obligation.contract)
      if (obligation.disposition === 'retain' && obligation.delta !== undefined) pushIssue(issues, 'error', 'obligations', id + ': RETAIN invariant must not carry a delta')
      if (obligation.disposition !== 'retain' && obligation.delta === undefined) pushIssue(issues, 'error', 'obligations', id + ': AMEND/REPLACE invariant must reference its delta')
    }
  }
  // Delta <-> invariant reverse mapping.
  for (const obligation of list) {
    if (obligation.kind !== 'delta') continue
    for (const invId of obligation.invs ?? []) {
      const inv = byId.get(invId)
      if (!inv || inv.kind !== 'inv') pushIssue(issues, 'error', 'obligations', obligation.id + ': unknown invariant ' + invId)
      else if (inv.delta !== obligation.id) pushIssue(issues, 'error', 'obligations', obligation.id + ': ' + invId + ' maps to ' + inv.delta + ' instead')
    }
  }
  for (const obligation of list) {
    if (obligation.kind !== 'inv' || obligation.disposition === 'retain') continue
    const delta = byId.get(obligation.delta)
    if (!delta || delta.kind !== 'delta') pushIssue(issues, 'error', 'obligations', obligation.id + ': unknown delta ' + obligation.delta)
    else if (!(delta.invs ?? []).includes(obligation.id)) pushIssue(issues, 'error', 'obligations', obligation.id + ': delta ' + delta.id + ' does not list this invariant')
  }

  const count = (kind, predicate = () => true) => list.filter(item => item.kind === kind && predicate(item)).length
  const invariants = list.filter(item => item.kind === 'inv')
  const requirements = list.filter(item => item.kind === 'req')
  const domainAc = requirements.filter(item => item.reqKind === 'ac' && /^AC-(LOCAL|REMOTE)-/u.test(item.id))
  const expectations = [
    ['deltas', count('delta'), denominators.deltas],
    ['invariants', count('inv'), denominators.invariants],
    ['retain', invariants.filter(item => item.disposition === 'retain').length, denominators.retain],
    ['amend', invariants.filter(item => item.disposition === 'amend').length, denominators.amend],
    ['replace', invariants.filter(item => item.disposition === 'replace').length, denominators.replace],
    ['requirements', count('req'), denominators.requirements],
    ['engineeringInvariants', count('eng'), denominators.engineeringInvariants],
    ['vor', count('vor'), denominators.vor],
    ['xEntries', count('x'), denominators.xEntries],
    ['acceptanceCriteria', domainAc.length, denominators.acceptanceCriteria],
  ]
  for (const [label, actual, frozen] of expectations) {
    if (actual !== frozen) pushIssue(issues, 'error', 'denominators', label + ': ' + actual + ' != frozen ' + frozen)
  }
  for (const [kind, frozen] of Object.entries(denominators.requirementsByKind ?? {})) {
    const actual = requirements.filter(item => item.reqKind === kind).length
    if (actual !== frozen) pushIssue(issues, 'error', 'denominators', 'requirements.' + kind + ': ' + actual + ' != frozen ' + frozen)
  }
  const blocking = { architecture: 0, release: 0, platform: 0, routine: 0 }
  for (const vor of list.filter(item => item.kind === 'vor')) blocking[vor.blocking] += 1
  const blockingFrozen = { architecture: 11, release: 10, platform: 3, routine: 1 }
  for (const [level, expected] of Object.entries(blockingFrozen)) {
    if (blocking[level] !== expected) pushIssue(issues, 'error', 'denominators', 'VOR blocking ' + level + ': ' + blocking[level] + ' != frozen ' + expected)
  }
  return { byId, activeCaps, knownContracts }
}

function caseRefs(item) {
  const refs = []
  for (const field of ['deltas', 'invariants', 'requirements', 'obligations', 'x_items']) {
    for (const value of item[field] ?? []) refs.push(value)
  }
  return refs
}

const FROZEN_TRACE = 'docs/plans/active/2026-12-12-stage-5e-trace.md'

/** Read the frozen Stage 5E trace projection and derive obligation -> target contract. */
export function readFrozenTargets(root = REPO_ROOT) {
  const file = join(root, FROZEN_TRACE)
  if (!existsSync(file)) return { error: 'missing frozen trace ' + FROZEN_TRACE }
  const map = new Map()
  let section = ''
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.startsWith('### ')) { section = line.slice(4).trim(); continue }
    if (!line.startsWith('|')) continue
    const cells = line.split('|').map(cell => cell.trim()).slice(1, -1)
    if (section.startsWith('决定 → 增量 → 唯一行为 owner')) {
      if (/^CD-/.test(cells[1] ?? '') && /^TGT-/.test(cells[3] ?? '')) map.set(cells[1], cells[3])
    } else if (section.startsWith('产品不变量逐项转接')) {
      if (/^INV-[A-Z]/.test(cells[0] ?? '') && /^[A-Z]+(?:-[A-Z]+)*$/u.test(cells[2] ?? '')) map.set(cells[0], 'TGT-' + cells[2])
    } else if (section.startsWith('需求与验收逐项转接')) {
      if (/^(?:PRD|NFR|AC|FR)-/.test(cells[0] ?? '') && /^[A-Z]+(?:-[A-Z]+)*$/u.test(cells[1] ?? '')) map.set(cells[0], 'TGT-' + cells[1])
    }
  }
  // The frozen trace states this mapping in prose: "INV-ENGINEERING-RESOURCE-001 至 006 全部接 TGT-ENG → distribution → VOR-13/19".
  for (let index = 1; index <= 6; index += 1) map.set('INV-ENGINEERING-RESOURCE-' + String(index).padStart(3, '0'), 'TGT-ENG')
  return { map }
}

function validateFrozenProjection(issues, obligations, root) {
  const frozen = readFrozenTargets(root)
  if (frozen.error) {
    pushIssue(issues, 'error', 'frozen-projection', frozen.error)
    return
  }
  const expected = 21 + 77 + 86 + 6
  if (frozen.map.size !== expected) pushIssue(issues, 'error', 'frozen-projection', 'frozen projection has ' + frozen.map.size + ' mappings, expected ' + expected)
  for (const obligation of obligations.obligations ?? []) {
    if (!['delta', 'inv', 'eng', 'req'].includes(obligation.kind)) continue
    const target = frozen.map.get(obligation.id)
    if (target === undefined) pushIssue(issues, 'error', 'frozen-projection', obligation.id + ' is missing from the frozen 5E trace projection')
    else if (target !== obligation.target) pushIssue(issues, 'error', 'frozen-projection', obligation.id + ': target ' + obligation.target + ' != frozen ' + target)
  }
}

function validateCase(issues, item, context) {
  const id = item.id ?? '<missing id>'
  const check = 'case ' + id
  if (item.__missing) {
    pushIssue(issues, 'error', 'shards', 'missing case file for shard ' + item.__shardFile + ': ' + item.__missing)
    return null
  }
  if (item.__notArray) {
    pushIssue(issues, 'error', 'shards', 'case file for shard ' + item.__shardFile + ' must be a JSON array')
    return null
  }
  for (const field of REQUIRED_CASE_FIELDS) if (item[field] === undefined) pushIssue(issues, 'error', check, 'missing field ' + field)
  if (typeof id !== 'string' || !new RegExp(context.model.caseIdPattern, 'u').test(id)) {
    pushIssue(issues, 'error', check, 'invalid case id')
    return null
  }
  if (!Object.hasOwn(context.model.shards, item.shard ?? '')) pushIssue(issues, 'error', check, 'unknown shard ' + item.shard)
  else if (!(context.model.shards[item.shard].prefixes ?? []).some(prefix => id.startsWith(prefix + '-'))) pushIssue(issues, 'error', check, 'prefix does not belong to shard ' + item.shard)
  if (item.__shardFile && item.shard && context.model.shards[item.shard]?.caseFile !== item.__shardFile) pushIssue(issues, 'error', check, 'case is stored in the wrong shard file')
  if (!(context.model.axes.caseGroups ?? []).includes(item.group)) pushIssue(issues, 'error', check, 'unknown group ' + item.group)
  if (typeof item.title !== 'string' || item.title.trim() === '') pushIssue(issues, 'error', check, 'title must not be empty')

  for (const [field, kinds] of Object.entries({
    deltas: ['delta'], invariants: ['inv', 'eng'], requirements: ['req'], obligations: ['vor'], x_items: ['x'],
  })) {
    for (const ref of item[field] ?? []) {
      const kind = context.byId.get(ref)?.kind
      if (kind && !kinds.includes(kind)) pushIssue(issues, 'error', check, ref + ' does not belong in ' + field)
    }
  }
  const refs = caseRefs(item)
  if (refs.length === 0 && item.group !== 'governance') pushIssue(issues, 'error', check, 'case must reference at least one obligation (only governance cases may be pure audits)')
  for (const ref of refs) if (!context.byId.has(ref)) pushIssue(issues, 'error', check, 'unknown obligation reference ' + ref)
  for (const ref of item.invariants ?? []) {
    const obligation = context.byId.get(ref)
    if (!obligation) continue
    if (obligation.kind === 'inv') {
      if (!(item.contracts ?? []).includes(obligation.target)) pushIssue(issues, 'error', check, ref + ' requires its target contract ' + obligation.target)
      if (obligation.disposition === 'retain' && !(item.contracts ?? []).includes(obligation.contract)) pushIssue(issues, 'error', check, ref + ' is RETAIN and requires its AS-IS contract ' + obligation.contract)
    }
    if (obligation.kind === 'eng' && !(item.contracts ?? []).includes(obligation.contract)) pushIssue(issues, 'error', check, ref + ' requires its AS-IS contract ' + obligation.contract)
  }
  for (const ref of item.requirements ?? []) {
    const obligation = context.byId.get(ref)
    if (obligation && obligation.target && !(item.contracts ?? []).includes(obligation.target)) pushIssue(issues, 'error', check, ref + ' requires its target contract ' + obligation.target)
  }
  for (const ref of item.deltas ?? []) {
    const obligation = context.byId.get(ref)
    if (obligation?.target && !(item.contracts ?? []).includes(obligation.target)) pushIssue(issues, 'error', check, ref + ' requires its target contract ' + obligation.target)
  }
  for (const contract of item.contracts ?? []) {
    if (!Object.hasOwn(context.model.contracts, contract)) pushIssue(issues, 'error', check, 'unknown contract ' + contract)
  }
  if (!isStringArray(item.contracts) || item.contracts.length === 0) pushIssue(issues, 'error', check, 'contracts must be a non-empty string array')
  for (const capability of item.capabilities ?? []) {
    if (!context.activeCaps.has(capability)) pushIssue(issues, 'error', check, 'unknown or retired capability ' + capability)
  }
  for (const xItem of item.x_items ?? []) {
    const obligation = context.byId.get(xItem)
    if (!obligation || obligation.kind !== 'x') pushIssue(issues, 'error', check, 'unknown execution entry ' + xItem)
  }

  for (const error of validateTargetExclusions(item)) pushIssue(issues, 'error', check, error)
  const axes = item.applicability ?? {}
  if (typeof axes !== 'object' || Array.isArray(axes)) {
    pushIssue(issues, 'error', check, 'applicability must be an object')
  } else {
    const emptyAllowed = new Set(['governance', 'engineering', 'artifact'])
    for (const [axisName, axisValues] of Object.entries(axes)) {
      if (axisName === 'exclusions') continue
      if (!Object.hasOwn(context.model.axes, axisName)) pushIssue(issues, 'error', check, 'unknown applicability axis ' + axisName)
      else if (!isStringArray(axisValues)) pushIssue(issues, 'error', check, 'applicability.' + axisName + ' must be a string array')
      else for (const value of axisValues) {
        if (!context.model.axes[axisName].includes(value)) pushIssue(issues, 'error', check, 'applicability.' + axisName + ' has an unknown value ' + value)
      }
    }
    const platforms = axes.platforms ?? []
    const modes = axes.modes ?? []
    if (!emptyAllowed.has(item.group)) {
      if (platforms.length === 0) pushIssue(issues, 'error', check, 'applicability.platforms must not be empty for group ' + item.group)
      if (modes.length === 0) pushIssue(issues, 'error', check, 'applicability.modes must not be empty for group ' + item.group)
    }
    const scope = item.evidence?.scope
    if (scope === 'per-platform' && platforms.length !== 1) pushIssue(issues, 'error', check, 'per-platform evidence requires exactly one platform')
    if (scope === 'per-host' && (axes.hosts ?? []).length !== 1) pushIssue(issues, 'error', check, 'per-host evidence requires exactly one host')
    if (scope === 'per-artifact' && (axes.artifacts ?? []).length !== 1) pushIssue(issues, 'error', check, 'per-artifact evidence requires exactly one artifact')
    if (scope === 'per-mode' && modes.length !== 1) pushIssue(issues, 'error', check, 'per-mode evidence requires exactly one mode')
  }

  const evidence = item.evidence ?? {}
  if (!(context.model.axes.levels ?? []).includes(evidence.level)) pushIssue(issues, 'error', check, 'invalid evidence level')
  if (!(context.model.axes.scopes ?? []).includes(evidence.scope)) pushIssue(issues, 'error', check, 'invalid evidence scope')
  if (evidence.target_status !== 'pending') pushIssue(issues, 'error', check, 'Stage 5F design evidence must declare target_status "pending" (no runtime or support claim)')
  if (evidence.inherited !== undefined && evidence.inherited !== null && !(context.model.axes.evidenceStatuses ?? []).includes(evidence.inherited)) pushIssue(issues, 'error', check, 'invalid inherited evidence status')
  const retained = (item.invariants ?? []).filter(ref => context.byId.get(ref)?.disposition === 'retain')
  const domainAc = (item.requirements ?? []).filter(ref => /^AC-(LOCAL|REMOTE)-/u.test(ref))
  const engineering = (item.invariants ?? []).filter(ref => context.byId.get(ref)?.kind === 'eng')
  if (domainAc.length && !item.contracts?.some(key => key.startsWith('contract-'))) {
    pushIssue(issues, 'error', check, domainAc.join(',') + ' requires an AS-IS contract')
  }
  const needsExpansion = retained.length + domainAc.length + engineering.length > 0
  if (needsExpansion && (evidence.inherited === undefined || evidence.inherited === null)) pushIssue(issues, 'error', check, 'RETAIN invariant, domain acceptance criterion or engineering invariant cases must record the inherited AS-IS evidence status')
  if (!needsExpansion && evidence.inherited !== undefined && evidence.inherited !== null) pushIssue(issues, 'error', check, 'AMEND/REPLACE or new-behavior cases must not inherit AS-IS evidence')
  checkPathsExist(issues, check, evidence.implementation ?? [], 'evidence.implementation', { optional: true })
  checkPathsExist(issues, check, evidence.tests ?? [], 'evidence.tests', { optional: true })
  for (const [field] of [['planned_implementation'], ['planned_tests']]) {
    if (item.evidence?.[field] !== undefined && !isStringArray(item.evidence[field])) pushIssue(issues, 'error', check, 'evidence.' + field + ' must be a string array')
  }
  if (needsExpansion) {
    if (!isStringArray(evidence.implementation) || evidence.implementation.length === 0) pushIssue(issues, 'error', check, 'expansion case must name an existing implementation entry')
    if (!isStringArray(evidence.tests) || evidence.tests.length === 0) pushIssue(issues, 'error', check, 'expansion case must name an existing test entry')
    if (!isStringArray(item.applicability?.platforms) || item.applicability.platforms.length === 0) pushIssue(issues, 'error', check, 'expansion case must declare a platform scope')
  }
  if (evidence.notes !== undefined && !isStringArray(evidence.notes)) pushIssue(issues, 'error', check, 'evidence.notes must be a string array')
  if (!isStringArray(evidence.requirements)) pushIssue(issues, 'error', check, 'evidence.requirements must be a string array')
  else {
    const allowed = new Set(context.model.axes.evidenceClasses ?? [])
    for (const value of evidence.requirements) if (!allowed.has(value)) pushIssue(issues, 'error', check, 'unknown evidence class ' + value)
    const mandatory = context.model.evidenceContract?.mandatoryByLevel?.[evidence.level] ?? []
    for (const required of mandatory) {
      if (!evidence.requirements.includes(required)) pushIssue(issues, 'error', check, 'level ' + evidence.level + ' requires evidence class ' + required)
    }
  }

  const verification = item.verification ?? {}
  if (!isStringArray(verification.preconditions) || verification.preconditions.length === 0) pushIssue(issues, 'error', check, 'verification.preconditions must be a non-empty string array')
  if (!Array.isArray(verification.assertions) || verification.assertions.length === 0) pushIssue(issues, 'error', check, 'verification.assertions must be a non-empty array')
  else for (const assertion of verification.assertions) {
    if (!(context.model.axes.assertionKinds ?? []).includes(assertion?.kind)) pushIssue(issues, 'error', check, 'assertion with unknown kind: ' + JSON.stringify(assertion?.kind))
    if (typeof assertion?.expect !== 'string' || assertion.expect.trim() === '') pushIssue(issues, 'error', check, 'assertion without an expected outcome')
    if (assertion?.kind === 'deny' && (typeof assertion.effect !== 'string' || assertion.effect.trim() === '')) pushIssue(issues, 'error', check, 'deny assertion must state the observable absence in "effect"')
    if (assertion?.kind === 'deny' && isStringArray(evidence.requirements) && !evidence.requirements.includes('negative-path')) pushIssue(issues, 'error', check, 'deny assertion requires the negative-path evidence class')
  }
  if (!(context.model.axes.stages ?? []).includes(verification.implementation_stage)) pushIssue(issues, 'error', check, 'invalid implementation stage')
  if (verification.implementation_stage === '5f' && evidence.level !== 'static') pushIssue(issues, 'error', check, 'stage 5f is only valid for static design cases')
  if (evidence.level === 'static' && verification.implementation_stage !== '5f') pushIssue(issues, 'error', check, 'static cases must declare implementation_stage 5f')
  if (['live', 'e2e', 'packed', 'ci'].includes(evidence.level) && verification.implementation_stage === '5f') pushIssue(issues, 'error', check, 'runtime case cannot be scheduled as a 5F static check')

  for (const target of item.targets ?? []) {
    if (typeof target !== 'string' || !new RegExp(context.model.targetIdPattern, 'u').test(target)) pushIssue(issues, 'error', check, 'invalid certification target id ' + JSON.stringify(target))
    else if (context.targets && !context.targets.has(target)) pushIssue(issues, 'error', check, 'unknown certification target ' + target)
    else if (!context.targets) pushIssue(issues, 'error', check, 'certification targets are referenced but certification.json is missing')
  }
  return item
}

function validateCertification(issues, model, certification, cases, shard) {
  if (!certification || certification.__missing) {
    pushIssue(issues, 'error', 'certification', 'missing certification.json')
    return undefined
  }
  const targets = certification.targets
  if (!Array.isArray(targets)) {
    pushIssue(issues, 'error', 'certification', 'targets must be an array')
    return new Set()
  }
  const ids = new Set()
  const axes = [['hosts', 'host'], ['platforms', 'platform'], ['versions', 'dshVersion'], ['artifacts', 'artifact']]
  for (const target of targets) {
    if (typeof target?.id !== 'string' || !new RegExp(model.targetIdPattern, 'u').test(target.id)) pushIssue(issues, 'error', 'certification', 'invalid target id ' + JSON.stringify(target?.id))
    else if (ids.has(target.id)) pushIssue(issues, 'error', 'certification', 'duplicate target ' + target.id)
    else ids.add(target.id)
    for (const [axis, field] of axes) {
      if (!(model.axes[axis] ?? []).includes(target?.[field])) pushIssue(issues, 'error', 'certification', (target?.id ?? '?') + ': invalid ' + field + ' ' + JSON.stringify(target?.[field]))
    }
    if (!isStringArray(target?.backends) || target.backends.length === 0 || target.backends.some(backend => !(model.axes.backends ?? []).includes(backend))) pushIssue(issues, 'error', 'certification', (target?.id ?? '?') + ': invalid backends')
    if (!isStringArray(target?.modes) || !target.modes.length || target.modes.some(mode => !(model.axes.modes ?? []).includes(mode))) pushIssue(issues, 'error', 'certification', (target.id ?? '?') + ': invalid modes')
  }
  const referenced = new Set()
  for (const item of cases) {
    for (const id of item.targets ?? []) {
      const target = targets.find(entry => entry.id === id)
      if (!target) continue // validateCase reports unknown IDs.
      const scope = item.applicability ?? {}
      const mismatch = axes.find(([axis, field]) => !isStringArray(scope[axis]) || !scope[axis].includes(target[field]))
      if (mismatch || !isStringArray(target.modes) || !target.modes.some(mode => scope.modes?.includes(mode))) {
        pushIssue(issues, 'error', 'certification', item.id + ': ' + id + ' outside applicability.' + (mismatch?.[0] ?? 'modes'))
        continue
      }
      referenced.add(id)
    }
  }
  // A shard run only loads its own cases; target coverage is a full-registry invariant.
  if (!shard) {
    for (const target of targets) {
      if (target?.id && !referenced.has(target.id)) pushIssue(issues, 'error', 'certification', 'target ' + target.id + ' is not covered by any case')
    }
  }
  return ids
}

/** Validate Stage 6 identity, migration, matrix and evidence without certifying runtime behavior. */
export function validateStage6({ root = REPO_ROOT, stage, model, obligations, certification, cases } = {}) {
  const issues = []
  stage ??= readJson(root, 'scripts/acceptance/stage-6.json')
  model ??= readJson(root, 'scripts/acceptance/model.json')
  obligations ??= readJson(root, 'scripts/acceptance/obligations.json')
  certification ??= readJson(root, 'scripts/acceptance/certification.json')
  cases ??= loadRegistry(root).cases
  if (stage?.schema !== 1 || stage.stage !== '6-0') pushIssue(issues, 'error', 'stage-6', 'missing Stage 6 identity')
  else {
    if (stage.stagePlan === null || typeof stage.stagePlan !== 'object' || Array.isArray(stage.stagePlan)) pushIssue(issues, 'error', 'stage-6', 'missing stagePlan')
    const expected = { entryHead: 'd7f94f2740ce29b075cd5be1dcaafa8759240038', signedDesign: 'eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e', close: '161b25b807f4b42828135dbbdf27345b225312b8', frozenTarget: 'b8b6cc95108d5e6431540e040065c4886e457d2d', dshBaseline: '0.2.2-rc.5' }
    for (const [key, value] of Object.entries(expected)) if (stage.baseline?.[key] !== value || model.baseline?.[key] !== value) pushIssue(issues, 'error', 'stage-6', 'baseline drift: ' + key)
    const frozen = { cases: 287, obligations: 228, certificationTargets: 19, targetContracts: 15 }
    for (const [key, value] of Object.entries(frozen)) if (stage.frozenDenominators?.[key] !== value) pushIssue(issues, 'error', 'stage-6', 'denominator drift: ' + key)
    if (cases.length !== 287) pushIssue(issues, 'error', 'stage-6', 'case denominator changed: ' + cases.length)
    if (obligations.obligations?.length !== 228) pushIssue(issues, 'error', 'stage-6', 'obligation denominator changed')
    if (certification.targets?.length !== 19) pushIssue(issues, 'error', 'stage-6', 'CT target denominator changed')
    if (model.frozenDenominators?.targets !== 15) pushIssue(issues, 'error', 'stage-6', 'TGT contract denominator changed')
    if (stage.evidence?.outputStatus !== 'NOT_RUN' || stage.matrix?.outputStatus !== 'NOT_RUN' || stage.evidence?.fixturesAreCertification !== false) pushIssue(issues, 'error', 'stage-6', 'Stage 6 must remain NOT_RUN and non-certifying')
  }
  try {
    const migration = JSON.parse(readFileSync(join(root, 'scripts/acceptance/entry-migration.json'), 'utf8'))
    for (const error of validateMigration({ root, migration }).errors) pushIssue(issues, 'error', 'migration', error)
    for (const error of validateStageExit({ root, migration, stagePlan: stage?.stagePlan ?? null }).errors) pushIssue(issues, 'error', 'stage-exit', error)
  } catch (error) { pushIssue(issues, 'error', 'migration', error.message) }
  try {
    const matrix = expandMatrix({ root, model, certification, cases, stage })
    for (const error of matrix.errors) pushIssue(issues, 'error', 'matrix', error)
  } catch (error) { pushIssue(issues, 'error', 'matrix', error.message) }
  try {
    for (const error of checkEvidence({ root }).errors) pushIssue(issues, 'error', 'evidence', (error.runId ?? '') + ': ' + error.message)
  } catch (error) { pushIssue(issues, 'error', 'evidence', error.message) }
  return issues
}

/** Validate one loaded registry. Returns errors, warnings and coverage. */
export function validateAcceptance({ model, obligations, cases, certification, shard, root = REPO_ROOT, stage6 = false }) {
  const issues = []
  const base = validateModelAndObligations(issues, model, obligations)
  validateFrozenProjection(issues, obligations, root)
  if (!shard && stage6) issues.push(...validateStage6({ root, model, obligations, certification, cases }))
  if (!base) return { errors: issues.filter(item => item.level === 'error'), warnings: issues.filter(item => item.level === 'warning'), coverage: new Map() }
  const targets = validateCertification(issues, model, certification, cases, shard)
  const seen = new Map()
  for (const item of cases) {
    const validated = validateCase(issues, item, { ...base, model, targets })
    if (!validated) continue
    if (seen.has(validated.id)) pushIssue(issues, 'error', 'cases', 'duplicate case id: ' + validated.id)
    seen.set(validated.id, validated)
  }
  const coverage = new Map()
  for (const obligation of obligations.obligations) coverage.set(obligation.id, [])
  for (const item of cases) {
    if (typeof item.id !== 'string') continue
    for (const ref of caseRefs(item)) if (coverage.has(ref)) coverage.get(ref).push(item)
  }
  const activeShard = shard ?? undefined
  for (const [id, covering] of coverage) {
    const obligation = base.byId.get(id)
    if (!obligation) continue
    if (activeShard && obligation.owner !== activeShard) continue
    if (covering.length === 0) {
      pushIssue(issues, 'error', 'coverage', id + ' (' + obligation.owner + ') has no acceptance case')
      continue
    }
    if (!covering.some(item => item.shard === obligation.owner)) pushIssue(issues, 'error', 'coverage', id + ' is covered, but not by its owner shard ' + obligation.owner)
    const needsExpansion = obligation.kind === 'eng' || (obligation.kind === 'inv' && obligation.disposition === 'retain') || (obligation.kind === 'req' && /^AC-(LOCAL|REMOTE)-/u.test(obligation.id))
    if (needsExpansion) {
      const expanded = covering.some(item => {
        const evidence = item.evidence ?? {}
        return isStringArray(evidence.implementation) && evidence.implementation.length > 0 &&
          isStringArray(evidence.tests) && evidence.tests.length > 0 &&
          evidence.inherited !== undefined && evidence.inherited !== null &&
          isStringArray(item.applicability?.platforms) && item.applicability.platforms.length > 0
      })
      if (!expanded) pushIssue(issues, 'error', 'expansion', id + ' requires a RETAIN / domain-AC / engineering expansion case with implementation, test, inherited evidence and platform scope')
    }
  }
  if (typeof activeShard === 'string' && !Object.hasOwn(model.shards, activeShard)) pushIssue(issues, 'error', 'shards', 'unknown shard filter ' + activeShard)
  return {
    errors: issues.filter(item => item.level === 'error'),
    warnings: issues.filter(item => item.level === 'warning'),
    coverage,
    byId: base.byId,
  }
}

function dispositionOf(obligation) {
  if (obligation.kind === 'inv') return obligation.disposition.toUpperCase()
  if (obligation.kind === 'req') return obligation.reqKind.toUpperCase()
  if (obligation.kind === 'vor') return obligation.blocking.toUpperCase()
  if (obligation.kind === 'x') return 'ENTRY'
  if (obligation.kind === 'delta') return 'DELTA'
  return 'ENG'
}

const KIND_ORDER = ['delta', 'inv', 'eng', 'x', 'vor', 'req']
const KIND_RANK = new Map(KIND_ORDER.map((kind, index) => [kind, index]))

/** Render one trace projection (markdown table) for the requested obligation kinds. */
export function renderTrace({ obligations, coverage }, kinds) {
  const rows = obligations.obligations
    .filter(obligation => kinds.includes(obligation.kind))
    .sort((left, right) => (KIND_RANK.get(left.kind) - KIND_RANK.get(right.kind)) || left.id.localeCompare(right.id))
  const lines = [
    '| ID | 处置 / 级别 | 工作包 | 验收用例 |',
    '| --- | --- | --- | --- |',
  ]
  for (const obligation of rows) {
    const cases = unique((coverage.get(obligation.id) ?? []).map(item => item.id)).sort()
    lines.push('| ' + obligation.id + ' | ' + dispositionOf(obligation) + ' | ' + obligation.owner + ' | ' + (cases.length === 0 ? '**MISSING**' : cases.join(',')) + ' |')
  }
  return lines.join('\n')
}

function replaceBlock(document, block) {
  const start = document.indexOf(TRACE_START)
  const end = document.indexOf(TRACE_END)
  if (start === -1 || end === -1 || end < start) return undefined
  return document.slice(0, start + TRACE_START.length) + '\n\n' + block + '\n\n' + document.slice(end)
}

/** Verify that stored trace projections match the registry. */
export function checkTraceFreshness(issues, registry, root = REPO_ROOT) {
  for (const doc of TRACE_DOCS) {
    const file = join(root, doc.path)
    if (!existsSync(file)) {
      pushIssue(issues, 'error', 'trace', 'missing trace projection ' + doc.path)
      continue
    }
    const document = readFileSync(file, 'utf8')
    const expected = renderTrace(registry, doc.kinds)
    const actual = replaceBlock(document, expected)
    if (actual === undefined) pushIssue(issues, 'error', 'trace', doc.path + ' is missing the ACCEPTANCE-TRACE markers')
    else if (actual !== document) pushIssue(issues, 'error', 'trace', doc.path + ' is stale; run node scripts/check-acceptance.mjs --write-trace')
  }
}

function main() {
  const args = process.argv.slice(2).filter(arg => arg !== '--')
  if (args.includes('--help')) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0])
    return
  }
  const shardIndex = args.indexOf('--shard')
  const shard = shardIndex === -1 ? undefined : args[shardIndex + 1]
  if (shardIndex !== -1 && shard === undefined) {
    console.error('[acceptance] --shard requires a work package id')
    process.exit(2)
  }
  const projecting = args.includes('--render-trace') || args.includes('--write-trace')
  if (projecting && shardIndex !== -1) {
    console.error('[acceptance] trace projections require the full registry without --shard')
    process.exitCode = 2
    return
  }
  const registry = loadRegistry(REPO_ROOT, { shard })
  const result = validateAcceptance({
    model: registry.model,
    obligations: registry.obligations,
    cases: registry.cases,
    certification: registry.certification,
    shard,
    stage6: true,
  })
  if (projecting && result.errors.length) {
    for (const error of result.errors) console.error('[acceptance] error: ' + error.check + ': ' + error.message)
    process.exitCode = 1
    return
  }
  if (args.includes('--render-trace')) {
    for (const doc of TRACE_DOCS) console.log(renderTrace({ obligations: registry.obligations, coverage: result.coverage }, doc.kinds) + '\n')
    return
  }
  if (args.includes('--write-trace')) {
    for (const doc of TRACE_DOCS) {
      const file = join(REPO_ROOT, doc.path)
      if (!existsSync(file)) {
        console.error('[acceptance] cannot write trace projection; missing doc ' + doc.path)
        process.exitCode = 1
        continue
      }
      const document = readFileSync(file, 'utf8')
      const next = replaceBlock(document, renderTrace({ obligations: registry.obligations, coverage: result.coverage }, doc.kinds))
      if (next === undefined) {
        console.error('[acceptance] ' + doc.path + ' is missing the ACCEPTANCE-TRACE markers')
        process.exitCode = 1
        continue
      }
      if (next !== document) writeFileSync(file, next)
      console.log('[acceptance] wrote ' + doc.path)
    }
    return
  }
  const traceIssues = []
  // A shard run validates one work package before all projections can exist.
  if (!shard && !result.errors.length) checkTraceFreshness(traceIssues, { obligations: registry.obligations, coverage: result.coverage }, REPO_ROOT)
  const all = [...result.errors, ...traceIssues]
  if (args.includes('--json')) {
    console.log(JSON.stringify({ errors: all, warnings: result.warnings, cases: registry.cases.length, obligations: registry.obligations?.obligations?.length ?? 0 }, null, 2))
  } else {
    const kinds = new Map()
    for (const obligation of registry.obligations?.obligations ?? []) kinds.set(obligation.kind, (kinds.get(obligation.kind) ?? 0) + 1)
    const covered = [...result.coverage.values()].filter(items => items.length > 0).length
    console.log('[acceptance] shards=' + Object.keys(registry.model.shards ?? {}).length + ' cases=' + registry.cases.length + ' obligations=' + (registry.obligations?.obligations?.length ?? 0) + ' covered=' + covered)
    console.log('[acceptance] deltas=' + (kinds.get('delta') ?? 0) + ' invariants=' + (kinds.get('inv') ?? 0) + ' requirements=' + (kinds.get('req') ?? 0) + ' engineering=' + (kinds.get('eng') ?? 0) + ' vor=' + (kinds.get('vor') ?? 0) + ' x=' + (kinds.get('x') ?? 0))
    for (const warning of result.warnings) console.warn('[acceptance] warning: ' + warning.check + ': ' + warning.message)
    for (const error of all) console.error('[acceptance] error: ' + error.check + ': ' + error.message)
  }
  if (all.length > 0) process.exitCode = 1
  else if (!args.includes('--json') && !args.includes('--render-trace')) console.log('[acceptance] OK')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
