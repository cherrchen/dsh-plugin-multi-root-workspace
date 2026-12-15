import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

export const EVIDENCE_SCHEMA = 1
export const DEFAULT_RUNS = '.engineering/acceptance/runs'
export const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024
export const MAX_INDEX_BYTES = 16 * 1024 * 1024
const SHA = /^[0-9a-f]{40}$/u
const DIGEST = /^[0-9a-f]{64}$/u
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const STAGES = ['5f', 'stage-6', 'ci', 'release']
const AXES = ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']

export const sha256 = value => createHash('sha256').update(value).digest('hex')
const fail = message => { throw new Error(message) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.trim() !== ''
const strings = value => Array.isArray(value) && value.length > 0 && value.every(text)
const unique = values => new Set(values).size === values.length
const stable = value => Array.isArray(value) ? '[' + value.map(stable).join(',') + ']' : JSON.stringify(value)

export function readBounded(path, maxBytes = MAX_EVIDENCE_BYTES) {
  const fd = openSync(path, 'r')
  try {
    const size = statSync(path).size
    if (size > maxBytes) fail('evidence exceeds bounded read limit: ' + path)
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const count = readSync(fd, buffer, offset, size - offset, offset)
      if (count === 0) fail('evidence changed while reading: ' + path)
      offset += count
    }
    return buffer.toString('utf8')
  } finally { closeSync(fd) }
}

function repoPath(root, value) {
  if (!text(value) || isAbsolute(value)) fail('evidence path must be repository-relative')
  const path = resolve(root, value)
  if (path !== resolve(root) && !path.startsWith(resolve(root) + sep)) fail('evidence path escapes repository')
  return path
}

function loadCertification(root) {
  let certification
  try {
    certification = JSON.parse(readFileSync(join(root, 'scripts/acceptance/certification.json'), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') fail('missing certification.json')
    throw error
  }
  if (!object(certification) || !Array.isArray(certification.targets)) fail('invalid certification targets')
  const targets = new Map()
  for (const target of certification.targets) {
    if (!object(target) || !text(target.id) || targets.has(target.id)) fail('invalid certification target identity')
    targets.set(target.id, target)
  }
  return targets
}

function loadModelAndCases(root) {
  const model = JSON.parse(readFileSync(join(root, 'scripts/acceptance/model.json'), 'utf8'))
  const caseById = new Map()
  for (const shard of Object.values(model.shards ?? {})) {
    for (const item of JSON.parse(readFileSync(join(root, 'scripts/acceptance/cases', shard.caseFile), 'utf8'))) caseById.set(item.id, item)
  }
  return { model, caseById }
}

export function readEvidenceRegistry(root = process.cwd()) {
  const file = join(root, '.engineering/acceptance/index.json')
  if (!existsSync(file)) return { file, runs: [] }
  const parsed = JSON.parse(readBounded(file, MAX_INDEX_BYTES))
  if (parsed.schema !== EVIDENCE_SCHEMA || !Array.isArray(parsed.runs)) fail('invalid evidence index')
  return { file, runs: parsed.runs }
}

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp')
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) rmSync(temp)
  }
}

function canonicalAxes(axes) {
  const canonical = {}
  for (const axis of AXES) {
    const values = Array.isArray(axes?.[axis]) ? axes[axis].filter(value => typeof value === 'string') : []
    canonical[axis] = [...values].sort()
  }
  return canonical
}

function combinationKey(run) {
  return stable([run?.caseId ?? null, run?.targetId ?? null, run?.testedCommit ?? null, canonicalAxes(run?.axes)])
}

function assertionResultOf(run) {
  const assertions = Array.isArray(run?.assertionObjects) ? run.assertionObjects : []
  return assertions.some(assertion => assertion?.result === 'fail') ? 'fail' : 'pass'
}

function validateRun(run, registry, model, certification, caseById, root, { checkNewRunId = false } = {}) {
  if (!object(run) || run.schema !== EVIDENCE_SCHEMA) fail('run schema must be 1')
  for (const key of ['caseId', 'spec', 'testedCommit', 'runId', 'retryOf', 'targetId', 'stage', 'time', 'entry', 'axes', 'assertions', 'observation', 'negativePathAbsence', 'evidencePath', 'evidenceSha256', 'reproduction', 'review']) {
    if (!Object.hasOwn(run, key)) fail('missing field ' + key)
  }
  const item = caseById.get(run.caseId)
  if (!item) fail('unknown caseId ' + run.caseId)
  if (!text(run.spec) || run.spec !== item.id + ': ' + item.title) fail('spec must exactly match case id and title')
  if (!SHA.test(run.testedCommit)) fail('testedCommit must be a full lowercase commit SHA')
  if (!ID.test(run.runId)) fail('runId must be a UUID v4')
  if (checkNewRunId && registry.runs.some(other => other.runId === run.runId)) fail('immutable runId already exists: ' + run.runId)
  if (run.retryOf === run.runId) fail('retryOf cannot reference itself')
  if (run.retryOf !== null && !ID.test(run.retryOf)) fail('retryOf must be null or a UUID v4')
  let prior
  if (run.retryOf !== null) {
    prior = registry.runs.find(other => other.runId === run.retryOf)
    if (!prior) fail('retryOf must reference an existing retained run')
    if (prior.caseId !== run.caseId || prior.testedCommit !== run.testedCommit) fail('retry must retain case and tested commit identity')
    if (prior.review?.status === 'accepted') fail('accepted run cannot be retried')
  }
  if (!STAGES.includes(run.stage)) fail('invalid stage')
  if (typeof run.time !== 'string' || !Number.isFinite(Date.parse(run.time))) fail('time must be a recorded ISO timestamp')
  if (!text(run.entry)) fail('entry must identify the executed entry')
  if (run.stage === '5f') fail('5F design records are not runtime evidence')
  if (!object(run.axes) || Object.keys(run.axes).some(key => !AXES.includes(key))) fail('unknown actual axis')
  for (const [axis, values] of Object.entries(run.axes)) {
    if (!strings(values) || !unique(values) || values.some(value => !(model.axes[axis] ?? []).includes(value))) fail('invalid actual axis ' + axis)
    if (axis === 'architectures' && values.some(value => !model.axes.architectures?.includes(value))) fail('invalid architecture axis')
  }
  for (const axis of ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']) {
    if (!run.axes[axis]) fail('missing actual axis ' + axis)
  }
  for (const axis of ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']) {
    if (item.applicability?.[axis] !== undefined && (!run.axes[axis] || run.axes[axis].some(value => !item.applicability[axis].includes(value)))) fail('record crosses case applicability.' + axis)
  }
  if (!text(run.targetId) || !/^CT-/u.test(run.targetId)) fail('targetId must name a certification target')
  const target = certification.get(run.targetId)
  if (!target) fail('unknown targetId ' + run.targetId)
  for (const [axis, expected] of [['hosts', target.host], ['platforms', target.platform], ['versions', target.dshVersion], ['artifacts', target.artifact]]) {
    if (run.axes[axis].length !== 1 || run.axes[axis][0] !== expected) fail(`axes.${axis} must exactly match target ${target.id} (${expected})`)
  }
  if (!run.axes.modes.every(value => (target.modes ?? []).includes(value))) fail(`axes.modes must be a subset of target ${target.id}`)
  if (!run.axes.backends.every(value => (target.backends ?? []).includes(value))) fail(`axes.backends must be a subset of target ${target.id}`)
  if (Array.isArray(item.targets) && !item.targets.includes(run.targetId)) fail(`targetId ${run.targetId} is not declared by case ${run.caseId}`)
  if (prior !== undefined && (prior.targetId !== run.targetId || combinationKey(prior) !== combinationKey(run))) fail('retry must retain exact target and axes combination')
  if (!strings(run.assertions) || !unique(run.assertions)) fail('assertions must be unique expected/actual strings')
  if (!Array.isArray(run.assertionObjects) || run.assertionObjects.length !== (item.verification?.assertions ?? []).length) fail('assertionObjects must cover every assertion')
  for (const [index, assertion] of (item.verification?.assertions ?? []).entries()) {
    const actual = run.assertionObjects[index]
    if (!object(actual) || actual.expected !== assertion.expect || !text(actual.actual) || !['pass', 'fail'].includes(actual.result)) fail('missing expected/actual assertion record')
    if (actual.result === 'fail' && run.review?.status === 'accepted') fail('accepted evidence cannot contain failed assertions')
    if (!run.assertions.includes('EXPECTED: ' + assertion.expect + ' => ACTUAL: ' + actual.actual)) fail('assertion summary mismatch')
  }
  if (!text(run.observation)) fail('independent observation is required')
  if (!text(run.negativePathAbsence)) fail('negative-path absence is required')
  if (!text(run.reproduction)) fail('reproduction is required')
  if (!text(run.evidencePath) || !DIGEST.test(run.evidenceSha256)) fail('evidence path and sha256 are required')
  const path = repoPath(root, run.evidencePath)
  if (!path.startsWith(resolve(root, DEFAULT_RUNS) + sep)) fail('evidence must be inside ' + DEFAULT_RUNS)
  if (!existsSync(path) || !statSync(path).isFile()) fail('missing evidence file')
  const actual = sha256(readBounded(path))
  if (actual !== run.evidenceSha256) fail('evidence sha256 mismatch')
  const envelopePath = repoPath(root, run.envelopePath)
  if (!envelopePath.startsWith(resolve(root, DEFAULT_RUNS) + sep)) fail('evidence envelope must be inside ' + DEFAULT_RUNS)
  if (!existsSync(envelopePath) || sha256(readBounded(envelopePath)) !== run.envelopeSha256) fail('missing or mismatched evidence envelope')
  const evidence = JSON.parse(readBounded(envelopePath))
  if (evidence.schema !== EVIDENCE_SCHEMA || evidence.runId !== run.runId || evidence.caseId !== run.caseId || evidence.testedCommit !== run.testedCommit) fail('evidence identity mismatch')
  if (evidence.fixture === true) fail('fixtures never count as certification evidence')
  const lines = readBounded(path).trimEnd().split('\n')
  if (lines.length < 3) fail('static/forged evidence: runtime transcript is empty')
  const entries = lines.map(line => JSON.parse(line))
  if (evidence.sha256 !== sha256(lines.join('\n')) || evidence.sha256 !== sha256(readBounded(path).trimEnd())) fail('evidence envelope digest mismatch')
  for (const event of entries) {
    if (!object(event) || event.runId !== run.runId || event.caseId !== run.caseId || event.testedCommit !== run.testedCommit) fail('evidence event identity mismatch')
    if (event.fixture === true) fail('fixtures never count as certification evidence')
    if (!text(event.observer) || event.observer === run.entry || event.observer === 'self' || event.observer === 'fixture') fail('observation must be independent')
    if (!text(event.time) || !text(event.output)) fail('runtime event requires observer, time and output')
  }
  const deny = (item.verification?.assertions ?? []).filter(assertion => assertion.kind === 'deny')
  for (const assertion of deny) {
    if (!entries.some(event => event.kind === 'deny' && event.expect === assertion.expect && event.effect === assertion.effect && event.zeroSideEffect === true)) fail('deny record lacks zero-side-effect absence for: ' + assertion.expect)
  }
  const review = run.review
  if (!object(review) || !['pending', 'accepted', 'rejected'].includes(review.status)) fail('invalid review')
  if (review.status === 'accepted' && (!text(review.reviewer) || review.reviewer === run.entry || !text(review.time))) fail('accepted review requires independent reviewer and time')
}

export function recordEvidence({ root = process.cwd(), input }) {
  root = resolve(root)
  const run = structuredClone(input)
  if (run.__root) fail('__root is not record input')
  run.__root = root
  if (input.axes && run.axes) run.axes = structuredClone(input.axes)
  const registry = readEvidenceRegistry(root)
  const { model, caseById } = loadModelAndCases(root)
  const certification = loadCertification(root)
  validateRun(run, registry, model, certification, caseById, root, { checkNewRunId: true })
  if (run.review.status === 'accepted') {
    const key = combinationKey(run)
    const conflict = registry.runs.find(other => other.review?.status === 'accepted' && combinationKey(other) === key)
    if (conflict) fail('duplicate accepted run for combination (existing ' + conflict.runId + ')')
  }
  const runFile = join(root, DEFAULT_RUNS, run.runId + '-run.json')
  if (existsSync(runFile)) fail('immutable runId already exists: ' + run.runId)
  atomicJson(runFile, run)
  const { __root, ...portable } = run
  const next = { schema: EVIDENCE_SCHEMA, runs: [...registry.runs, portable] }
  atomicJson(registry.file, next)
  return portable
}

export function checkEvidence({ root = process.cwd() } = {}) {
  root = resolve(root)
  const registry = readEvidenceRegistry(root)
  const { model, caseById } = loadModelAndCases(root)
  const certification = loadCertification(root)
  const errors = []
  const runs = []
  for (const run of registry.runs) {
    const local = { ...structuredClone(run), __root: root }
    try { validateRun(local, registry, model, certification, caseById, root); runs.push(run) } catch (error) { errors.push({ runId: run.runId, message: error.message }) }
  }
  const acceptedKeys = new Map()
  for (const run of runs) {
    if (run.review?.status !== 'accepted') continue
    const key = combinationKey(run)
    const existing = acceptedKeys.get(key)
    if (existing !== undefined) errors.push({ runId: run.runId, message: 'duplicate accepted run for combination (conflicts with ' + existing + ')' })
    else acceptedKeys.set(key, run.runId)
  }
  for (const run of runs) {
    const runPath = join(root, DEFAULT_RUNS, run.runId + '-run.json')
    if (!existsSync(runPath)) errors.push({ runId: run.runId, message: 'missing append-only run file' })
    else {
      const stored = JSON.parse(readBounded(runPath, MAX_INDEX_BYTES))
      const { __root, ...portable } = stored
      if (stable(portable) !== stable(run)) errors.push({ runId: run.runId, message: 'index and immutable run file differ' })
    }
  }
  return { errors, summary: summarizeEvidence(registry.runs, caseById) }
}

export function summarizeEvidence(runs, caseById) {
  const ids = caseById instanceof Map ? [...caseById.keys()] : []
  const accepted = runs.filter(run => run.review?.status === 'accepted')
  const failedAssertions = runs.reduce((count, run) => count + (Array.isArray(run.assertionObjects) ? run.assertionObjects.filter(assertion => assertion?.result === 'fail').length : 0), 0)
  const groups = new Map()
  for (const run of runs) {
    const key = combinationKey(run)
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, caseId: run.caseId ?? null, targetId: run.targetId ?? null, testedCommit: run.testedCommit ?? null, axes: canonicalAxes(run.axes), runs: [] }
      groups.set(key, group)
    }
    group.runs.push(run)
  }
  const combinations = [...groups.values()]
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(group => {
      const ordered = [...group.runs].sort((left, right) => {
        const leftTime = typeof left.time === 'string' ? left.time : ''
        const rightTime = typeof right.time === 'string' ? right.time : ''
        if (leftTime !== rightTime) return leftTime.localeCompare(rightTime)
        return String(left.runId ?? '').localeCompare(String(right.runId ?? ''))
      })
      const history = ordered.map(run => ({
        runId: run.runId ?? null,
        retryOf: run.retryOf ?? null,
        reviewStatus: run.review?.status ?? 'rejected',
        assertionResult: assertionResultOf(run),
      }))
      const latest = history.at(-1)
      const status = history.some(entry => entry.reviewStatus === 'accepted')
        ? 'accepted'
        : latest?.reviewStatus === 'pending' ? 'pending' : 'rejected'
      return { key: group.key, caseId: group.caseId, targetId: group.targetId, testedCommit: group.testedCommit, axes: group.axes, history, status }
    })
  const acceptedCombinations = combinations.filter(combination => combination.status === 'accepted').map(combination => combination.key)
  const acceptedCaseIds = new Set(accepted.map(run => run.caseId))
  return {
    schema: EVIDENCE_SCHEMA,
    status: 'NOT_RUN',
    certification: false,
    total: runs.length,
    accepted: accepted.length,
    pendingReview: runs.filter(run => run.review?.status === 'pending').length,
    rejected: runs.filter(run => run.review?.status === 'rejected').length,
    failedAssertions,
    cases: ids.length,
    acceptedCases: acceptedCaseIds.size,
    coveredCases: acceptedCaseIds.size,
    missingCases: ids.filter(id => !acceptedCaseIds.has(id)),
    acceptedCombinations,
    acceptedCombinationCount: acceptedCombinations.length,
    coveredCombinations: acceptedCombinations.length,
    combinations,
  }
}

export function summarizeEvidenceFrom(root = process.cwd()) {
  const registry = readEvidenceRegistry(root)
  const { caseById } = loadModelAndCases(root)
  return summarizeEvidence(registry.runs, caseById)
}
