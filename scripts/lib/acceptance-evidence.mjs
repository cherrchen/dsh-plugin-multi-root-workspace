import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { expandMatrix, readSupportVersions } from './acceptance-matrix.mjs'
import { VERIFICATION_CLASSES } from './acceptance-migration.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

export const EVIDENCE_SCHEMA = 1
export const DEFAULT_RUNS = '.engineering/acceptance/runs'
export const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024
export const MAX_INDEX_BYTES = 16 * 1024 * 1024
const COVERING_CLASSES = VERIFICATION_CLASSES.filter(value => value !== 'shared-logic')
const SHA = /^[0-9a-f]{40}$/u
const DIGEST = /^[0-9a-f]{64}$/u
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const STAGES = ['5f', 'stage-6', 'ci', 'release']
const AXES = ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']
const SPEC_FILES = ['scripts/acceptance/model.json', 'scripts/acceptance/cases', 'scripts/acceptance/certification.json', 'scripts/acceptance/obligations.json']
const OPTIONAL_SPEC_FILES = ['scripts/acceptance/stage-6.json']

export const sha256 = value => createHash('sha256').update(value).digest('hex')
const fail = message => { throw new Error(message) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.trim() !== ''
const strings = value => Array.isArray(value) && value.length > 0 && value.every(text)
const unique = values => new Set(values).size === values.length
const stable = value => Array.isArray(value) ? '[' + value.map(stable).join(',') + ']' : JSON.stringify(value)

export function readBounded(path, maxBytes = MAX_EVIDENCE_BYTES) {
  const initial = lstatSync(path)
  if (!initial.isFile()) fail('evidence must be a regular file')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || initial.ino !== opened.ino || initial.dev !== opened.dev) fail('evidence changed before reading')
    const size = opened.size
    if (size > maxBytes) fail('evidence exceeds bounded read limit')
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const count = readSync(fd, buffer, offset, size - offset, offset)
      if (count === 0) fail('evidence changed while reading')
      offset += count
    }
    const end = fstatSync(fd)
    if (size !== end.size || opened.mtimeMs !== end.mtimeMs) fail('evidence changed while reading')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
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

// A shard is always a flat v1 index. Its digest is its entire filename
// component, so manifests cannot select another directory or nest recursively.
const MAX_PARTS = 64
const partPath = (directory, digest) => join(directory, 'index-' + digest + '.json')
const flatIndex = data => object(data) && data.schema === EVIDENCE_SCHEMA &&
  Array.isArray(data.runs) && Object.keys(data).length === 2

function* indexParts(directory, body, read) {
  const index = JSON.parse(body)
  if (flatIndex(index)) {
    if (!index.runs.length) fail('invalid evidence index')
    yield index.runs
    return
  }
  if (!object(index) || index.schema !== EVIDENCE_SCHEMA || Object.keys(index).length !== 2 ||
    !Array.isArray(index.parts) || index.parts.length < 2 || index.parts.length > MAX_PARTS ||
    !unique(index.parts)) fail('invalid evidence index')
  if (!index.parts.every(digest => typeof digest === 'string' && DIGEST.test(digest))) fail('invalid evidence part digest')
  function readPart(digest) {
    const bytes = read(partPath(directory, digest), MAX_INDEX_BYTES)
    if (sha256(bytes) !== digest) fail('evidence part digest mismatch')
    const part = JSON.parse(bytes)
    if (!flatIndex(part) || !part.runs.length) fail('invalid evidence part')
    return part.runs
  }
  // Only the tail may be superseded during append. Pin it before yielding
  // the first row so a reader can finish its snapshot after publication.
  const first = readPart(index.parts[0])
  const tail = readPart(index.parts.at(-1))
  yield first
  for (const digest of index.parts.slice(1, -1)) yield readPart(digest)
  yield tail
}

export function* indexRuns(directory, body, read = readBounded) {
  for (const rows of indexParts(directory, body, read)) yield* rows
}

export function requireIndexedCopies(directory, indexed, resuming) {
  const runs = join(directory, 'runs')
  if (!existsSync(runs)) return
  if (!lstatSync(runs).isDirectory()) fail('invalid evidence directory')
  const suffix = '-run.json'
  for (const name of readdirSync(runs)) {
    if (!name.endsWith(suffix)) continue
    const id = name.slice(0, -suffix.length)
    if (ID.test(id) && !indexed.has(id) && id !== resuming) fail('unindexed immutable evidence copy: ' + id)
  }
}

function registrySnapshot(root) {
  const file = join(root, '.engineering/acceptance/index.json')
  for (const path of [dirname(file), join(dirname(file), 'runs')]) {
    if (existsSync(path) && !lstatSync(path).isDirectory()) fail('invalid evidence directory')
  }
  if (!existsSync(file)) return { file, runs: [] }
  for (let attempt = 0; ; attempt++) {
    let body
    try {
      body = readBounded(file, MAX_INDEX_BYTES)
      const parts = indexParts(dirname(file), body, readBounded)
      const snapshot = { file, body, tail: parts.next().value }
      function* runs() {
        yield* snapshot.tail
        for (const rows of parts) {
          snapshot.tail = rows
          yield* rows
        }
      }
      return Object.assign(snapshot, { runs: runs() })
    } catch (error) {
      // A concurrent rename may precede the initial open, or the old
      // tail may disappear before we pin it. Never skip a corrupt part.
      if (attempt >= 2 || (body !== undefined && body === readBounded(file, MAX_INDEX_BYTES))) throw error
    }
  }
}

export function readEvidenceRegistry(root = process.cwd()) {
  const { file, runs } = registrySnapshot(root)
  return { file, runs: [...runs] }
}

// Keep at most one serialized part in the writer. Publish the ordered digest
// list last. An interrupted write leaves the previous root index usable.
export function evidenceIndexWriter(file) {
  return indexWriter(file, [])
}

function indexWriter(file, parts) {
  const prefix = '{"schema":1,"runs":['
  const suffix = ']}\n'
  const overhead = Buffer.byteLength(prefix + suffix)
  let size = overhead
  let rows = []
  const encode = () => prefix + rows.join(',') + suffix
  const flush = () => {
    if (!rows.length || parts.length >= MAX_PARTS) fail('evidence index part limit exceeded')
    const bytes = encode()
    const digest = sha256(bytes)
    const path = partPath(dirname(file), digest)
    if (existsSync(path)) {
      if (readBounded(path, MAX_INDEX_BYTES) !== bytes) fail('existing evidence part differs')
    } else writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
    parts.push(digest)
    rows = []
    size = overhead
  }
  return {
    append(run) {
      const row = JSON.stringify(run)
      const length = Buffer.byteLength(row)
      if (length + overhead > MAX_INDEX_BYTES) fail('evidence row exceeds index limit')
      if (size + length + Number(rows.length > 0) > MAX_INDEX_BYTES) {
        // Reserve space for the next tail *before* the caller persists the
        // new immutable run. A 65th part cannot be resumed after publication.
        if (parts.length + 1 >= MAX_PARTS) fail('evidence index part limit exceeded')
        flush()
      }
      size += length + Number(rows.length > 0)
      rows.push(row)
    },
    publish() {
      if (!rows.length) fail('invalid evidence index')
      if (parts.length) flush()
      if (!unique(parts)) fail('duplicate evidence part')
      const body = parts.length ? JSON.stringify({ schema: EVIDENCE_SCHEMA, parts }) + '\n' : encode()
      const temp = join(dirname(file), '.' + randomUUID() + '.tmp')
      try {
        writeFileSync(temp, body, { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } finally {
        if (existsSync(temp)) rmSync(temp)
      }
      return sha256(body)
    },
  }
}

function historyHasher() {
  const hash = createHash('sha256').update('[')
  let first = true
  return {
    append(run) {
      if (!first) hash.update(',')
      hash.update(JSON.stringify(run))
      first = false
    },
    digest: () => hash.update(']').digest('hex'),
  }
}

export function historyDigest(runs) {
  const hash = historyHasher()
  for (const run of runs) hash.append(run)
  return hash.digest()
}

function canonicalAxes(axes) {
  const canonical = {}
  for (const axis of AXES) {
    const values = Array.isArray(axes?.[axis]) ? axes[axis].filter(value => typeof value === 'string') : []
    canonical[axis] = [...values].sort()
  }
  return canonical
}

function runtimeIdentity(runtime) {
  if (!object(runtime)) return null
  return stable(Object.keys(runtime).filter(key => key !== 'hostRun').sort().map(key => [key, runtime[key]]))
}

function combinationKey(run) {
  return stable([run?.caseId, run?.targetId, run?.specCommit, run?.testedCommit, run?.stage, run?.verificationClass, canonicalAxes(run?.axes), runtimeIdentity(run?.runtime)])
}

function assertionResultOf(run) {
  const assertions = Array.isArray(run?.assertionObjects) ? run.assertionObjects : []
  return assertions.some(assertion => assertion?.result === 'fail') ? 'fail' : 'pass'
}

function validateSpecCommit(root, specCommit) {
  if (!SHA.test(specCommit)) fail('specCommit must be a full lowercase commit SHA')
  const verify = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', specCommit + '^{commit}'], { encoding: 'utf8', timeout: 10_000 })
  if (verify.error || verify.status !== 0) fail('specCommit must name a valid commit in the repository')
  const commitHas = path => {
    const result = spawnSync('git', ['-C', root, 'cat-file', '-e', specCommit + ':' + path], { encoding: 'utf8', timeout: 10_000 })
    if (result.error) fail('cannot inspect specCommit tree')
    return result.status === 0
  }
  const paths = [...SPEC_FILES]
  for (const path of OPTIONAL_SPEC_FILES) {
    if (existsSync(join(root, path)) || commitHas(path)) paths.push(path)
  }
  const spec = spawnSync('git', ['-C', root, 'diff', '--quiet', specCommit, '--', ...paths], { encoding: 'utf8', timeout: 10_000 })
  if (spec.error || spec.status === null) fail('cannot compare specCommit against the acceptance specification')
  if (spec.status !== 0) fail('specCommit does not match the current acceptance specification')
  const untracked = spawnSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '--', ...paths], { encoding: 'utf8', timeout: 10_000 })
  if (untracked.error || untracked.status !== 0) fail('cannot inspect untracked acceptance specification files')
  if (untracked.stdout.trim() !== '') fail('specCommit does not match the current acceptance specification')
}

function testedCommitTree(root, testedCommit) {
  if (!SHA.test(testedCommit)) fail('testedCommit must be a full lowercase commit SHA')
  const objectType = spawnSync('git', ['-C', root, 'cat-file', '-t', testedCommit], { encoding: 'utf8', timeout: 10_000 })
  if (objectType.error || objectType.status !== 0 || objectType.stdout.trim() !== 'commit') fail('testedCommit must name a real commit in the repository')
  const resolved = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', testedCommit + '^{commit}'], { encoding: 'utf8', timeout: 10_000 })
  if (resolved.error || resolved.status !== 0 || resolved.stdout.trim() !== testedCommit) fail('testedCommit must name an unambiguous commit object in the repository')
  const tree = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', testedCommit + '^{tree}'], { encoding: 'utf8', timeout: 10_000 })
  if (tree.error || tree.status !== 0 || !SHA.test(tree.stdout.trim())) fail('testedCommit tree cannot be resolved in the repository')
  return tree.stdout.trim()
}

function validateIdentity(run, item, root, batch) {
  if (!batch?.specs.has(run.specCommit)) {
    validateSpecCommit(root, run.specCommit)
    batch?.specs.add(run.specCommit)
  }
  if (!STAGES.includes(run.stage) || run.stage === '5f') fail('stage is not runtime evidence for this case')
  if (item.evidence.level === 'static') fail('static level is not runtime evidence for this case')
  const requiredStage = item.verification?.implementation_stage
  if (!STAGES.includes(requiredStage)) fail('case implementation stage is invalid')
  if (STAGES.indexOf(run.stage) < STAGES.indexOf(requiredStage)) fail('run stage precedes the case implementation stage')
  const runtime = run.runtime
  if (!object(runtime) || ![runtime.hostRun, runtime.cpuArch, runtime.build, runtime.variant].every(text)) fail('missing runtime identity')
  if (run.executor !== undefined || runtime.ciRunId !== undefined || runtime.ciAttempt !== undefined) {
    if (!independent(run.executor, run.entry, runtime.hostRun) || typeof runtime.ciRunId !== 'string' ||
      !/^[1-9][0-9]*$/u.test(runtime.ciRunId) || !Number.isSafeInteger(runtime.ciAttempt) ||
      runtime.ciAttempt < 1 || run.specCommit !== run.testedCommit) fail('invalid CI identity or executor')
  }
  const expectedTree = batch?.trees.get(run.testedCommit) ?? testedCommitTree(root, run.testedCommit)
  batch?.trees.set(run.testedCommit, expectedTree)
  if (!text(runtime.testedTree) || !SHA.test(runtime.testedTree)) fail('missing runtime tree identity: runtime.testedTree must be the tested commit tree')
  if (runtime.testedTree !== expectedTree) fail('runtime.testedTree does not match testedCommit tree')
  if (Object.hasOwn(runtime, 'artifactSha256')) {
    if (!DIGEST.test(runtime.artifactSha256) || Object.hasOwn(runtime, 'nonArtifactReason')) fail('invalid artifact identity')
    if (runtime.artifactSourceCommit !== run.testedCommit) fail('runtime.artifactSourceCommit must equal testedCommit')
    if (runtime.artifactSourceTree !== expectedTree) fail('runtime.artifactSourceTree must equal testedCommit tree')
  } else {
    if (Object.hasOwn(runtime, 'artifactSourceCommit') || Object.hasOwn(runtime, 'artifactSourceTree')) fail('artifact source identity requires an artifact digest')
    if (!text(runtime.nonArtifactReason)) fail('artifact digest or non-artifact basis required')
    if (item.evidence.requirements?.includes('artifact') || item.evidence.level === 'packed') fail('artifact digest is required for this case')
  }
}

export function sameIdentity(run, record) {
  const fields = ['runId', 'caseId', 'specCommit', 'testedCommit', 'stage', 'entry', 'targetId', 'runtime', 'axes', 'executor', 'correctionOf']
  // Older unbound transcripts may omit the class. They cannot be used for
  // a formal decision. Every new CI-bound record seals it in every event.
  if (run.executor !== undefined) fields.push('retryOf')
  if (run.executor !== undefined || record.verificationClass !== undefined) fields.push('verificationClass')
  return fields.every(key => isDeepStrictEqual(run[key], record[key]))
}

function validateCombination(run, item, certification, model, root, exclusionCode) {
  for (const axis of AXES) if (run.axes[axis].length !== 1) fail('one actual value required for ' + axis)
  const [version] = run.axes.versions
  if (!/^(?:dsh|tui)-/u.test(version)) fail('actual version must be exact')
  const declaredTargets = Array.isArray(item.targets) ? item.targets : []
  if (declaredTargets.length > 0) {
    if (!text(run.targetId) || !/^CT-/u.test(run.targetId)) fail('targetId must name a certification target')
    const target = certification.get(run.targetId)
    if (!target) fail('unknown targetId ' + run.targetId)
    if (!declaredTargets.includes(run.targetId)) fail(`targetId ${run.targetId} is not declared by case ${run.caseId}`)
    for (const [axis, expected] of [['hosts', target.host], ['platforms', target.platform], ['artifacts', target.artifact]]) {
      if (run.axes[axis][0] !== expected) fail(`axes.${axis} must exactly match target ${target.id} (${expected})`)
    }
    for (const axis of ['modes', 'backends']) {
      if (!target[axis].includes(run.axes[axis][0])) fail(`axes.${axis} must be a subset of target ${target.id}`)
    }
  } else if (run.targetId !== null) fail('case without a CT requires targetId null')
  const targets = [...certification.values()]
  const { errors, expansions, summary } = expandMatrix({ model, cases: [item], certification: { targets }, matrix: readSupportVersions(root) })
  if (exclusionCode !== undefined) {
    if (errors.length || !summary.targetExclusions.some(row => row.target === run.targetId
      && row.code === exclusionCode && row.versions.includes(version))) fail('invalid frozen target exclusion')
    return
  }
  const exact = version.startsWith('tui-') ? version : version.slice(4)
  const expectedTarget = declaredTargets.length > 0 ? run.targetId : null
  const matches = errors.length === 0 && expansions.some(row => row.targetId === expectedTarget && row.version === exact)
  if (!matches) fail('actual target/version is outside exact matrix expansion: ' + errors.join(', '))
}

function validateAxes(run, item, certification, model, root, exclusionCode) {
  if (!object(run.axes) || Object.keys(run.axes).some(key => !AXES.includes(key))) fail('unknown actual axis')
  for (const [axis, values] of Object.entries(run.axes)) {
    if (!strings(values) || !unique(values) || (axis !== 'versions' && values.some(value => !(model.axes[axis] ?? []).includes(value)))) fail('invalid actual axis ' + axis)
    if (axis === 'architectures' && values.some(value => !model.axes.architectures?.includes(value))) fail('invalid architecture axis')
  }
  for (const axis of ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']) {
    if (!run.axes[axis]) fail('missing actual axis ' + axis)
  }
  for (const axis of ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']) {
    if (axis !== 'versions' && item.applicability?.[axis] !== undefined && (!run.axes[axis] || run.axes[axis].some(value => !item.applicability[axis].includes(value)))) fail('record crosses case applicability.' + axis)
  }
  validateCombination(run, item, certification, model, root, exclusionCode)
}

// Apply the same target and version checks to decisions without a runtime record.
export function decisionAxesValidator(root) {
  const certification = loadCertification(root)
  const { model } = loadModelAndCases(root)
  return (item, slot) => {
    try {
      if (slot.exclusionCode !== undefined && slot.kind !== 'excluded') return false
      validateAxes(slot, item, certification, model, root, slot.exclusionCode)
      return true
    } catch {
      return false
    }
  }
}

export const identityKey = name => name.normalize('NFKC').toLowerCase()

export function independent(name, ...others) {
  return text(name) && name === name.trim() && !['self', 'fixture', ...others.filter(text).map(identityKey)].includes(identityKey(name))
}

export function isGovernanceRun(run) {
  return run.caseId === 'ACC-GOV-008' && run.verificationClass === 'shared-logic' &&
    run.stage === 'stage-6' && run.targetId === null && isDeepStrictEqual(run.axes, {}) &&
    run.entry === 'tests/check-acceptance.test.mjs' && !!run.executor && !run.runtime.artifactSha256
}

function validateRun(run, batch, model, certification, caseById, root, evidenceRoot) {
  if (!object(run) || run.schema !== EVIDENCE_SCHEMA) fail('run schema must be 1')
  for (const key of ['caseId', 'spec', 'specCommit', 'runtime', 'testedCommit', 'runId', 'retryOf', 'targetId', 'stage', 'verificationClass', 'time', 'entry', 'axes', 'assertions', 'observation', 'negativePathAbsence', 'evidencePath', 'evidenceSha256', 'envelopePath', 'envelopeSha256', 'reproduction', 'review']) {
    if (!Object.hasOwn(run, key)) fail('missing field ' + key)
  }
  if (Object.hasOwn(run, '__root')) fail('__root is not record input')
  if (run.fixture === true) fail('fixtures never count as certification evidence')
  if (!VERIFICATION_CLASSES.includes(run.verificationClass)) fail('verificationClass must be one of ' + VERIFICATION_CLASSES.join(', '))
  const item = caseById.get(run.caseId)
  if (!item) fail('unknown caseId ' + run.caseId)
  if (!text(run.spec) || run.spec !== item.id + ': ' + item.title) fail('spec must exactly match case id and title')
  if (!SHA.test(run.testedCommit)) fail('testedCommit must be a full lowercase commit SHA')
  if (!ID.test(run.runId)) fail('runId must be a UUID v4')
  if (run.retryOf === run.runId) fail('retryOf cannot reference itself')
  if (run.retryOf !== null && !ID.test(run.retryOf)) fail('retryOf must be null or a UUID v4')
  if (run.retryOf !== null) {
    const prior = batch.prior.get(run.retryOf)
    if (!prior || prior.revokes) fail('retryOf must reference an existing retained run')
    if (prior.review.status === 'accepted' && !batch.revoked.has(run.retryOf)) fail('accepted run cannot be retried')
    if (combinationKey(prior) !== combinationKey(run)) fail('retry must retain exact target and axes combination')
    if (run.executor && Date.parse(run.time) < Date.parse(prior.time)) fail('retry predates prior record')
  }
  if (!STAGES.includes(run.stage)) fail('invalid stage')
  if (typeof run.time !== 'string' || !Number.isFinite(Date.parse(run.time))) fail('time must be a recorded ISO timestamp')
  if (!text(run.entry)) fail('entry must identify the executed entry')
  if (run.stage === '5f') fail('5F design records are not runtime evidence')
  validateIdentity(run, item, root, batch)
  if (item.id === 'ACC-GOV-008') {
    if (item.evidence.level !== 'unit' || !isGovernanceRun(run)) fail('invalid GOV-008 governance scope')
  } else validateAxes(run, item, certification, model, root)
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
  const path = repoPath(evidenceRoot, run.evidencePath)
  if (dirname(path) !== resolve(evidenceRoot, DEFAULT_RUNS)) fail('evidence must be inside ' + DEFAULT_RUNS)
  if (!existsSync(path) || !statSync(path).isFile()) fail('missing evidence file')
  const evidenceText = readBounded(path)
  if (sha256(evidenceText) !== run.evidenceSha256) fail('evidence sha256 mismatch')
  const envelopePath = repoPath(evidenceRoot, run.envelopePath)
  if (dirname(envelopePath) !== resolve(evidenceRoot, DEFAULT_RUNS)) fail('evidence envelope must be inside ' + DEFAULT_RUNS)
  if (!existsSync(envelopePath) || !statSync(envelopePath).isFile()) fail('missing evidence envelope')
  const envelopeText = readBounded(envelopePath)
  if (sha256(envelopeText) !== run.envelopeSha256) fail('mismatched evidence envelope sha256')
  const evidence = JSON.parse(envelopeText)
  if (evidence.schema !== EVIDENCE_SCHEMA || !sameIdentity(run, evidence)) fail('evidence identity mismatch')
  if (evidence.fixture === true) fail('fixtures never count as certification evidence')
  const transcript = evidenceText.trimEnd()
  const lines = transcript.split('\n')
  if (lines.length < 3) fail('static/forged evidence: runtime transcript is empty')
  const entries = lines.map(line => JSON.parse(line))
  if (evidence.sha256 !== sha256(transcript)) fail('evidence envelope digest mismatch')
  if (typeof evidence.sha256 !== 'string' || !DIGEST.test(evidence.sha256)) fail('evidence envelope digest must be sha256')
  for (const event of entries) {
    if (!object(event) || !sameIdentity(run, event)) fail('evidence event identity mismatch')
    if (event.fixture === true) fail('fixtures never count as certification evidence')
    if (!independent(event.observer, run.entry, run.executor)) fail('observation must be independent')
    if (!text(event.time) || !Number.isFinite(Date.parse(event.time)) || !text(event.output)) fail('runtime event requires observer, time and output')
    if (run.executor && (Date.parse(event.time) < Date.parse(run.time) ||
      (run.review?.status === 'accepted' && Date.parse(event.time) > Date.parse(run.review.time)))) {
      fail('evidence observation outside execution and review window')
    }
  }
  for (const [index, assertion] of item.verification.assertions.entries()) {
    const actual = run.assertionObjects[index]
    const events = entries.filter(event => event.kind === assertion.kind && event.expect === assertion.expect)
    if (events.length !== 1 || events[0].actual !== actual.actual || events[0].result !== actual.result) fail('runtime assertion mismatch: ' + assertion.expect)
    if (assertion.kind === 'deny' && (events[0].effect !== assertion.effect ||
      typeof events[0].zeroSideEffect !== 'boolean' || (actual.result === 'pass' && !events[0].zeroSideEffect))) {
      fail('deny record lacks zero-side-effect observation for: ' + assertion.expect)
    }
  }
  const review = run.review
  if (!object(review) || !['pending', 'accepted', 'rejected'].includes(review.status)) fail('invalid review')
  if (run.executor && review.reviewer !== undefined && !independent(review.reviewer, run.entry, run.runtime.hostRun, run.executor)) {
    fail('review requires independent reviewer')
  }
  if (review.status === 'accepted' && (!independent(review.reviewer, run.entry, run.runtime.hostRun, run.executor) ||
    !text(review.time) || !Number.isFinite(Date.parse(review.time)) ||
    (run.executor && Date.parse(review.time) < Date.parse(run.time)))) fail('accepted review requires independent reviewer and time')
}

function verificationState() {
  return { specs: new Set(), trees: new Map(), prior: new Map(), accepted: new Map(),
    revoked: new Map(), corrections: new Map(), lineage: new Map() }
}

function validateRevocation(event, batch, evidenceRoot) {
  const { schema, runId, revokes, originalSha256, reason, executor, review, reportSha256 } = event
  const prior = batch.prior.get(revokes)
  if (schema !== EVIDENCE_SCHEMA || !isDeepStrictEqual(event, { schema, runId, revokes, originalSha256, reason, executor, review, reportSha256 }) ||
    !prior || prior.review.status !== 'accepted' || batch.revoked.has(revokes) || !text(reason) ||
    prior.recordSha256 !== originalSha256 || !DIGEST.test(reportSha256) || !text(executor) ||
    executor !== prior.executor || review?.status !== 'revoked' ||
    !independent(review.reviewer, prior.entry, prior.runtime.hostRun, executor) ||
    !text(review.time) || !(Date.parse(review.time) >= Date.parse(prior.review.time))) fail('invalid revocation or prior identity')
  const report = readBounded(join(evidenceRoot, DEFAULT_RUNS, runId + '-revocation.json'))
  if (sha256(report) !== reportSha256) fail('revocation digest mismatch')
  const { finding, ...statement } = JSON.parse(report)
  if (!text(finding) || !isDeepStrictEqual({ ...statement, reportSha256 }, event)) fail('invalid revocation statement')
  const key = combinationKey(prior)
  batch.revoked.set(revokes, event)
  batch.accepted.delete(key)
  batch.corrections.set(key, runId)
}

function validateLineage(run, batch) {
  const key = combinationKey(run)
  const revoked = batch.revoked.get(run.retryOf)
  const correction = batch.corrections.get(key)
  const lineage = revoked?.runId ?? batch.lineage.get(run.retryOf)
  if (run.correctionOf !== revoked?.runId || (revoked && !(Date.parse(run.time) > Date.parse(revoked.review.time))) ||
    (correction && lineage !== correction)) fail('missing or mismatched correction and retry')
  if (run.review.status === 'accepted') {
    const existing = batch.accepted.get(key)
    if (existing) fail('duplicate accepted run for combination (existing ' + existing + ')')
    batch.accepted.set(key, run.runId)
    batch.corrections.delete(key)
  }
  if (lineage) batch.lineage.set(run.runId, lineage)
}

// Large transcripts, summaries and reproduction notes need not survive the
// current shard. Keep only identity, lineage and the verified assertion hashes.
function projection(run) {
  const recordSha256 = sha256(JSON.stringify(run))
  if (run.revokes) return { ...run, recordSha256 }
  const { caseId, runId, retryOf, correctionOf, executor, testedCommit, specCommit, stage, time, targetId,
    runtime, entry, axes, verificationClass, evidenceSha256, envelopeSha256, review, assertionObjects } = run
  return { caseId, runId, retryOf, correctionOf, executor, testedCommit, specCommit, stage, time, targetId,
    runtime, entry, axes, verificationClass, evidenceSha256, envelopeSha256, review, recordSha256,
    assertionObjects: assertionObjects.map(({ result, actual }) => ({ result, actualSha256: sha256(actual) })) }
}

function acceptRecord(row, state, root, evidenceRoot, { retained = false, verify = true } = {}) {
  const { batch, model, caseById, certification } = state
  if (!object(row) || !text(row.runId) || !ID.test(row.runId)) fail('runId must be a UUID v4')
  if (batch.prior.has(row.runId)) fail('immutable runId already exists: ' + row.runId)
  if (retained) {
    const runPath = join(evidenceRoot, DEFAULT_RUNS, row.runId + '-run.json')
    if (!existsSync(runPath)) fail('missing append-only run file')
    // RDR-04 pins compact JSON, including field order, independently of indentation.
    if (JSON.stringify(JSON.parse(readBounded(runPath))) !== JSON.stringify(row)) fail('index and immutable run file differ')
  }
  if (Object.hasOwn(row, 'revokes')) validateRevocation(row, batch, evidenceRoot)
  else {
    if (verify) validateRun(row, batch, model, certification, caseById, root, evidenceRoot)
    validateLineage(row, batch)
  }
  batch.prior.set(row.runId, projection(row))
}

export function recordEvidence({ root = process.cwd(), input }) {
  root = resolve(root)
  const directory = join(root, '.engineering/acceptance')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (!lstatSync(directory).isDirectory() || !lstatSync(join(directory, 'runs')).isDirectory()) fail('invalid evidence directory')
  const lock = join(directory, '.record-lock')
  try { mkdirSync(lock, { mode: 0o700 }) } catch (error) {
    if (error.code === 'EEXIST') fail('evidence writer is busy or interrupted')
    throw error
  }
  try { return appendEvidence(root, structuredClone(input)) } finally { rmdirSync(lock) }
}

function appendEvidence(root, run) {
  const body = JSON.stringify(run, null, 2) + '\n'
  if (Buffer.byteLength(body) > MAX_EVIDENCE_BYTES) fail('immutable evidence run would exceed limit')
  const registry = registrySnapshot(root)
  const state = { ...loadModelAndCases(root), certification: loadCertification(root), batch: verificationState() }
  const previousParts = registry.body ? JSON.parse(registry.body).parts ?? [] : []
  const index = indexWriter(registry.file, previousParts.slice(0, -1))
  const history = historyHasher()
  // An independent append can span older specifications. Retries and
  // corrections require a fresh verification of all predecessors.
  for (const prior of registry.runs) {
    acceptRecord(prior, state, root, root, { retained: true, verify: run.retryOf !== null })
    history.append(prior)
  }
  requireIndexedCopies(dirname(registry.file), state.batch.prior, run.runId)
  acceptRecord(run, state, root, root)
  // All predecessors have been re-read. Preserve verified prefix digests,
  // rebuilding only the pinned tail, even for a sparsely partitioned import.
  for (const prior of registry.tail ?? []) index.append(prior)
  index.append(run)
  history.append(run)
  const runFile = join(root, DEFAULT_RUNS, run.runId + '-run.json')
  // An interrupted index publication may leave a complete immutable copy.
  // Only that exact copy can be indexed, never overwrite or truncate it.
  if (existsSync(runFile)) {
    if (!lstatSync(runFile).isFile() || readBounded(runFile) !== body) fail('immutable runId already exists: ' + run.runId)
  } else writeFileSync(runFile, body, { flag: 'wx', mode: 0o600 })
  const published = index.publish()
  const snapshot = registrySnapshot(root)
  if (sha256(snapshot.body) !== published || historyDigest(snapshot.runs) !== history.digest()) fail('published history mismatch')
  // Only reclaim the just-replaced derived tail. Never enumerate or delete
  // other parts, immutable records, attachments or an independent archive.
  const previous = previousParts.at(-1)
  if (previous && !JSON.parse(snapshot.body).parts?.includes(previous)) {
    const file = partPath(dirname(registry.file), previous)
    const stat = lstatSync(file)
    if (stat.isFile() && stat.nlink === 1 && sha256(readBounded(file, MAX_INDEX_BYTES)) === previous) unlinkSync(file)
  }
  return run
}

export function checkEvidence(options) {
  const { errors, summary } = inspectEvidence(options)
  return { errors, summary }
}

export function verifiedEvidenceRuns(options) {
  const { errors, runs } = inspectEvidence(options, true)
  if (errors.length) fail(errors[0].message)
  return runs
}

export function verifiedProductHistory(options) {
  const { errors, runs, historySha256 } = inspectEvidence(options, false, true)
  if (errors.length) fail(errors[0].message)
  return { runs, historySha256 }
}

function inspectEvidence({ root = process.cwd(), evidenceRoot = root } = {}, full = false, formal = false) {
  root = resolve(root)
  const directory = join(evidenceRoot, '.engineering/acceptance')
  const locked = () => existsSync(join(directory, '.record-lock'))
  if (formal && locked()) fail('locked evidence source')
  const registry = registrySnapshot(evidenceRoot)
  const state = { ...loadModelAndCases(root), certification: loadCertification(root), batch: verificationState() }
  const errors = []
  const runs = []
  const history = historyHasher()
  for (const run of registry.runs) {
    try {
      acceptRecord(run, state, root, evidenceRoot, { retained: true })
      history.append(run)
      runs.push(full ? run : state.batch.prior.get(run.runId))
    } catch (error) {
      errors.push({ runId: run?.runId, message: error.message })
    }
  }
  for (const commit of state.batch.specs) validateSpecCommit(root, commit)
  if (formal && !errors.length) {
    requireIndexedCopies(directory, state.batch.prior)
    const current = existsSync(registry.file) ? readBounded(registry.file, MAX_INDEX_BYTES) : undefined
    if (current !== registry.body || locked()) fail('source changed during formal review')
  }
  const invalid = new Set(errors.map(error => error.runId))
  return { runs, errors, historySha256: history.digest(), summary: summarizeEvidence(runs.filter(run => !invalid.has(run.runId)), state.caseById) }
}

export function summarizeEvidence(runs, caseById) {
  const ids = caseById instanceof Map ? [...caseById.keys()] : []
  const revoked = new Map(runs.filter(run => run.revokes).map(row => [row.revokes, row]))
  runs = runs.filter(run => !run.revokes)
  const accepted = runs.filter(run => run.review?.status === 'accepted' && !revoked.has(run.runId))
  const coveringAccepted = accepted.filter(run => COVERING_CLASSES.includes(run.verificationClass))
  const acceptedByClass = Object.fromEntries(VERIFICATION_CLASSES.map(value => [value, accepted.filter(run => run.verificationClass === value).length]))
  const failedAssertions = runs.reduce((count, run) => count + (Array.isArray(run.assertionObjects) ? run.assertionObjects.filter(assertion => assertion?.result === 'fail').length : 0), 0)
  const groups = new Map()
  for (const run of runs) {
    const key = combinationKey(run)
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, caseId: run.caseId ?? null, targetId: run.targetId ?? null, testedCommit: run.testedCommit ?? null, verificationClass: run.verificationClass ?? null, axes: canonicalAxes(run.axes), runs: [] }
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
        return leftTime.localeCompare(rightTime)
      })
      const history = ordered.map(run => ({
        runId: run.runId ?? null,
        retryOf: run.retryOf ?? null,
        runtime: run.runtime,
        specCommit: run.specCommit,
        stage: run.stage,
        verificationClass: run.verificationClass,
        entry: run.entry,
        reviewStatus: revoked.has(run.runId) ? 'revoked' : run.review?.status ?? 'rejected',
        revokedBy: revoked.get(run.runId)?.runId,
        correctionOf: run.correctionOf,
        assertionResult: assertionResultOf(run),
      }))
      const latest = history.at(-1)
      const status = history.some(entry => entry.reviewStatus === 'accepted')
        ? 'accepted'
        : latest?.reviewStatus === 'pending' ? 'pending' : 'rejected'
      return { key: group.key, caseId: group.caseId, targetId: group.targetId, testedCommit: group.testedCommit, verificationClass: group.verificationClass, axes: group.axes, history, status }
    })
  const acceptedCombinations = combinations.filter(combination => combination.status === 'accepted' && combination.verificationClass !== 'shared-logic').map(combination => combination.key)
  const sharedLogicCombinations = combinations.filter(combination => combination.status === 'accepted' && combination.verificationClass === 'shared-logic').map(combination => combination.key)
  const acceptedCaseIds = new Set(coveringAccepted.map(run => run.caseId))
  const sharedLogicCaseIds = new Set(accepted.filter(run => run.verificationClass === 'shared-logic').map(run => run.caseId))
  return {
    schema: EVIDENCE_SCHEMA,
    status: 'NOT_RUN',
    certification: false,
    total: runs.length,
    accepted: accepted.length,
    revoked: revoked.size,
    pendingReview: runs.filter(run => run.review?.status === 'pending').length,
    rejected: runs.filter(run => run.review?.status === 'rejected').length,
    failedAssertions,
    cases: ids.length,
    acceptedCases: acceptedCaseIds.size,
    coveredCases: acceptedCaseIds.size,
    missingCases: ids.filter(id => !acceptedCaseIds.has(id)),
    acceptedByClass,
    sharedLogicCases: sharedLogicCaseIds.size,
    acceptedCombinations,
    acceptedCombinationCount: acceptedCombinations.length,
    coveredCombinations: acceptedCombinations.length,
    sharedLogicCombinations,
    combinations,
  }
}

export function summarizeEvidenceFrom(root = process.cwd()) {
  const { errors, summary } = checkEvidence({ root })
  if (errors.length) fail(errors.map(error => error.message).join(', '))
  return summary
}
